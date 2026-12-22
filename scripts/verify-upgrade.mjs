#!/usr/bin/env node
/**
 * Upgrade orchestration tests. Uses an isolated migrated DB, fake service
 * processes and a target directory fixture; no production service, Feishu,
 * model, live migration or real data.
 *
 *   node scripts/verify-upgrade.mjs
 *
 * Cases:
 *   1. preflight is read-only and only blocking FAILs stop it
 *   2. --apply requires --yes and a valid target before stopping anything
 *   3. --stop-after-backup keeps the old "backup + checklist" behaviour
 *   4. default --apply runs doctor → start → health against the target
 *   5. a target that cannot start rolls back to the old directory/service
 *   6. flat Release layout: `current` 在健康检查后原子切到目标，失败时不动
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts', 'upgrade.mjs')
const serviceScript = join(root, 'scripts', 'service.mjs')
const serveStub = join(root, 'scripts', 'lib', 'serve-stub.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-upgrade-${label}-`))
  temps.push(dir)
  return dir
}
function assert(ok, message) { if (!ok) throw new Error(message) }
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: ${actual} !== ${expected}`)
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
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.LD_LIBRARY_PATH
  delete env.LD_PRELOAD
  delete env.DSH_WFXM_RUNNING
  return env
}
function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 300_000,
    env: cleanEnv(env),
  })
}
function runService(args, env) {
  return spawnSync(process.execPath, [serviceScript, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env: cleanEnv(env),
  })
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}
function lockPid(dataDir) {
  try {
    const lock = JSON.parse(readFileSync(join(dataDir, 'serve.lock'), 'utf8'))
    return isAlive(lock.pid) ? lock.pid : null
  } catch {
    return null
  }
}

/** Target service stub: a detached child holds the lock/readiness. */
function serviceStub(failStart) {
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    console.error('fake target start failure')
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

function fixture(label, { failTargetStart = false } = {}) {
  const dir = temp(label)
  const dataDir = join(dir, 'data')
  const configDir = join(dir, 'config')
  const backupDir = join(dir, 'backups')
  const targetDir = join(dir, 'target')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(targetDir, 'scripts'), { recursive: true })
  writeFileSync(join(targetDir, 'package.json'), JSON.stringify({ name: 'target', version: '999.0.0-1' }))
  writeFileSync(join(targetDir, 'scripts', 'serve.mjs'), 'export {}\n')
  writeFileSync(join(targetDir, 'scripts', 'doctor.mjs'), DOCTOR_STUB)
  writeFileSync(join(targetDir, 'scripts', 'service.mjs'), serviceStub(failTargetStart))
  const envFile = join(dir, 'serve.env')
  writeFileSync(envFile, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    `DSH_WFXM_CONFIG_DIR=${configDir}`,
    `DSH_WFXM_BACKUP_DIR=${backupDir}`,
    'DSH_WFXM_CHANNEL=loopback',
    'DSH_WFXM_FOREGROUND=rule',
    // The restore drill starts serve with the parent environment, not this
    // test's process env. Keep the dsh stub in the isolated env-file so CI
    // without a global dsh exercises the same path as local development.
    `DSH_WFXM_DSH_BIN=${process.env.DSH_WFXM_DSH_BIN ?? process.execPath}`,
    `DSH_WFXM_NODE_BIN=${process.execPath}`,
    // `service.mjs` run from the real repository root manages this stub, which
    // is how the "old service is running" state is simulated.
    `DSH_WFXM_SERVE_ENTRY=${serveStub}`,
    '',
  ].join('\n'), { mode: 0o600 })
  return { dir, dataDir, configDir, backupDir, targetDir, envFile }
}

function initDatabase(f) {
  const init = spawnSync(process.execPath, [join(root, 'scripts', 'serve.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: cleanEnv({
      HOME: f.dir,
      DSH_WFXM_DATA_DIR: f.dataDir,
      DSH_WFXM_CONFIG_DIR: f.configDir,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: process.execPath,
    }),
  })
  equal(init.status, 0, `init isolated DB: ${init.stdout}${init.stderr}`)
}

function startOldService(f) {
  const result = runService(['start', '--env-file', f.envFile], { HOME: f.dir })
  equal(result.status, 0, `old service start: ${result.stdout}${result.stderr}`)
  assert(lockPid(f.dataDir) !== null, 'old service holds the lock')
}

function stopFixtureService(f) {
  try { runService(['stop', '--env-file', f.envFile], { HOME: f.dir }) } catch { /* best effort */ }
  const pid = lockPid(f.dataDir)
  if (pid !== null) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

try {
  check('preflight is read-only and rejects invalid target only when blocking', () => {
    const f = fixture('preflight')
    const before = JSON.stringify(process.env)
    const result = run(['--env-file', f.envFile, '--target-dir', f.targetDir, '--json'], { HOME: f.dir })
    equal(result.status, 0, `preflight: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'preflight', 'stage')
    assert(report.checks.some((c) => c.id === 'target-dir' && c.status === 'PASS'), 'target pass')
    assert(!report.checks.some((c) => c.id === 'service-stop'), 'no stop in preflight')
    assert(!report.backup, 'no backup in preflight')
    assert(JSON.stringify(process.env) === before, 'parent process env untouched')
    const bad = run(['--env-file', f.envFile, '--target-dir', join(f.dir, 'missing'), '--json'], { HOME: f.dir })
    equal(bad.status, 1, 'bad target blocks')
    const badReport = JSON.parse(bad.stdout)
    equal(badReport.ok, false, 'not ok')
  })

  check('apply requires --yes and valid target before stopping anything', () => {
    const f = fixture('yes')
    const result = run(['--apply', '--env-file', f.envFile, '--target-dir', f.targetDir])
    equal(result.status, 2, 'apply without yes exits 2')
    assert(/requires --yes/.test(result.stderr), 'clear safety gate')
    const blocked = run(['--apply', '--yes', '--env-file', f.envFile, '--target-dir', join(f.dir, 'missing')])
    equal(blocked.status, 1, 'invalid target blocks apply')
    assert(!/backup OK/.test(blocked.stdout), 'no backup after blocked preflight')
  })

  check('--stop-after-backup keeps the manual migration checkpoint', () => {
    const f = fixture('stop-after-backup')
    initDatabase(f)
    const result = run([
      '--apply', '--yes', '--ack-external-data', '--stop-after-backup',
      '--env-file', f.envFile, '--target-dir', f.targetDir, '--json',
    ], { HOME: f.dir })
    equal(result.status, 0, `apply: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'ready-for-manual-migration-and-start', 'stops before live migration')
    assert(report.backup?.archive, 'backup archive recorded')
    assert(report.restoreDrill?.status === 'PASS', 'restore drill pass')
    assert(existsSync(report.statePath), 'state file written')
    const state = JSON.parse(readFileSync(report.statePath, 'utf8'))
    equal(state.root, root, 'old root recorded')
    equal(state.targetDir, f.targetDir, 'target recorded')
    assert(state.runbook.some((line) => line.includes('serve.mjs --check')), 'manual migration check listed')
    assert(state.runbook.some((line) => line.startsWith('rollback:')), 'rollback warning listed')
  })

  check('default apply runs doctor/start/health on the target and leaves it running', () => {
    const f = fixture('apply')
    initDatabase(f)
    startOldService(f)
    const result = run([
      '--apply', '--yes', '--ack-external-data',
      '--env-file', f.envFile, '--target-dir', f.targetDir, '--json',
    ], { HOME: f.dir })
    equal(result.status, 0, `apply: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'running', 'closed loop finished')
    assert(report.steps.some((item) => item.name === 'doctor' && item.status === 'PASS'), 'doctor step')
    assert(report.steps.some((item) => item.name === 'start' && item.status === 'PASS'), 'start step')
    assert(report.steps.some((item) => item.name === 'health' && item.status === 'PASS'), 'health step')
    assert(report.runbook.some((line) => line.includes(`running code=${f.targetDir}`)), 'target recorded as running')
    assert(lockPid(f.dataDir) !== null, 'target service is running')
    stopFixtureService(f)
  })

  check('a target that cannot start rolls back to the old directory service', () => {
    const f = fixture('rollback', { failTargetStart: true })
    initDatabase(f)
    startOldService(f)
    const result = run([
      '--apply', '--yes', '--ack-external-data',
      '--env-file', f.envFile, '--target-dir', f.targetDir, '--json',
    ], { HOME: f.dir })
    equal(result.status, 1, `expected failure: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'rolled_back', 'stage')
    equal(report.rolledBack, true, 'rollback flag')
    assert(report.steps.some((item) => item.name === 'rollback-start' && item.status === 'PASS'), 'old code restarted')
    assert(existsSync(report.statePath), 'state file written on failure')
    const pid = lockPid(f.dataDir)
    assert(pid !== null, 'old service runs again')
    const status = runService(['status', '--env-file', f.envFile], { HOME: f.dir })
    equal(status.status, 0, `status: ${status.stdout}${status.stderr}`)
    stopFixtureService(f)
  })
  check('flat layout: current 软链在健康检查后切到目标，回滚时保持不动', () => {
    const f = fixture('current-link')
    initDatabase(f)
    startOldService(f)
    mkdirSync(join(f.dir, 'old-release'), { recursive: true })
    symlinkSync('old-release', join(f.dir, 'current'))
    const ok = run([
      '--apply', '--yes', '--ack-external-data',
      '--env-file', f.envFile, '--target-dir', f.targetDir, '--json',
    ], { HOME: f.dir })
    equal(ok.status, 0, `apply: ${ok.stdout}\n${ok.stderr}`)
    const report = JSON.parse(ok.stdout)
    assert(report.checks.some((item) => item.id === 'current-link' && item.status === 'WARN'),
      'preflight warns before the switch')
    assert(report.steps.some((item) => item.name === 'current-link' && item.status === 'PASS'),
      'current-link step ran')
    equal(realpathSync(join(f.dir, 'current')), realpathSync(f.targetDir), 'current points at the target')
    assert(report.runbook.some((line) => line.startsWith('current=') && line.includes('target')),
      'runbook records the switched link')
    stopFixtureService(f)

    const bad = fixture('current-link-rollback', { failTargetStart: true })
    initDatabase(bad)
    startOldService(bad)
    mkdirSync(join(bad.dir, 'old-release'), { recursive: true })
    symlinkSync('old-release', join(bad.dir, 'current'))
    const failedRun = run([
      '--apply', '--yes', '--ack-external-data',
      '--env-file', bad.envFile, '--target-dir', bad.targetDir, '--json',
    ], { HOME: bad.dir })
    equal(failedRun.status, 1, 'target failure still fails')
    equal(realpathSync(join(bad.dir, 'current')), realpathSync(join(bad.dir, 'old-release')),
      'current is untouched when the upgrade rolls back')
    stopFixtureService(bad)
  })
} finally {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exitCode = 1
