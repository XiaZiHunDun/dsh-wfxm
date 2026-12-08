#!/usr/bin/env node
/** Source release artifact safety tests (docs/30 P1). */
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  writeSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
    'scripts/serve.mjs',
    'scripts/doctor.mjs',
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
