#!/usr/bin/env node
/** Source release artifact safety tests (docs/30 P1). */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  writeSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assembleRuntimeTree, missingRuntimeScriptImports, removeDependencyBinDirectories } from './lib/runtime-package.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts', 'release-artifact.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-artifact-test-${label}-`))
  temps.push(dir)
  return dir
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${expected}, got ${actual}`)
}

function deepEqual(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(error?.stack ?? error)
  }
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: '' } })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function makeFixture() {
  const repo = temp('repo')
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.email', 'artifact-test@example.invalid')
  git(repo, 'config', 'user.name', 'Artifact Test')
  const required = [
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
  for (const rel of required) {
    const path = join(repo, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rel === 'package.json'
      ? JSON.stringify({ name: 'artifact-fixture', packageManager: 'pnpm@11.28.5' })
      : `fixture ${rel}\n`)
  }
  chmodSync(join(repo, 'dsh-wfxm'), 0o755)
  writeFileSync(join(repo, '.gitignore'), '.env\n.wfxm/\n*.sqlite\n')
  writeFileSync(join(repo, '中文说明.md'), 'UTF-8 paths must survive\n')
  writeFileSync(join(repo, 'src.txt'), 'tracked\n')
  writeFileSync(join(repo, 'ops.sqlite'), 'must never be exported')
  writeFileSync(join(repo, '.env'), 'SECRET=must-not-export')
  mkdirSync(join(repo, '.wfxm'), { recursive: true })
  writeFileSync(join(repo, '.wfxm', 'runtime.json'), '{}')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'fixture')
  return repo
}

function writeRuntimeVerifyFixture(rootDir) {
  const files = [
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'runtime-manifest.json', 'release.json',
    'install.sh', 'deploy/wfxm.env.example', 'scripts/install.mjs',
    'scripts/serve.mjs', 'scripts/doctor.mjs', 'scripts/backup.mjs', 'scripts/service.mjs',
    'scripts/update.mjs', 'scripts/release-artifact.mjs',
    'plugins/host/lib/index.js', 'plugins/gateway/lib/index.js', 'plugins/tasks/lib/index.js',
    'plugins/feishu/lib/index.js', 'plugins/orchestrator/assets/frontdesk.sdk.patch.yml',
  ]
  for (const file of files) {
    const path = join(rootDir, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.endsWith('.json') && file === 'runtime-manifest.json'
      ? JSON.stringify({ scripts: [] })
      : 'fixture\n')
  }
  writeFileSync(join(rootDir, 'release-manifest.json'), JSON.stringify({
    kind: 'dsh-wfxm-runtime-release', version: '2026.12.08-9', commit: 'abc123',
  }))
}

function run(args, options = {}) {
  const resolvedArgs = options.cwd && !args.includes('--repo')
    ? [...args, '--repo', options.cwd]
    : args
  return spawnSync(process.execPath, [script, ...resolvedArgs], {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    env: { ...process.env, LD_LIBRARY_PATH: '' },
    timeout: 180_000,
  })
}

try {
  check('build refuses a tracked database/secret/runtime path', () => {
    const repo = makeFixture()
    git(repo, 'add', '-f', 'ops.sqlite', '.env', '.wfxm/runtime.json')
    git(repo, 'commit', '-qm', 'bad runtime files')
    const result = run(['build', '--version', '2026.12.08-1', '--out', join(repo, 'out')], { cwd: repo })
    equal(result.status, 1, `expected refusal: ${result.stdout}${result.stderr}`)
    assert(/forbidden path|runtime\/secret-like/.test(result.stderr), `clear denylist error: ${result.stderr}`)
  })

  check('build exports only commit files, manifest and matching SHA256; verify extracts', () => {
    const repo = makeFixture()
    // Untracked junk must not enter the archive.
    writeFileSync(join(repo, 'untracked.txt'), 'not in commit')
    const out = temp('out')
    const build = run(['build', '--version', '2026.12.08-2', '--out', out, '--allow-dirty'], { cwd: repo })
    equal(build.status, 0, `build: ${build.stdout}\n${build.stderr}`)
    const parsed = JSON.parse(build.stdout)
    const archive = parsed.archive
    assert(archive.endsWith('dsh-wfxm-2026.12.08-2-source.tar.gz'), 'archive name')
    const checksum = `${archive}.sha256`
    const extract = temp('extract')
    const verify = run(['verify', '--archive', archive, '--checksum', checksum, '--extract-dir', extract])
    equal(verify.status, 0, `verify: ${verify.stdout}\n${verify.stderr}`)
    const report = JSON.parse(verify.stdout)
    equal(report.checksumVerified, true, 'checksum verified')
    const manifest = JSON.parse(readFileSync(join(report.root, 'release-manifest.json'), 'utf8'))
    equal(manifest.commit, git(repo, 'rev-parse', 'HEAD'), 'commit recorded')
    assert(!readFileSync(join(report.root, 'src.txt'), 'utf8').includes('untracked'), 'tracked file content only')
    assert(!requireExists(join(report.root, 'untracked.txt')), 'untracked excluded')
    assert(!requireExists(join(report.root, 'ops.sqlite')), 'database excluded')
    assert(!requireExists(join(report.root, '.env')), 'env excluded')
  })

  check('verify rejects a modified archive when checksum does not match', () => {
    const repo = makeFixture()
    const out = temp('tamper')
    const build = run(['build', '--version', '2026.12.08-3', '--out', out], { cwd: repo })
    equal(build.status, 0, `build: ${build.stderr}`)
    const parsed = JSON.parse(build.stdout)
    const fd = openSync(parsed.archive, 'a')
    writeSync(fd, Buffer.from([0]))
    closeSync(fd)
    const verify = run(['verify', '--archive', parsed.archive, '--checksum', `${parsed.archive}.sha256`])
    equal(verify.status, 1, 'tampered archive rejected')
    assert(/SHA256 mismatch/.test(verify.stderr), `checksum error: ${verify.stderr}`)
  })

  check('verify rejects symlink members before extraction', () => {
    const dir = temp('symlink')
    const stage = join(dir, 'stage', 'dsh-wfxm-x')
    mkdirSync(stage, { recursive: true })
    writeFileSync(join(stage, 'package.json'), '{}')
    symlinkSync('/etc/passwd', join(stage, 'escape'))
    const archive = join(dir, 'links.tar.gz')
    const tar = spawnSync('tar', ['-czf', archive, '-C', join(dir, 'stage'), 'dsh-wfxm-x'], { encoding: 'utf8' })
    equal(tar.status, 0, `create symlink archive: ${tar.stderr}`)
    const verify = run(['verify', '--archive', archive])
    equal(verify.status, 1, 'symlink archive rejected')
    assert(/regular files\/directories/.test(verify.stderr), `member type error: ${verify.stderr}`)
  })

  check('same commit/version produces identical SHA256 on this host', () => {
    const repo = makeFixture()
    const firstOut = temp('repro1')
    const secondOut = temp('repro2')
    const args = ['build', '--version', '2026.12.08-4', '--allow-dirty']
    const first = run([...args, '--out', firstOut], { cwd: repo })
    const second = run([...args, '--out', secondOut], { cwd: repo })
    equal(first.status, 0, `first build: ${first.stderr}`)
    equal(second.status, 0, `second build: ${second.stderr}`)
    equal(JSON.parse(second.stdout).sha256, JSON.parse(first.stdout).sha256, 'reproducible digest')
  })

  check('verify rejects unsafe archive members and missing manifest', () => {
    const dir = temp('unsafe')
    const archive = join(dir, 'unsafe.tar.gz')
    const stage = join(dir, 'stage')
    mkdirSync(join(stage, 'dsh-wfxm-x', '..', 'escape'), { recursive: true })
    // GNU tar normalizes '..' when adding; construct the member name using a
    // prebuilt archive transform instead, which is how hostile archives occur.
    const safe = join(dir, 'safe')
    mkdirSync(safe, { recursive: true })
    writeFileSync(join(safe, 'package.json'), '{}')
    const tar = spawnSync('tar', [
      '-czf', archive, '-C', dir, '--transform', 's|^safe|../escape|', 'safe',
    ], { encoding: 'utf8' })
    equal(tar.status, 0, `create hostile archive: ${tar.stderr}`)
    const verify = run(['verify', '--archive', archive])
    equal(verify.status, 1, 'unsafe archive rejected')
  })

  check('runtime assembly copies compiled runtime files and follows script imports', () => {
    const source = temp('runtime-source')
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: 'runtime-fixture',
      scripts: { verify: 'should-be-removed' },
      bin: { 'dsh-wfxm': 'scripts/wfxm.mjs', wfxm: 'scripts/wfxm.mjs' },
    }))
    writeFileSync(join(source, 'dsh-wfxm'), '#!/bin/sh\n', { mode: 0o755 })
    for (const rel of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) writeFileSync(join(source, rel), 'fixture\n')
    mkdirSync(join(source, 'scripts/lib'), { recursive: true })
    writeFileSync(join(source, 'scripts/doctor.mjs'), "import './lib/startup.mjs'\nconsole.log('doctor')\n")
    writeFileSync(join(source, 'scripts/lib/startup.mjs'), 'export const ok = true\n')
    writeFileSync(join(source, 'scripts/verify-secret.mjs'), 'export const no = true\n')
    for (const name of ['host', 'gateway', 'tasks', 'feishu', 'orchestrator']) {
      const dir = join(source, 'plugins', name)
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@dsh-wfxm/${name}`, main: 'lib/index.js' }))
      writeFileSync(join(dir, 'lib/index.js'), 'export const ok = true\n')
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src/index.ts'), 'export const source = true\n')
      writeFileSync(join(dir, 'tsconfig.json'), '{}')
      mkdirSync(join(dir, 'migrations'), { recursive: true })
      writeFileSync(join(dir, 'migrations/001_init.sql'), 'SELECT 1;\n')
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      writeFileSync(join(dir, 'scripts/verify-hidden.mjs'), 'export const hidden = true\n')
      writeFileSync(join(dir, 'scripts/pairing.mjs'), 'export const operational = true\n')
    }
    mkdirSync(join(source, 'plugins/orchestrator/assets'), { recursive: true })
    writeFileSync(join(source, 'plugins/orchestrator/assets/frontdesk.sdk.patch.yml'), 'patch: true\n')
    writeFileSync(join(source, '.env'), 'SECRET=must-not-copy')
    const target = temp('runtime-target')
    const assembled = assembleRuntimeTree(source, target, { version: '2026.12.08-9', commit: 'abc123' })
    equal(assembled.plugins.length, 5, 'five fixture plugins')
    deepEqual(missingRuntimeScriptImports(target), [], 'relative import closure complete')
    assert(requireExists(join(target, 'scripts/lib/startup.mjs')), 'transitive script library copied')
    for (const file of ['wfxm.mjs', 'setup-feishu.mjs', 'pair.mjs', 'upgrade.mjs', 'model.mjs']) {
      writeFileSync(join(source, 'scripts', file), "import './lib/startup.mjs'\n")
    }
    const assembledWithCli = assembleRuntimeTree(source, temp('runtime-target-cli'), {
      version: '2026.12.08-9', commit: 'abc123',
    })
    for (const file of ['wfxm.mjs', 'setup-feishu.mjs', 'pair.mjs', 'upgrade.mjs', 'model.mjs']) {
      assert(requireExists(join(assembledWithCli.targetRoot, 'scripts', file)), `${file} included in runtime`)
    }
    const cliPkg = JSON.parse(readFileSync(join(assembledWithCli.targetRoot, 'package.json'), 'utf8'))
    assert(cliPkg.scripts.wfxm && cliPkg.scripts.pair && cliPkg.scripts.upgrade, 'operator npm scripts retained')
    assert(requireExists(join(assembledWithCli.targetRoot, 'dsh-wfxm')), 'launcher included in runtime')
    assert((statSync(join(assembledWithCli.targetRoot, 'dsh-wfxm')).mode & 0o111) !== 0,
      'launcher stays executable')
    assert(cliPkg.bin?.['dsh-wfxm'] === 'scripts/wfxm.mjs' && cliPkg.bin?.wfxm === 'scripts/wfxm.mjs',
      'bin entries retained')
    assert(!requireExists(join(target, 'scripts/verify-secret.mjs')), 'verification entry excluded')
    assert(!requireExists(join(target, 'plugins/host/src/index.ts')), 'TypeScript source excluded')
    assert(!requireExists(join(target, 'plugins/host/tsconfig.json')), 'tsconfig excluded')
    assert(!requireExists(join(target, 'plugins/tasks/scripts/verify-hidden.mjs')), 'plugin verify script excluded')
    assert(requireExists(join(target, 'plugins/tasks/scripts/pairing.mjs')), 'operational plugin script retained')
    assert(requireExists(join(target, 'plugins/tasks/migrations/001_init.sql')), 'migrations retained')
    assert(!requireExists(join(target, '.env')), 'local env excluded')
    const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
    assert(!('verify:all' in pkg.scripts), 'development scripts removed')
    equal(pkg.dshWfxmRuntime.kind, 'dsh-wfxm-runtime', 'runtime marker')
  })

  check('runtime bin cleanup removes nested shims and does not follow workspace links', () => {
    const tree = temp('nested-bin')
    const external = temp('linked-target')
    const bins = [
      join(tree, 'node_modules/.bin'),
      join(tree, 'node_modules/@deepseek-ai/dsh-subprocess-local/node_modules/.bin'),
      join(tree, 'plugins/calendar/node_modules/.bin'),
    ]
    for (const bin of bins) {
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'cordis'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    mkdirSync(join(external, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(external, 'node_modules/.bin/keep'), 'keep')
    mkdirSync(join(tree, 'plugins'), { recursive: true })
    symlinkSync(external, join(tree, 'plugins/gateway'), 'dir')
    const removed = removeDependencyBinDirectories(tree)
    equal(removed, 3, 'root, nested and plugin bin directories removed')
    for (const bin of bins) assert(!existsSync(bin), `still exists: ${bin}`)
    assert(existsSync(join(external, 'node_modules/.bin/keep')), 'external link target must not be traversed')
  })

  check('runtime verifier rejects escaping workspace symlink and accepts internal links', () => {
    const dir = temp('runtime-links')
    const stage = join(dir, 'stage', 'dsh-wfxm-runtime')
    mkdirSync(join(stage, 'node_modules/@dsh-wfxm'), { recursive: true })
    mkdirSync(join(stage, 'plugins/gateway'), { recursive: true })
    const link = join(stage, 'node_modules/@dsh-wfxm/gateway')
    symlinkSync('../../plugins/gateway', link, 'dir')
    writeRuntimeVerifyFixture(stage)
    const archive = join(dir, 'internal-runtime.tar.gz')
    const tar = spawnSync('tar', ['-czf', archive, '-C', join(dir, 'stage'), 'dsh-wfxm-runtime'], { encoding: 'utf8' })
    equal(tar.status, 0, `create runtime archive: ${tar.stderr}`)
    const accepted = run(['verify', '--archive', archive])
    equal(accepted.status, 0, `internal link accepted: ${accepted.stdout}${accepted.stderr}`)

    const escaping = join(dir, 'escaping-stage', 'dsh-wfxm-runtime')
    mkdirSync(join(escaping, 'node_modules/@dsh-wfxm'), { recursive: true })
    symlinkSync('/etc', join(escaping, 'node_modules/@dsh-wfxm/gateway'), 'dir')
    writeRuntimeVerifyFixture(escaping)
    const badArchive = join(dir, 'escaping-runtime.tar.gz')
    const badTar = spawnSync('tar', ['-czf', badArchive, '-C', join(dir, 'escaping-stage'), 'dsh-wfxm-runtime'], { encoding: 'utf8' })
    equal(badTar.status, 0, `create escaping archive: ${badTar.stderr}`)
    const rejected = run(['verify', '--archive', badArchive])
    equal(rejected.status, 1, 'absolute symlink rejected')
  })

  console.log(`\n${passed} passed · ${failed} failed`)
} finally {
  for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
}

function requireExists(path) {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}

if (failed > 0) process.exitCode = 1
