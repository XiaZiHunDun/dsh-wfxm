#!/usr/bin/env node
/**
 * Reproducible source-release artifacts for open-source distribution
 * (docs/30 P1). This is separate from `release.mjs prepare`, which creates a
 * local blue-green directory including a dependency tree.
 *
 *   node scripts/release-artifact.mjs build --version 2026.12.08-1
 *          [--commit HEAD] [--out artifacts/release] [--allow-dirty]
 *   node scripts/release-artifact.mjs verify --archive <tar.gz>
 *          [--checksum <SHA256SUMS>] [--extract-dir <dir>]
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

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let repoRoot = defaultRepoRoot
const VERSION_RE = /^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9]+$/
const REQUIRED_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'README.md',
  'AGENTS.md',
  'scripts/serve.mjs',
  'scripts/doctor.mjs',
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

function assertSafeMember(name) {
  if (!name || name.startsWith('/') || name.includes('\\')) throw new Error(`unsafe archive path: ${name}`)
  const parts = name.split('/').filter(Boolean)
  if (parts.some((part) => part === '..')) throw new Error(`archive escapes extraction root: ${name}`)
  if (parts.some((part) => FORBIDDEN_PARTS.has(part))) throw new Error(`forbidden path in source artifact: ${name}`)
  if (FORBIDDEN_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    throw new Error(`runtime/secret-like file in source artifact: ${name}`)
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
      artifactSchema: 1,
      node: '>=24.9.0 (verified with 24.11.0)',
      pnpm: '11.28.5',
      dsh: '0.2.1-rc.2',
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
  const output = run('tar', ['-tvzf', archive], { timeout: 120_000 })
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
  for (const line of members) {
    const mode = line.slice(0, 1)
    if (!['-', 'd'].includes(mode)) {
      throw new Error(`archive may contain only regular files/directories, found ${mode}: ${line.slice(0, 240)}`)
    }
    const member = archiveMemberName(line)
    const name = member.replace(/^\.\//, '').replace(/\/$/, '')
    if (!name) continue
    const withoutRoot = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name
    assertSafeMember(withoutRoot)
    normalized.push(withoutRoot)
  }
  for (const required of REQUIRED_FILES) {
    if (!normalized.includes(required)) throw new Error(`archive missing required file: ${required}`)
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
    if (manifest.kind !== 'dsh-wfxm-source-release') throw new Error('unexpected release manifest kind')
    for (const required of REQUIRED_FILES) {
      const path = join(root, required)
      if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`extracted file missing: ${required}`)
    }
    console.log(JSON.stringify({
      ok: true,
      archive: options.archive,
      sha256: actual,
      checksumVerified: Boolean(expected),
      files: manifest.files,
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
    writeFileSync(dshStub, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.2.1-rc.2; fi\nexit 0\n', { mode: 0o700 })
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
