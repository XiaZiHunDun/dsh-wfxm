#!/usr/bin/env node
/**
 * `update` suite (docs/32 §5 cases 1–4).
 *
 * Every case runs against a throwaway prefix (`releases/<version>` + `current`),
 * an isolated HOME/data/state dir and fake runtime archives. The service, doctor
 * and backup scripts inside the fixtures are stubs, so nothing here starts real
 * serve.mjs, opens Feishu, calls a model or touches production data.
 *
 *   node scripts/verify-update.mjs
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { download } from './lib/download.mjs'



const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const updateScript = join(root, 'scripts', 'update.mjs')
const serviceScript = join(root, 'scripts', 'service.mjs')
const PLATFORM = `${process.platform}/${process.arch}`
const temps = []

const fixtures = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-update-${label}-`))
  temps.push(dir)
  return dir
}
function assert(ok, message) {
  if (!ok) throw new Error(message)
}
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n${error?.stack ?? error}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n${error?.stack ?? error}`)
  }
}

/** Service stub: a detached child holds the lock so liveness checks behave. */
function serviceStub({ failStart }) {
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const command = process.argv[2] ?? 'status'
const dir = process.env.DSH_WFXM_DATA_DIR
const lockFile = join(dir, 'serve.lock')
const readyFile = join(dir, 'readiness')

if (command === 'stop') {
  try {
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
    try { process.kill(lock.pid, 'SIGKILL') } catch {}
  } catch {}
  rmSync(lockFile, { force: true })
  rmSync(readyFile, { force: true })
  console.log('stopped')
  process.exit(0)
}
if (command === 'start') {
  if (${failStart}) {
    console.error('fake start failure')
    process.exit(1)
  }
  mkdirSync(dir, { recursive: true })
  const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], { detached: true, stdio: 'ignore' })
  child.unref()
  writeFileSync(lockFile, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }))
  writeFileSync(readyFile, JSON.stringify({ at: new Date().toISOString() }))
  console.log('started')
  process.exit(0)
}
console.log('fake service')
process.exit(0)
`
}

const DOCTOR_STUB = `#!/usr/bin/env node
console.log(JSON.stringify({ ok: true, checks: [] }))
process.exit(0)
`

const BACKUP_STUB = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const out = process.env.DSH_WFXM_BACKUP_DIR
mkdirSync(out, { recursive: true })
const archive = join(out, 'dsh-wfxm-test.tar.gz')
writeFileSync(archive, 'fake backup')
console.log(JSON.stringify({ ok: true, archive, sha256: '${'0'.repeat(64)}', counts: {} }))
`

/** Minimal runtime tree that passes `release-artifact verify`. */
function writeTree(dir, version, { failStart = false } = {}) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', '@dsh-wfxm'), { recursive: true })
  for (const name of ['host', 'gateway', 'tasks', 'feishu']) {
    mkdirSync(join(dir, 'plugins', name, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'plugins', name, 'lib', 'index.js'), 'export {}\n')
  }
  mkdirSync(join(dir, 'plugins', 'orchestrator', 'assets'), { recursive: true })
  writeFileSync(join(dir, 'plugins', 'orchestrator', 'assets', 'frontdesk.sdk.patch.yml'), 'assets: []\n')

  writeFileSync(join(dir, 'scripts', 'serve.mjs'), 'console.log("serve stub")\n')
  writeFileSync(join(dir, 'scripts', 'doctor.mjs'), DOCTOR_STUB)
  writeFileSync(join(dir, 'scripts', 'backup.mjs'), BACKUP_STUB)
  writeFileSync(join(dir, 'scripts', 'service.mjs'), serviceStub({ failStart }))
  // The updater ships an archive verifier inside every runtime release.
  writeFileSync(join(dir, 'scripts', 'update.mjs'), 'console.log("update stub")\n')
  writeFileSync(join(dir, 'scripts', 'release-artifact.mjs'), 'console.log("verify stub")\n')
  // Runtime archives carry the one-command installer and its env template.
  writeFileSync(join(dir, 'scripts', 'install.mjs'), 'console.log("install stub")\n')
  writeFileSync(join(dir, 'install.sh'), '#!/bin/sh\nexit 0\n')
  mkdirSync(join(dir, 'deploy'), { recursive: true })
  writeFileSync(join(dir, 'deploy', 'wfxm.env.example'), '# fixture\n')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-wfxm',
    private: true,
    type: 'module',
    version: '0.0.0',
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'release.json'), `${JSON.stringify({
    version, commit: 'deadbeef', runtime: true,
  }, null, 2)}\n`)
  const scripts = [
    'scripts/serve.mjs', 'scripts/doctor.mjs', 'scripts/backup.mjs', 'scripts/service.mjs',
    'scripts/install.mjs',
  ]
  writeFileSync(join(dir, 'runtime-manifest.json'), `${JSON.stringify({
    schema: 1,
    kind: 'dsh-wfxm-runtime',
    version,
    commit: 'deadbeef',
    artifactSchema: 1,
    node: '>=24.9.0',
    dsh: '0.2.1-rc.2',
    platform: PLATFORM,
    scripts,
    plugins: ['feishu', 'gateway', 'host', 'tasks'],
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'release-manifest.json'), `${JSON.stringify({
    schema: 1,
    kind: 'dsh-wfxm-runtime-release',
    version,
    commit: 'deadbeef',
    artifactSchema: 1,
    node: '>=24.9.0 (verified with 24.11.0)',
    dsh: '0.2.1-rc.2',
    platform: PLATFORM,
    plugins: ['feishu', 'gateway', 'host', 'tasks'],
  }, null, 2)}\n`)
}

function prefixEnv(fixture, extra = {}) {
  return {
    ...process.env,
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_DATA_HOME: join(fixture.home, '.local', 'share'),
    XDG_STATE_HOME: join(fixture.home, '.local', 'state'),
    DSH_WFXM_DATA_DIR: fixture.dataDir,
    DSH_WFXM_BACKUP_DIR: fixture.backupDir,
    DSH_WFXM_STATE_DIR: fixture.stateDir,
    DSH_WFXM_CHANNEL: 'loopback',
    DSH_WFXM_FOREGROUND: 'rule',
    DSH_WFXM_DSH_BIN: process.execPath,
    LD_LIBRARY_PATH: '',
    ...extra,
  }
}

function startFakeService(fixture, releaseDir = fixture.releaseDir) {
  const result = spawnSync(process.execPath, [join(releaseDir, 'scripts', 'service.mjs'), 'start'], {
    env: prefixEnv(fixture),
    encoding: 'utf8',
    timeout: 60_000,
  })
  equal(result.status, 0, `fixture service start: ${result.stdout}${result.stderr}`)
}

function fixture(label, { version = '2026.12.10-7', extraReleases = [], layout = 'nested' } = {}) {
  const dir = temp(label)
  const f = {
    dir,
    version,
    layout,
    prefix: layout === 'flat' ? join(dir, 'app') : join(dir, 'prefix'),
    home: join(dir, 'home'),
    dataDir: join(dir, 'data'),
    backupDir: join(dir, 'backups'),
    stateDir: join(dir, 'state'),
  }
  mkdirSync(f.home, { recursive: true })
  mkdirSync(join(f.dataDir, 'workspace'), { recursive: true })
  writeFileSync(join(f.dataDir, 'ops.sqlite'), '')
  writeFileSync(join(f.dataDir, 'workspace', 'sentinel.txt'), 'kept across update\n')
  f.releaseDir = releaseDir(f, version)
  mkdirSync(f.releaseDir, { recursive: true })
  writeTree(f.releaseDir, version)
  for (const name of extraReleases) {
    mkdirSync(releaseDir(f, name), { recursive: true })
    writeTree(releaseDir(f, name), name)
  }
  symlinkSync(releaseLink(f, version), join(f.prefix, 'current'), 'dir')
  fixtures.push(f)
  startFakeService(f)
  return f
}

/** `releases/<version>` for the nested layout, `dsh-wfxm-<version>` for install.sh. */
function releaseDir(fixture, version) {
  return fixture.layout === 'flat'
    ? join(fixture.prefix, `dsh-wfxm-${version}`)
    : join(fixture.prefix, 'releases', version)
}

function releaseLink(fixture, version) {
  return fixture.layout === 'flat' ? `dsh-wfxm-${version}` : join('releases', version)
}

function makeArchive(fixture, version, options = {}) {
  const base = `dsh-wfxm-${version}`
  const stage = join(fixture.dir, `stage-${version}-${Object.keys(options).length}`)
  const treeDir = join(stage, base)
  mkdirSync(treeDir, { recursive: true })
  writeTree(treeDir, version, options)
  const outDir = join(fixture.dir, 'artifacts')
  mkdirSync(outDir, { recursive: true })
  const archive = join(outDir, `${base}-runtime.tar.gz`)
  execFileSync('tar', ['-czf', archive, '-C', stage, base], { stdio: 'pipe' })
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex')
  const checksum = `${archive}.sha256`
  writeFileSync(checksum, `${sha256}  ${base}-runtime.tar.gz\n`)
  return { archive, checksum, version, sha256 }
}

function runUpdate(fixture, args, extra = {}, prefix = fixture.prefix) {
  return spawnSync(process.execPath, [updateScript, '--prefix', prefix, ...args], {
    cwd: root,
    env: prefixEnv(fixture, extra),
    encoding: 'utf8',
    timeout: 300_000,
  })
}

function releaseNames(fixture) {
  const dir = fixture.layout === 'flat' ? fixture.prefix : join(fixture.prefix, 'releases')
  return readdirSync(dir)
    .map((name) => /^dsh-wfxm-(.+)$/.exec(name)?.[1] ?? name)
    .filter((name) => /^\d{4}\.\d{2}\.\d{2}-\d+$/.test(name))
    .sort()
}

try {
  check('source checkout without --prefix is refused', () => {
    const result = spawnSync(process.execPath, [updateScript], {
      cwd: root,
      env: { ...process.env, LD_LIBRARY_PATH: '' },
      encoding: 'utf8',
      timeout: 60_000,
    })
    equal(result.status, 1, `expected refusal: ${result.stdout}${result.stderr}`)
    assert(/not an installed release prefix/.test(result.stderr), 'clear refusal message')
  })

  check('check is read-only, exit 10 when a newer release exists, and prints the plan', () => {
    const f = fixture('check')
    const next = makeArchive(f, '2026.12.11-1')
    const result = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--json'])
    equal(result.status, 10, `check exit: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.updateAvailable, true, 'update available')
    equal(report.current, f.version, 'current version')
    equal(report.latest, '2026.12.11-1', 'target version')
    equal(report.plan.prefix, f.prefix, 'plan prefix')
    equal(report.plan.layout, f.layout, 'plan layout')
    equal(report.plan.service.running, true, 'plan sees the running service')
    equal(report.plan.schema.target, 1, 'plan reads artifactSchema from the archive manifest')
    assert(report.plan.steps.includes('backup') && report.plan.steps.includes('health'), 'plan lists steps')
    equal(realpathSync(join(f.prefix, 'current')), realpathSync(f.releaseDir), 'current untouched')
    const cache = JSON.parse(readFileSync(join(f.stateDir, 'update', 'check.json'), 'utf8'))
    equal(cache.updateAvailable, true, 'check cache written')
    assert(!existsSync(join(f.prefix, 'releases', '2026.12.11-1')), 'check does not extract')

    const text = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum])
    equal(text.status, 10, 'text check exit')
    assert(/steps resolve/.test(text.stdout), `plan printed: ${text.stdout}`)
    assert(/update available/.test(text.stdout), 'next command printed')

    const hint = spawnSync(process.execPath, [serviceScript, 'status'], {
      env: prefixEnv(f),
      encoding: 'utf8',
      timeout: 60_000,
    })
    equal(hint.status, 0, `status: ${hint.stdout}${hint.stderr}`)
    // The cache names its release root; a run from this checkout must ignore it...
    assert(!/is available/.test(hint.stdout), `foreign check cache must stay hidden: ${hint.stdout}`)
    // ...while a cache written for this very root is shown.
    writeFileSync(join(f.stateDir, 'update', 'check.json'), `${JSON.stringify({
      schema: 1,
      checkedAt: new Date().toISOString(),
      current: f.version,
      currentRoot: realpathSync(root),
      latest: '2026.12.12-1',
      updateAvailable: true,
      source: 'archive',
    })}\n`)
    const ownHint = spawnSync(process.execPath, [serviceScript, 'status'], {
      env: prefixEnv(f),
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert(/release 2026\.12\.12-1 is available/.test(ownHint.stdout), `own hint: ${ownHint.stdout}`)

    const same = makeArchive(f, f.version)
    const noop = runUpdate(f, ['--archive', same.archive, '--sha256', same.checksum, '--json'])
    equal(noop.status, 0, `up-to-date exit: ${noop.stdout}${noop.stderr}`)
    equal(JSON.parse(noop.stdout).updateAvailable, false, 'no update')
  })

  check('env-file discovery follows DSH_WFXM_ENV_FILE then DSH_WFXM_CONFIG_DIR', () => {
    const f = fixture('env-discovery')
    const next = makeArchive(f, '2026.12.11-1')
    const configDir = join(f.dir, 'cfg')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'serve.env'), 'DSH_WFXM_CHANNEL=loopback\n', { mode: 0o600 })
    const fromConfig = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--json'], {
      DSH_WFXM_CONFIG_DIR: configDir,
      DSH_WFXM_ENV_FILE: '',
    })
    equal(fromConfig.status, 10, fromConfig.stderr)
    equal(JSON.parse(fromConfig.stdout).plan.envFile, join(configDir, 'serve.env'), 'config dir wins')

    const explicit = join(f.dir, 'explicit.env')
    writeFileSync(explicit, 'DSH_WFXM_CHANNEL=loopback\n', { mode: 0o600 })
    const fromEnv = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--json'], {
      DSH_WFXM_CONFIG_DIR: configDir,
      DSH_WFXM_ENV_FILE: explicit,
    })
    equal(fromEnv.status, 10, fromEnv.stderr)
    equal(JSON.parse(fromEnv.stdout).plan.envFile, explicit, 'DSH_WFXM_ENV_FILE wins')
  })

  check('offline check uses the cache and fails cleanly without one', () => {
    const f = fixture('offline')
    const empty = runUpdate(f, ['--offline', '--json'])
    equal(empty.status, 1, `empty cache: ${empty.stdout}${empty.stderr}`)
    assert(/缓存/.test(empty.stderr), 'hint names the cache')

    const updateDir = join(f.stateDir, 'update')
    mkdirSync(updateDir, { recursive: true })
    const checkedAt = '2026-12-14T00:00:00.000Z'
    writeFileSync(join(updateDir, 'check.json'), `${JSON.stringify({
      schema: 1,
      checkedAt,
      current: f.version,
      currentRoot: realpathSync(f.releaseDir),
      latest: '2026.12.11-1',
      updateAvailable: true,
      source: 'archive',
      plan: { target: { version: '2026.12.11-1', artifactSchema: 1 } },
    })}\n`)
    const cached = runUpdate(f, ['--offline', '--json'])
    equal(cached.status, 10, `cached check: ${cached.stdout}${cached.stderr}`)
    const report = JSON.parse(cached.stdout)
    equal(report.source, 'cache', 'source')
    equal(report.stale, true, 'stale flag')
    equal(report.plan.target.artifactSchema, 1, 'schema reused from cache')
    equal(report.plan.schema.changed, false, 'same schema')
    equal(report.checkedAt, checkedAt, 'cache timestamp preserved')
    const cache = JSON.parse(readFileSync(join(updateDir, 'check.json'), 'utf8'))
    equal(cache.checkedAt, checkedAt, 'offline must not rewrite the cache')
  })

  check('happy path switches current, keeps data and backup, prunes with --keep', () => {
    const f = fixture('happy', { extraReleases: ['2026.12.01-1', '2026.12.02-1', '2026.12.03-1'] })
    const next = makeArchive(f, '2026.12.11-1')
    const result = runUpdate(f, [
      '--archive', next.archive, '--sha256', next.checksum, '--yes', '--json', '--keep', '2',
    ])
    equal(result.status, 0, `update: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.ok, true, 'ok')
    equal(report.stage, 'running', 'stage')
    equal(report.from.version, f.version, 'from version')
    equal(report.to.version, '2026.12.11-1', 'to version')
    equal(realpathSync(join(f.prefix, 'current')), join(f.prefix, 'releases', '2026.12.11-1'), 'current switched')
    assert(existsSync(join(f.dataDir, 'workspace', 'sentinel.txt')), 'data kept')
    assert(report.backup !== null && existsSync(report.backup), 'backup archive recorded and present')
    assert(existsSync(join(f.dataDir, 'readiness')), 'new version reports readiness')
    equal(releaseNames(f).join(','), '2026.12.03-1,2026.12.10-7,2026.12.11-1', 'current + 2 kept')
    const receipt = JSON.parse(readFileSync(join(f.stateDir, 'update', 'last.json'), 'utf8'))
    equal(receipt.stage, 'running', 'receipt stage')
    equal(receipt.rolledBack, false, 'receipt rolledBack')
    assert(readdirSync(join(f.stateDir, 'update')).some((name) => name.startsWith('update-') && name.endsWith('.log')),
      'update log written')
    assert(!existsSync(join(f.prefix, '.tmp')), 'download cache removed after success')
    const cache = JSON.parse(readFileSync(join(f.stateDir, 'update', 'check.json'), 'utf8'))
    equal(cache.current, '2026.12.11-1', 'check cache points at the new version')
    equal(cache.updateAvailable, false, 'check cache no longer advertises an update')
  })

  check('checksum mismatch leaves current and the service untouched', () => {
    const f = fixture('badsum')
    const next = makeArchive(f, '2026.12.11-1')
    appendFileSync(next.archive, 'tampered')
    const result = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--yes', '--json'])
    assert(result.status !== 0, `expected failure: ${result.stdout}${result.stderr}`)
    equal(realpathSync(join(f.prefix, 'current')), realpathSync(f.releaseDir), 'current unchanged')
    assert(existsSync(join(f.dataDir, 'readiness')), 'service not stopped')
    assert(!existsSync(join(f.prefix, 'releases', '2026.12.11-1')), 'no release directory created')
    assert(!readdirSync(f.prefix).some((name) => name.startsWith('.staging-')), 'staging cleaned up')
  })

  check('failed start rolls the code back to the previous release', () => {
    const f = fixture('rollback')
    const next = makeArchive(f, '2026.12.11-1', { failStart: true })
    const result = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--yes', '--json'])
    equal(result.status, 1, `expected failure: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'rolled_back', 'stage')
    equal(report.rolledBack, true, 'rolledBack')
    equal(realpathSync(join(f.prefix, 'current')), realpathSync(f.releaseDir), 'current back to the old release')
    assert(existsSync(join(f.dataDir, 'readiness')), 'old version running again')
    const receipt = JSON.parse(readFileSync(join(f.stateDir, 'update', 'last.json'), 'utf8'))
    equal(receipt.rolledBack, true, 'receipt records the rollback')
  })

  check('restore-backup replaces the database and keeps the previous copy', () => {
    const f = fixture('restore')
    const stage = join(f.dir, 'backup-stage')
    mkdirSync(join(stage, 'media'), { recursive: true })
    writeFileSync(join(stage, 'ops.sqlite'), 'restored-db')
    writeFileSync(join(stage, 'media', 'restored.txt'), 'restored\n')
    writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify({
      tag: 'dsh-wfxm-test', createdAt: new Date().toISOString(), counts: { tasks: 3 },
    })}\n`)
    const archive = join(f.dir, 'dsh-wfxm-test.tar.gz')
    execFileSync('tar', ['-czf', archive, '-C', stage, '.'], { stdio: 'pipe' })
    writeFileSync(`${archive}.sha256`, `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  dsh-wfxm-test.tar.gz\n`)
    const result = runUpdate(f, ['--restore-backup', archive, '--yes', '--json'])
    equal(result.status, 0, `restore: ${result.stdout}${result.stderr}`)
    equal(readFileSync(join(f.dataDir, 'ops.sqlite'), 'utf8'), 'restored-db', 'database replaced')
    assert(existsSync(join(f.dataDir, 'media', 'restored.txt')), 'data directories restored')
    assert(readdirSync(f.dataDir).some((name) => name.startsWith('ops.sqlite.before-restore-')),
      'previous database kept')
    equal(JSON.parse(result.stdout).stage, 'restored', 'receipt stage')
  })

  check('concurrent update exits 3 and names the holder', () => {
    const f = fixture('lock')
    mkdirSync(join(f.stateDir, 'update'), { recursive: true })
    writeFileSync(join(f.stateDir, 'update', 'lock.json'), `${JSON.stringify({
      pid: process.pid, startedAt: new Date().toISOString(),
    })}\n`)
    const next = makeArchive(f, '2026.12.11-1')
    const result = runUpdate(f, ['--archive', next.archive, '--sha256', next.checksum, '--yes'])
    equal(result.status, 3, `expected lock exit: ${result.stdout}${result.stderr}`)
    assert(/another update is running/.test(result.stderr), `holder reported: ${result.stderr}`)
    equal(realpathSync(join(f.prefix, 'current')), realpathSync(f.releaseDir), 'current unchanged')
  })
  check('flat install.sh layout updates in place and prunes', () => {
    const f = fixture('flat', {
      layout: 'flat',
      extraReleases: ['2026.12.01-1', '2026.12.02-1', '2026.12.03-1'],
    })
    const next = makeArchive(f, '2026.12.11-1')
    // Started from the version directory: `--prefix` must accept both layouts.
    const result = runUpdate(
      f,
      ['--archive', next.archive, '--sha256', next.checksum, '--yes', '--json', '--keep', '2'],
      {},
      f.releaseDir,
    )
    equal(result.status, 0, `update: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.ok, true, 'ok')
    equal(report.stage, 'running', 'stage')
    equal(report.to.version, '2026.12.11-1', 'to version')
    equal(
      realpathSync(join(f.prefix, 'current')),
      join(f.prefix, 'dsh-wfxm-2026.12.11-1'),
      'current switched in place',
    )
    assert(existsSync(join(f.prefix, 'dsh-wfxm-2026.12.11-1', 'release.json')),
      'new version unpacked next to the old one')
    assert(!existsSync(join(f.prefix, 'releases')), 'flat layout must not grow a releases/ directory')
    equal(releaseNames(f).join(','), '2026.12.03-1,2026.12.10-7,2026.12.11-1', 'current + 2 kept')
    assert(existsSync(join(f.dataDir, 'workspace', 'sentinel.txt')), 'data kept')
    return 'flat layout'
  })

  await checkAsync('download resumes after a dropped transfer and reports progress', async () => {
    const dir = temp('download')
    const size = 180 * 1024
    const half = Math.floor(size / 2)
    // The server runs in its own process: download() blocks on `spawnSync`,
    // so an in-process server could never answer.
    const serverScript = join(dir, 'server.mjs')
    writeFileSync(serverScript, `
import { createServer } from 'node:http'
const payload = Buffer.alloc(${size})
for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251
let dropped = false
createServer((request, response) => {
  if (!dropped) {
    dropped = true
    response.writeHead(200, { 'content-length': payload.length })
    response.write(payload.subarray(0, ${half}))
    setTimeout(() => response.destroy(), 20)
    return
  }
  const match = /^bytes=(\\d+)-/.exec(request.headers.range ?? '')
  const start = match === null ? 0 : Number(match[1])
  response.writeHead(match === null ? 200 : 206, {
    'content-length': payload.length - start,
    connection: 'close',
    ...(match === null ? {} : { 'content-range': \`bytes \${start}-\${payload.length - 1}/\${payload.length}\` }),
  })
  response.end(payload.subarray(start))
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
`)
    const child = spawn(process.execPath, [serverScript], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      const port = await new Promise((done, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start')), 15_000)
        child.stdout.once('data', (chunk) => {
          clearTimeout(timer)
          done(String(chunk).trim())
        })
      })
      const dest = join(dir, 'asset.bin')
      const partFile = `${dest}.part`
      const expected = Buffer.alloc(size)
      for (let index = 0; index < expected.length; index += 1) expected[index] = index % 251
      const lines = []
      await download(`http://127.0.0.1:${port}/asset.bin`, dest, {
        label: 'asset.bin',
        size,
        log: (line) => lines.push(line),
      })
      assert(readFileSync(dest).equals(expected), 'resumed file matches the source bytes')
      assert(!existsSync(partFile), 'partial file renamed away after success')
      assert(lines[0].startsWith('downloading asset.bin'), `progress start: ${lines[0]}`)
      assert(lines.some((line) => line.startsWith('resuming asset.bin')), `resume logged: ${lines.join(' | ')}`)
      assert(lines.at(-1).startsWith('downloaded asset.bin'), `progress end: ${lines.at(-1)}`)
    } finally {
      child.kill('SIGKILL')
    }
  })
} finally {
  for (const f of fixtures) {
    try {
      const lock = JSON.parse(readFileSync(join(f.dataDir, 'serve.lock'), 'utf8'))
      process.kill(lock.pid, 'SIGKILL')
    } catch {
      // The fake child is already gone.
    }
  }
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}

await checkAsync('BN profile links: version-pinned links are repointed at current, others stay', async () => {
  const { relinkProfiles, referencedReleases, versionOfReleaseLink } = await import('./lib/profile-links.mjs')
  const base = temp('links')
  const prefix = join(base, 'app')
  const dshHome = join(base, 'dsh')
  mkdirSync(join(prefix, 'current', 'plugins', 'knowledge'), { recursive: true })
  mkdirSync(join(prefix, 'current', 'plugins', 'media'), { recursive: true })
  mkdirSync(join(prefix, 'dsh-wfxm-2026.12.18-1'), { recursive: true })
  const scope = join(dshHome, 'profiles', 'headless', 'node_modules', '@dsh-wfxm')
  mkdirSync(scope, { recursive: true })
  symlinkSync(join(prefix, 'dsh-wfxm-2026.12.18-1'), join(scope, 'knowledge'), 'dir')
  symlinkSync('/opt/elsewhere/media', join(scope, 'media'), 'dir')
  equal(versionOfReleaseLink(join(prefix, 'dsh-wfxm-2026.12.18-1'), prefix), '2026.12.18-1')
  equal(versionOfReleaseLink('/opt/elsewhere/media', prefix), null)
  equal(JSON.stringify([...referencedReleases({ dshHome, prefix })]), '["2026.12.18-1"]')
  const relinked = relinkProfiles({ dshHome, prefix })
  equal(relinked.length, 1)
  equal(readlinkSync(join(scope, 'knowledge')), join(prefix, 'current', 'plugins', 'knowledge'))
  equal(readlinkSync(join(scope, 'media')), '/opt/elsewhere/media')
  equal(referencedReleases({ dshHome, prefix }).size, 0)
  return 'ok'
})

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exitCode = 1
