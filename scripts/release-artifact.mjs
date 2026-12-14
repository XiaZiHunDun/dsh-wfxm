#!/usr/bin/env node
/**
 * Reproducible source and runtime artifacts for GitHub Release distribution
 * (docs/30). The archive is an ordinary extracted release directory; there is
 * no blue-green `current` symlink or in-place self-upgrade orchestration.
 *
 *   node scripts/release-artifact.mjs build --version 2026.12.08-1
 *          [--commit HEAD] [--out artifacts/release] [--allow-dirty]
 *   node scripts/release-artifact.mjs verify --archive <tar.gz>
 *          [--checksum <SHA256SUMS>] [--extract-dir <dir>]
 *   node scripts/release-artifact.mjs runtime --version <v> [--out dir]
 *          [--commit HEAD] [--allow-dirty] [--skip-prod-install]
 *   node scripts/release-artifact.mjs smoke --archive <tar.gz>
 *          [--work-dir <dir>] [--skip-install]
 *
 * `build` exports tracked files with `git archive`; it never copies .wfxm,
 * node_modules, lib/, credentials, SQLite databases or untracked files.
 * `smoke` intentionally uses the caller's pnpm and may download dependencies.
 * It never starts Feishu or a model, and never touches production data.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realpathSync, readlinkSync } from 'node:fs'
import { compatManifestFields, DSH_PINNED_VERSION } from './lib/compat.mjs'
import { assembleRuntimeTree, missingRuntimeScriptImports, removeDependencyBinDirectories } from './lib/runtime-package.mjs'

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let repoRoot = defaultRepoRoot
const VERSION_RE = /^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9]+$/
const REQUIRED_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'README.md',
  'AGENTS.md',
  'dsh-wfxm',
  'install.sh',
  'deploy/wfxm.env.example',
  'scripts/install.mjs',
  'scripts/serve.mjs',
  'scripts/doctor.mjs',
  'scripts/version.mjs',
  'scripts/config.mjs',
  'scripts/setup.mjs',
  'scripts/lib/profile-patch.mjs',
  'scripts/wfxm.mjs',
  'scripts/setup-feishu.mjs',
  'scripts/pair.mjs',
  'scripts/upgrade.mjs',
  'scripts/model.mjs',
  'scripts/install-profiles.mjs',
  'scripts/lib/startup.mjs',
  'plugins/host/package.json',
  'plugins/gateway/package.json',
  'plugins/tasks/package.json',
  'plugins/orchestrator/assets/frontdesk.sdk.patch.yml',
]
const FORBIDDEN_PARTS = new Set(['node_modules', '.wfxm', '.git', '.env', 'credentials'])
const FORBIDDEN_SUFFIXES = ['.sqlite', '.sqlite3', '.db', '.pem', '.key']

function usage() {
  return [
    'usage:',
    '  release-artifact.mjs build --version <YYYY.MM.DD-N> [--commit HEAD] [--out dir] [--allow-dirty]',
    '  release-artifact.mjs verify --archive <file.tar.gz> [--checksum SHA256SUMS] [--extract-dir dir]',
    '  release-artifact.mjs runtime --version <v> [--commit HEAD] [--out dir] [--allow-dirty]',
    '  release-artifact.mjs smoke --archive <file.tar.gz> [--work-dir dir] [--skip-install]',
  ].join('\n')
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, commit: 'HEAD', repo: defaultRepoRoot, out: join(defaultRepoRoot, 'artifacts', 'release'), allowDirty: false }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    const next = () => {
      index += 1
      if (rest[index] === undefined) throw new Error(`${arg} needs a value`)
      return rest[index]
    }
    if (arg === '--repo') options.repo = resolve(next())
    else if (arg === '--version') options.version = next()
    else if (arg === '--commit') options.commit = next()
    else if (arg === '--out') options.out = resolve(next())
    else if (arg === '--archive') options.archive = resolve(next())
    else if (arg === '--checksum') options.checksum = resolve(next())
    else if (arg === '--extract-dir') options.extractDir = resolve(next())
    else if (arg === '--work-dir') options.workDir = resolve(next())
    else if (arg === '--allow-dirty') options.allowDirty = true
    else if (arg === '--skip-install') options.skipInstall = true
    else if (arg === '--skip-prod-install') options.skipProdInstall = true
    else if (arg === '--skip-build') options.skipBuild = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: options.timeout ?? 600_000,
    maxBuffer: 20 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${output.slice(-4000)}`)
  }
  return result.stdout ?? ''
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function assertSafeMember(name, { runtime = false } = {}) {
  if (!name || name.startsWith('/') || name.includes('\\')) throw new Error(`unsafe archive path: ${name}`)
  const parts = name.split('/').filter(Boolean)
  if (parts.some((part) => part === '..')) throw new Error(`archive escapes extraction root: ${name}`)
  const forbidden = runtime ? new Set(['.git', '.wfxm']) : FORBIDDEN_PARTS
  if (parts.some((part) => forbidden.has(part))) throw new Error(`forbidden path in artifact: ${name}`)
  // Do not match third-party lib/credentials directories. Actual local secret
  // locations are repository/config roots, not arbitrary package source.
  if (parts.includes('.env') || parts.includes('credentials')) {
    const dependency = parts.includes('node_modules')
    if (!dependency || parts.includes('.wfxm')) throw new Error(`credential-like path in artifact: ${name}`)
  }
  if (FORBIDDEN_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    throw new Error(`runtime/secret-like file in artifact: ${name}`)
  }
}

function gitTrackedFiles(commit) {
  const output = run('git', ['-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit])
  // -z preserves UTF-8 paths and avoids Git's octal quoting for Chinese names.
  return output.split('\0').filter(Boolean)
}

function build(options) {
  repoRoot = options.repo
  if (!VERSION_RE.test(options.version ?? '')) throw new Error('--version must match YYYY.MM.DD-N')
  if (!options.allowDirty) {
    const dirty = run('git', ['status', '--porcelain']).trim()
    if (dirty !== '') {
      throw new Error('working tree is dirty; commit changes first or pass --allow-dirty for a local test artifact')
    }
  }
  const commit = run('git', ['rev-parse', `${options.commit}^{commit}`]).trim()
  const committedAt = run('git', ['show', '-s', '--format=%cI', commit]).trim()
  const tracked = gitTrackedFiles(commit)
  for (const file of tracked) assertSafeMember(file)
  const missing = REQUIRED_FILES.filter((file) => !tracked.includes(file))
  if (missing.length > 0) throw new Error(`commit ${commit} is missing required files: ${missing.join(', ')}`)

  const outDir = options.out
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const base = `dsh-wfxm-${options.version}`
  const archive = join(outDir, `${base}-source.tar.gz`)
  const staging = mkdtempSync(join(tmpdir(), 'wfxm-artifact-stage-'))
  try {
    const exportDir = join(staging, base)
    mkdirSync(exportDir, { recursive: true })
    const tarFile = join(staging, 'source.tar')
    const listFile = join(staging, 'files.txt')
    writeFileSync(listFile, `${tracked.join('\n')}\n`)
    run('git', ['-C', repoRoot, 'archive', '--format=tar', `--output=${tarFile}`, commit])
    run('tar', ['-xf', tarFile, '-C', exportDir])
    const manifest = {
      schema: 1,
      kind: 'dsh-wfxm-source-release',
      version: options.version,
      commit,
      committedAt,
      // Keep the manifest reproducible for the same commit/version. Build
      // time is intentionally not recorded here; the outer .manifest.json is
      // also deterministic and suitable for comparing two builds.
      ...compatManifestFields(),
      pnpm: '11.28.5',
      files: tracked.length,
      trackedSha256: createHash('sha256').update(tracked.join('\n')).digest('hex'),
    }
    writeFileSync(join(exportDir, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    // Stable top-level directory, gzip with deterministic mtime where tar
    // supports it. Commit/time remain in the manifest, not file metadata.
    run('tar', [
      '--sort=name', `--mtime=${committedAt}`, '--owner=0', '--group=0', '--numeric-owner',
      '--format=gnu', '-cf', archive.replace(/\.gz$/, ''), '-C', staging, base,
    ])
    const tarPath = archive.replace(/\.gz$/, '')
    run('gzip', ['-n', '-9', tarPath])
    const digest = sha256File(archive)
    writeFileSync(join(outDir, `${base}-source.tar.gz.sha256`), `${digest}  ${basename(archive)}\n`, { mode: 0o600 })
    writeFileSync(join(outDir, `${base}-source.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(JSON.stringify({ ok: true, archive, sha256: digest, commit, files: tracked.length }, null, 2))
    return { archive, digest, manifest }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function runtime(options) {
  repoRoot = options.repo
  if (!VERSION_RE.test(options.version ?? '')) throw new Error('--version must match YYYY.MM.DD-N')
  if (!options.allowDirty) {
    const dirty = run('git', ['status', '--porcelain']).trim()
    if (dirty !== '') throw new Error('working tree is dirty; commit changes first or pass --allow-dirty for a local test artifact')
  }
  const commit = run('git', ['rev-parse', `${options.commit}^{commit}`]).trim()
  if (!options.skipBuild) run(process.execPath, ['scripts/build.mjs'], { cwd: repoRoot, timeout: 600_000 })

  const outDir = options.out
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const base = `dsh-wfxm-${options.version}`
  const archive = join(outDir, `${base}-runtime.tar.gz`)
  const staging = mkdtempSync(join(tmpdir(), 'wfxm-runtime-stage-'))
  try {
    const root = join(staging, base)
    const assembled = assembleRuntimeTree(repoRoot, root, { version: options.version, commit })
    const missingImports = missingRuntimeScriptImports(root)
    if (missingImports.length > 0) throw new Error(`runtime script import closure incomplete: ${missingImports.join(', ')}`)
    const missingBuild = assembled.plugins.filter((name) => !existsSync(join(root, 'plugins', name, 'lib', 'index.js')))
    if (missingBuild.length > 0) throw new Error(`missing compiled plugin entries: ${missingBuild.join(', ')}`)

    let dependencies = { installed: false }
    if (!options.skipProdInstall) {
      const pnpm = findPnpm()
      const installOutput = run(pnpm.command, [
        ...pnpm.prefix, 'install', '--prod', '--frozen-lockfile', '--node-linker=hoisted',
      ], { cwd: root, timeout: 600_000 })
      run(process.execPath, ['scripts/build.mjs', '--links-only'], { cwd: root, timeout: 120_000 })
      // CLI shims are not used by the documented Node entrypoints. pnpm may
      // create nested node_modules/.bin links inside third-party packages too
      // (for example dsh-subprocess-local -> cordis), and those relative links
      // are not part of the supported runtime contract. Walk the real tree,
      // never following @dsh-wfxm workspace directory links.
      rmSync(join(root, 'node_modules/.pnpm'), { recursive: true, force: true })
      const removedBinDirs = removeDependencyBinDirectories(root)
      if (removedBinDirs === 0) throw new Error('runtime tree has no node_modules/.bin directories to clean')
      const dataDir = join(staging, 'data')
      const dshStub = join(staging, 'dsh-stub')
      writeFileSync(dshStub, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${DSH_PINNED_VERSION}; fi\nexit 0\n`, { mode: 0o700 })
      chmodSync(dshStub, 0o700)
      const env = {
        HOME: join(staging, 'home'),
        DSH_HOME: join(staging, 'home', '.dsh'),
        DSH_WFXM_DATA_DIR: dataDir,
        DSH_WFXM_CHANNEL: 'loopback',
        DSH_WFXM_FOREGROUND: 'rule',
        DSH_WFXM_DSH_BIN: dshStub,
      }
      mkdirSync(env.HOME, { recursive: true, mode: 0o700 })
      const check = run(process.execPath, ['scripts/serve.mjs', '--check'], { cwd: root, env, timeout: 300_000 })
      if (!check.includes('[startup] 8/8')) throw new Error('runtime serve --check did not reach startup step 8')
      dependencies = { installed: true, mode: 'prod-hoisted', serveCheck: '8/8', installTail: installOutput.trim().split('\n').slice(-3) }
    }

    const manifest = {
      schema: 1,
      kind: 'dsh-wfxm-runtime-release',
      version: options.version,
      commit,
      ...compatManifestFields(),
      dependencies,
      plugins: assembled.plugins,
    }
    writeFileSync(join(root, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    run('tar', [
      '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '--format=gnu', '-czf', archive, '-C', staging, base,
    ], { timeout: 600_000 })
    const digest = sha256File(archive)
    writeFileSync(join(outDir, `${base}-runtime.tar.gz.sha256`), `${digest}  ${basename(archive)}\n`, { mode: 0o600 })
    writeFileSync(join(outDir, `${base}-runtime.manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(JSON.stringify({ ok: true, archive, sha256: digest, commit, ...dependencies }, null, 2))
    return { archive, digest, manifest }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function assembledPluginLinkDirs(root) {
  const plugins = join(root, 'plugins')
  if (!existsSync(plugins)) return []
  return readdirSync(plugins)
    .map((name) => join(plugins, name, 'node_modules', '@dsh-wfxm'))
    .filter((path) => existsSync(path))
}

function readChecksumFile(path, archive) {
  if (!path) return null
  const text = readFileSync(path, 'utf8')
  const line = text.split('\n').find((candidate) => candidate.trim() !== '' && candidate.includes(basename(archive)))
    ?? text.split('\n').find((candidate) => /^[a-f0-9]{64}/i.test(candidate.trim()))
  if (!line) throw new Error(`no SHA256 line for ${basename(archive)} in ${path}`)
  return line.trim().split(/\s+/)[0].toLowerCase()
}

function listArchive(archive) {
  // Verbose listing includes the mode first. Reject symlinks/hardlinks/devices
  // before extraction so a hostile archive cannot point outside the root.
  const output = run('tar', ['--quoting-style=literal', '-tvzf', archive], { timeout: 120_000 })
  return output.split('\n').filter(Boolean)
}

function archiveMemberName(line) {
  // GNU tar: mode owner/group size date time name [-> target].
  const match = line.match(/^\S+\s+\S+(?:\s+\S+)?\s+\d+\s+\S+\s+\S+\s+(.+)$/)
  if (!match) throw new Error(`cannot parse tar member listing: ${line.slice(0, 200)}`)
  return match[1].split(' -> ')[0].split(' link to ')[0]
}

function verify(options) {
  if (!options.archive) throw new Error('verify needs --archive <tar.gz>')
  if (!existsSync(options.archive)) throw new Error(`archive not found: ${options.archive}`)
  const actual = sha256File(options.archive)
  const expected = readChecksumFile(options.checksum, options.archive)
  if (expected && expected !== actual) throw new Error(`SHA256 mismatch: expected ${expected}, got ${actual}`)
  const members = listArchive(options.archive)
  const normalized = []
  const runtimeByName = options.archive.includes('-runtime.tar.gz')
    || members.some((line) => archiveMemberName(line).includes('/runtime-manifest.json'))
  for (const line of members) {
    const mode = line.slice(0, 1)
    const member = archiveMemberName(line)
    const linkTarget = line.includes(' -> ')
      ? line.slice(line.indexOf(' -> ') + 4)
      : line.includes(' link to ') ? line.slice(line.indexOf(' link to ') + 9) : null
    const name = member.replace(/^\.\//, '').replace(/\/$/, '')
    const withoutRoot = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name
    let normalizedLinkTarget = null
    if (linkTarget && !linkTarget.startsWith('/')) {
      normalizedLinkTarget = resolve('/', dirname(withoutRoot), linkTarget).replace(/^\//, '')
    }
    const safeInternalLink = mode === 'l' && runtimeByName
      && /^(?:node_modules|plugins\/[^/]+\/node_modules)\/@dsh-wfxm\/[^/]+$/.test(withoutRoot)
      && normalizedLinkTarget !== null
      && !normalizedLinkTarget.startsWith('../') && normalizedLinkTarget !== '..'
    if (safeInternalLink) {
      // pnpm hoisted workspace links are relative and stay inside the release.
      // Extracted real paths are checked again below.
    } else if (!(runtimeByName && mode === 'h') && !['-', 'd'].includes(mode)) {
      throw new Error(`archive may contain only regular files/directories${runtimeByName ? ', hardlinked files and internal workspace links' : ''}, found ${mode}: ${line.slice(0, 240)}`)
    }
    if (!name) continue
    assertSafeMember(withoutRoot, { runtime: runtimeByName })
    if (linkTarget && mode === 'h') {
      const targetName = linkTarget.replace(/^\.\//, '')
      const targetWithoutRoot = targetName.includes('/') ? targetName.slice(targetName.indexOf('/') + 1) : targetName
      assertSafeMember(targetWithoutRoot, { runtime: runtimeByName })
    } else if (linkTarget && !safeInternalLink) {
      assertSafeMember(`${withoutRoot} -> ${linkTarget}`, { runtime: runtimeByName })
    }
    normalized.push(withoutRoot)
  }
  if (!normalized.includes('release-manifest.json')) throw new Error('archive missing release-manifest.json')

  let extractDir = options.extractDir ?? null
  let temporary = null
  if (extractDir) {
    mkdirSync(extractDir, { recursive: true, mode: 0o700 })
  } else {
    temporary = mkdtempSync(join(tmpdir(), 'wfxm-artifact-verify-'))
    extractDir = temporary
  }
  try {
    run('tar', ['-xzf', options.archive, '-C', extractDir], { timeout: 120_000 })
    const roots = readdirSync(extractDir).filter((name) => statSync(join(extractDir, name)).isDirectory())
    if (roots.length !== 1) throw new Error(`archive must have exactly one top-level directory, got ${roots.length}`)
    const root = join(extractDir, roots[0])
    const manifest = JSON.parse(readFileSync(join(root, 'release-manifest.json'), 'utf8'))
    const kind = manifest.kind === 'dsh-wfxm-runtime-release' ? 'runtime' : 'source'
    if (manifest.kind !== `dsh-wfxm-${kind}-release`) throw new Error('unexpected release manifest kind')
    const required = kind === 'runtime'
      ? [
          'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'runtime-manifest.json', 'release.json',
          'install.sh', 'deploy/wfxm.env.example', 'scripts/install.mjs',
          'scripts/serve.mjs', 'scripts/doctor.mjs', 'scripts/backup.mjs', 'scripts/service.mjs',
          'scripts/update.mjs', 'scripts/release-artifact.mjs',
          'plugins/host/lib/index.js', 'plugins/gateway/lib/index.js', 'plugins/tasks/lib/index.js',
          'plugins/feishu/lib/index.js', 'plugins/orchestrator/assets/frontdesk.sdk.patch.yml',
        ]
      : REQUIRED_FILES
    for (const file of required) {
      const path = join(root, file)
      if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`extracted file missing: ${file}`)
    }
    if (kind === 'runtime') {
      const missing = missingRuntimeScriptImports(root)
      if (missing.length > 0) throw new Error(`runtime imports missing after extraction: ${missing.join(', ')}`)
      const linksDir = join(root, 'node_modules', '@dsh-wfxm')
      if (!existsSync(linksDir)) throw new Error('runtime production dependency links are missing')
      const linkDirs = [linksDir, ...assembledPluginLinkDirs(root)]
      const rootReal = realpathSync(root)
      for (const dir of linkDirs) {
        if (!existsSync(dir)) continue
        for (const name of readdirSync(dir)) {
          const path = join(dir, name)
          const target = readlinkSync(path)
          if (target.startsWith('/')) throw new Error(`absolute workspace link: ${path} -> ${target}`)
          if (!realpathSync(path).startsWith(`${rootReal}/`)) throw new Error(`workspace link escapes release: ${path}`)
        }
      }
    }
    console.log(JSON.stringify({
      ok: true,
      kind,
      archive: options.archive,
      sha256: actual,
      checksumVerified: Boolean(expected),
      files: manifest.files ?? manifest.plugins?.length,
      commit: manifest.commit,
      root,
      retained: temporary === null,
    }, null, 2))
    return { root, manifest, temporary }
  } catch (error) {
    if (temporary) rmSync(temporary, { recursive: true, force: true })
    throw error
  }
}

function findPnpm() {
  const result = spawnSync('corepack', ['pnpm', '--version'], { encoding: 'utf8', timeout: 120_000 })
  if (result.status === 0) return { command: 'corepack', prefix: ['pnpm'] }
  return { command: 'pnpm', prefix: [] }
}

function smoke(options) {
  if (!options.archive) throw new Error('smoke needs --archive <tar.gz>')
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'wfxm-release-smoke-'))
  mkdirSync(workDir, { recursive: true, mode: 0o700 })
  const verified = verify({ archive: options.archive, extractDir: workDir, checksum: options.checksum })
  const root = verified.root
  try {
    if (!options.skipInstall) {
      const pnpm = findPnpm()
      run(pnpm.command, [...pnpm.prefix, 'install', '--frozen-lockfile'], { cwd: root, timeout: 600_000 })
      run(process.execPath, ['scripts/build.mjs'], { cwd: root, timeout: 600_000 })
    } else {
      const missingBuild = ['host', 'gateway', 'tasks', 'feishu', 'orchestrator']
        .filter((name) => !existsSync(join(root, 'plugins', name, 'lib', 'index.js')))
      if (missingBuild.length > 0) {
        throw new Error('--skip-install requires prebuilt lib/ entries; source archives must be installed and built first')
      }
    }
    const dataDir = join(workDir, 'data')
    const dshStub = join(workDir, 'dsh-stub')
    writeFileSync(dshStub, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${DSH_PINNED_VERSION}; fi\nexit 0\n`, { mode: 0o700 })
    chmodSync(dshStub, 0o700)
    const env = {
      HOME: join(workDir, 'home'),
      DSH_HOME: join(workDir, 'home', '.dsh'),
      DSH_WFXM_DATA_DIR: dataDir,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
    }
    mkdirSync(env.HOME, { recursive: true, mode: 0o700 })
    const doctor = run(process.execPath, [
      join(root, 'scripts/doctor.mjs'), '--fix', '--json',
    ], { cwd: root, env, timeout: 300_000 })
    const report = JSON.parse(doctor)
    if (!report.ok) throw new Error(`doctor failed in extracted artifact: ${doctor}`)
    console.log(JSON.stringify({ ok: true, smoke: 'doctor + isolated serve --check', root, workDir }, null, 2))
  } finally {
    // Keep workDir when explicitly requested for debugging; otherwise remove
    // the extracted tree and any installed dependencies.
    if (!options.workDir) rmSync(workDir, { recursive: true, force: true })
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help || !options.command) {
    console.log(usage())
    return options.help ? 0 : 2
  }
  if (options.command === 'build') {
    build(options)
    return 0
  }
  if (options.command === 'verify') {
    verify(options)
    return 0
  }
  if (options.command === 'runtime') {
    runtime(options)
    return 0
  }
  if (options.command === 'smoke') {
    smoke(options)
    return 0
  }
  throw new Error(`unknown command: ${options.command}`)
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`release-artifact: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
