#!/usr/bin/env node
/** Upgrade orchestration state-machine and backup JSON tests (docs/30 P1). */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { executeRollback, executeUpgrade, planUpgrade, UpgradeError } from './lib/upgrade.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-upgrade-test-${label}-`))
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

function fixture({ db = true, release = true } = {}) {
  const base = temp('fixture')
  const releaseRoot = join(base, 'opt')
  const source = join(base, 'source')
  const dataDir = join(base, 'data')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(source, 'scripts'), { recursive: true })
  writeFileSync(join(source, 'package.json'), '{"name":"fixture"}\n')
  writeFileSync(join(source, 'release.json'), JSON.stringify({ version: '2026.12.08-1' }))
  writeFileSync(join(source, 'scripts/serve.mjs'), 'export const ok = true\n')
  if (db) writeFileSync(join(dataDir, 'ops.sqlite'), 'fixture-db')
  const options = planUpgrade({
    version: '2026.12.08-1',
    root: releaseRoot,
    release: source,
    dataDir,
    db: join(dataDir, 'ops.sqlite'),
    scriptsRoot: root,
    envFile: join(base, 'missing.env'),
    switch: false,
  })
  if (!release) rmSync(source, { recursive: true, force: true })
  return { base, source, dataDir, options, releaseRoot }
}

function installFixtureRelease(options) {
  const target = join(options.root, 'releases', options.version)
  mkdirSync(dirname(target), { recursive: true })
  spawnSync('cp', ['-a', resolve(options.release, '.'), target])
  return target
}

function hooks(overrides = {}) {
  const calls = []
  return {
    calls,
    verifyRelease: () => calls.push('verify'),
    makeBackup: (_options, _target, backup) => {
      calls.push('backup')
      return backup ?? { archive: '/tmp/pre-upgrade.tar.gz', created: true, sha256: 'a'.repeat(64) }
    },
    restoreDrill: () => {
      calls.push('drill')
      return { ok: true }
    },
    preflight: () => {
      calls.push('preflight')
      return { ok: true, pending: [{ module: 'tasks', version: 2 }], modified: [], missingFiles: [] }
    },
    switchCurrent: (_options, _target) => {
      calls.push('switch')
      return { switched: true, current: 'releases/v1' }
    },
    ...overrides,
  }
}

function expectBlocked(options, hookOverrides, stepPattern) {
  try {
    executeUpgrade(options, hooks(hookOverrides))
    throw new Error('expected upgrade to block')
  } catch (error) {
    assert(error instanceof UpgradeError, `expected UpgradeError, got ${error}`)
    assert(stepPattern.test(`${error.step} ${error.message}`), `unexpected step: ${error.step} ${error.message}`)
    equal(error.upgradeState.ok, false, 'state marked failed')
    return error
  }
  throw new Error('expected upgrade to block')
}

check('first install without DB skips backup/drill and does not switch by default', () => {
  const { options, source } = fixture({ db: false })
  const h = hooks()
  const state = executeUpgrade(options, h)
  equal(state.ok, true, 'upgrade prepared')
  assert(!h.calls.includes('backup'), 'no backup for nonexistent DB')
  assert(!h.calls.includes('drill'), 'no drill without archive')
  assert(!h.calls.includes('switch'), 'switch hook not called without --switch')
  assert(existsSync(source), 'source release directory preserved')
  assert(existsSync(join(options.root, 'releases', options.version, 'scripts/serve.mjs')), 'copied into release layout')
})

check('existing DB: backup → drill → preflight; pending migrations accepted with restore point', () => {
  const { options } = fixture()
  const h = hooks()
  const state = executeUpgrade(options, h)
  equal(state.ok, true, 'upgrade prepared')
  equal(h.calls.join(','), 'verify,backup,drill,preflight', 'ordered gates')
  equal(state.preflight.pending.length, 1, 'pending recorded')
})

check('backup failure stops before drill/preflight/switch', () => {
  const { options } = fixture()
  expectBlocked(options, {
    makeBackup: () => { throw new UpgradeError('backup failed', { step: 'backup' }) },
    preflight: () => { throw new Error('must not run') },
    switchCurrent: () => { throw new Error('must not switch') },
  }, /backup/)
})

check('restore drill failure stops before preflight/switch', () => {
  const { options } = fixture()
  expectBlocked(options, {
    restoreDrill: () => { throw new UpgradeError('row count mismatch', { step: 'restore-drill' }) },
    preflight: () => { throw new Error('must not run') },
  }, /restore-drill/)
})

check('preflight modified/missing migration failure blocks switch', () => {
  const { options } = fixture()
  expectBlocked(options, {
    preflight: () => ({ ok: false, pending: [], modified: [{ module: 'tasks' }], missingFiles: [] }),
    switchCurrent: () => { throw new Error('must not switch') },
  }, /preflight/)
})

check('--switch is the only path that invokes atomic current switch', () => {
  const { options } = fixture()
  options.switch = true
  const h = hooks()
  const state = executeUpgrade(options, h)
  assert(h.calls.includes('switch'), 'switch called')
  assert(h.calls.filter((call) => call === 'verify').length === 2, 'pre/post switch verification')
  equal(state.steps.at(-1).step, 'post-switch-verify', 'post-switch verify is final step')
})

check('post-switch verification failure does not claim current is unchanged', () => {
  const { options } = fixture()
  options.switch = true
  let verifications = 0
  const error = expectBlocked(options, {
    verifyRelease: () => {
      verifications += 1
      if (verifications === 2) throw new UpgradeError('startup failed after switch', { step: 'release-verify' })
    },
  }, /startup failed after switch/)
  assert(error.upgradeState.next.includes('already changed'), 'failure guidance distinguishes post-switch state')
})

check('package release version must match requested version', () => {
  const { options, source } = fixture()
  writeFileSync(join(source, 'release.json'), JSON.stringify({ version: 'other-version' }))
  expectBlocked(options, {}, /version mismatch/)
  assert(!existsSync(join(options.root, 'releases', options.version)), 'mismatched release not installed')
})

check('existing target release is never overwritten', () => {
  const { options } = fixture()
  const target = join(options.root, 'releases', options.version)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'marker'), 'keep')
  expectBlocked(options, {}, /already exists|unpack/)
  equal(readFileSync(join(target, 'marker'), 'utf8'), 'keep', 'existing content untouched')
})

check('--skip-restore-drill requires explicit unsafe acknowledgement', () => {
  const { options } = fixture()
  options.skipRestoreDrill = true
  expectBlocked(options, {}, /allow-unsafe/)
  options.allowUnsafe = true
  options.skipInstall = true
  const state = executeUpgrade(options, hooks())
  equal(state.ok, true, 'explicit unsafe drill skip allowed for tests/emergency')
})

check('plan uses DSH_WFXM_DB and never prints environment values', () => {
  const base = temp('plan')
  const envFile = join(base, 'serve.env')
  writeFileSync(envFile, 'DSH_WFXM_DATA_DIR=/tmp/from-env\nDSH_WFXM_DB=/tmp/from-env/custom.sqlite\nSECRET_TOKEN=do-not-report\n')
  const planned = planUpgrade({
    version: '2026.12.08-2', root: join(base, 'opt'), skipInstall: true,
    envFile, scriptsRoot: root,
  })
  equal(planned.dbPath, '/tmp/from-env/custom.sqlite', 'DB from env file')
  assert(!JSON.stringify(planned).includes('do-not-report'), 'env file secret value not copied into plan')
})

check('rollback requires explicit target and refuses missing DB unless risk acknowledged', () => {
  const { options } = fixture({ db: false })
  options.mode = 'rollback'
  try {
    executeRollback({ ...options, to: undefined }, {})
    throw new Error('expected missing --to block')
  } catch (error) {
    assert(/--to/.test(error.message), `unexpected error: ${error.message}`)
  }
  installFixtureRelease(options)
  try {
    executeRollback({ ...options, to: options.version }, { verifyRelease: () => {} })
    throw new Error('expected missing DB compatibility block')
  } catch (error) {
    equal(error.step, 'rollback-preflight', 'blocked before switch')
  }
  const result = executeRollback({
    ...options, to: options.version, allowMigrationRisk: true, switch: true,
  }, { verifyRelease: () => {}, switchCurrent: () => ({ switched: true }) })
  equal(result.ok, true, 'explicit risk acknowledgement allows disaster recovery path')
  equal(result.switched, true, 'explicit switch changes current')
})

check('backup --json emits one parseable document and sidecar', () => {
  const base = temp('backup-json')
  const dataDir = join(base, 'data')
  const outDir = join(base, 'backups')
  mkdirSync(dataDir, { recursive: true })
  const seed = spawnSync(process.execPath, [join(root, 'scripts/serve.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      LD_LIBRARY_PATH: '',
      DSH_WFXM_DATA_DIR: dataDir,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
    },
    timeout: 180_000,
  })
  equal(seed.status, 0, `seed failed: ${seed.stdout}${seed.stderr}`)
  const backupEnv = { ...process.env, LD_LIBRARY_PATH: '' }
  delete backupEnv.DSH_WFXM_RESTIC_REPO
  const result = spawnSync(process.execPath, [
    join(root, 'scripts/backup.mjs'), '--data-dir', dataDir, '--out', outDir, '--json', '--no-prune',
  ], {
    cwd: root,
    encoding: 'utf8',
    env: backupEnv,
    timeout: 180_000,
  })
  equal(result.status, 0, `backup failed: ${result.stdout}${result.stderr}`)
  const report = JSON.parse(result.stdout)
  assert(existsSync(report.archive), 'archive exists')
  assert(existsSync(report.checksum), 'sidecar exists')
  equal(report.ok, true, 'ok marker')
})

console.log(`\n${passed} passed · ${failed} failed`)
for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
if (failed > 0) process.exitCode = 1
