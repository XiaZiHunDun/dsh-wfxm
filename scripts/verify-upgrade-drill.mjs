#!/usr/bin/env node
/**
 * Assertions for a manually provisioned cross-version upgrade drill.
 *
 * This is intentionally not part of the default CI matrix: provisioning the
 * historical checkout and its pnpm dependency layout is environment-specific.
 * It never opens Feishu, calls a model or touches a production DB.
 *
 * Required:
 *   --data <dir>           upgraded live data dir with upgrade-fixture.json
 *   --old-root <checkout>  old business version used for rollback checks
 *   --backup <tar.gz>      pre-upgrade consistent backup
 *   --work <dir>           empty/scratch dir for v11 copy and restored backup
 *
 * Optional:
 *   --env-file <path>      env used by old `serve.mjs --check`
 *   --skip-old-check      only inspect restored schema, do not run old code
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: node scripts/verify-upgrade-drill.mjs --data <dir> --old-root <dir> --backup <tar.gz> --work <dir> [--env-file <path>] [--skip-old-check]')
  process.exit(0)
}
const data = resolve(option('data', ''))
const oldRoot = resolve(option('old-root', ''))
const backup = resolve(option('backup', ''))
const work = resolve(option('work', ''))
const envFile = option('env-file')
const skipOldCheck = args.includes('--skip-old-check')
if (!data || !oldRoot || !backup || !work) {
  console.error('verify-upgrade-drill: --data, --old-root, --backup and --work are required')
  process.exit(2)
}
const fixturePath = join(data, 'upgrade-fixture.json')
if (!existsSync(fixturePath)) throw new Error(`missing ${fixturePath}`)
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
let passed = 0
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS  ${name}`) } catch (error) {
    console.error(`FAIL  ${name}: ${error.message}`)
    process.exitCode = 1
  }
}
function assert(condition, message) { if (!condition) throw new Error(message) }
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${expected}, got ${actual}`)
}
function openDb(path) { return new DatabaseSync(path, { readOnly: true }) }
function one(db, sql, ...params) { return db.prepare(sql).get(...params) }
function verifyRows(dir, expectedGateway) {
  const db = openDb(join(dir, 'ops.sqlite'))
  try {
    equal(one(db, "SELECT MAX(version) v FROM schema_migrations WHERE module='gateway'").v,
      expectedGateway, 'gateway schema')
    equal(one(db, 'PRAGMA integrity_check').integrity_check, 'ok', 'integrity')
    const task = one(db, 'SELECT status,origin_msg_id originMsgId FROM tasks WHERE id=?', fixture.doneTaskId)
    equal(task.status, 'succeeded', 'terminal task status')
    equal(task.originMsgId, 'om_upgrade_before_1', 'task origin')
    equal(one(db, 'SELECT status FROM tasks WHERE id=?', fixture.queuedTaskId).status,
      'queued', 'queued task status')
    const receipt = one(db, 'SELECT external_msg_id externalMsgId,delivered_at deliveredAt FROM receipts WHERE id=?',
      fixture.receiptId)
    equal(receipt.externalMsgId, 'om_upgrade_before_receipt', 'receipt message id')
    assert(Boolean(receipt.deliveredAt), 'receipt deliveredAt missing')
    equal(one(db, 'SELECT COUNT(*) n FROM channel_bindings WHERE actor_id=? AND revoked_at IS NULL',
      fixture.actorId).n, 1, 'active binding')
    equal(one(db, 'SELECT COUNT(*) n FROM projects WHERE id=?', fixture.projectId).n, 1, 'project')
    equal(one(db, 'SELECT content_key contentKey FROM snapshots WHERE id=?', fixture.snapshotId).contentKey,
      'upgrade-drill-content', 'snapshot')
  } finally { db.close() }
}
function verifyFiles() {
  for (const [rel, expected] of Object.entries(fixture.files)) {
    const bytes = readFileSync(join(data, rel))
    equal(bytes.length, expected.bytes, `${rel} bytes`)
    equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256, `${rel} sha256`)
  }
}
function oldCheck(dbPath = null, dataDir = null) {
  const result = spawnSync(process.execPath, [join(oldRoot, 'scripts', 'serve.mjs'), '--check',
    ...(envFile ? ['--env-file', envFile] : []),
    ...(dbPath ? ['--db', dbPath] : []),
  ], {
    cwd: oldRoot,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      ...process.env,
      LD_LIBRARY_PATH: '',
      LD_PRELOAD: '',
      DSH_WFXM_DATA_DIR: dataDir ?? work,
      ...(dbPath ? { DSH_WFXM_DB: dbPath } : {}),
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
    },
  })
  return result
}

check('upgraded DB is gateway v11 and all business probes survived', () => verifyRows(data, 11))
check('workspace/attachment/snapshot bytes match pre-upgrade SHA256', verifyFiles)

mkdirSync(work, { recursive: true })
const v11Copy = join(work, 'v11-consistent-copy.sqlite')
const live = new DatabaseSync(join(data, 'ops.sqlite'))
try { live.exec(`VACUUM INTO '${v11Copy.replaceAll("'", "''")}'`) } finally { live.close() }

if (!skipOldCheck) {
  check('old code rejects the v11 schema copy', () => {
    const result = oldCheck(v11Copy)
    assert(result.status !== 0, `old code unexpectedly accepted v11: ${result.stdout}`)
    assert(/no matching file|migration gateway v11/.test(`${result.stdout}\n${result.stderr}`),
      'failure was not the expected incompatible migration')
  })
}

const restored = join(work, 'restored')
rmSync(restored, { recursive: true, force: true })
mkdirSync(restored, { recursive: true })
const untar = spawnSync('tar', ['-xzf', backup, '-C', restored], { encoding: 'utf8', timeout: 180_000 })
if (untar.status !== 0) throw new Error(`restore archive failed: ${untar.stderr}`)
check('restored pre-upgrade backup is v10 with all probes', () => verifyRows(restored, 10))
if (!skipOldCheck) {
  check('old code starts 8/8 from restored v10 backup', () => {
    const result = oldCheck(null, restored)
    equal(result.status, 0, 'old serve --check')
    assert(/shutdown --check passed/.test(result.stdout), 'missing clean check marker')
  })
}
console.log(`\nupgrade drill assertions: ${passed} passed`)
console.log('NOTE: service start/restart/stop and in-flight task resume require separate live-process evidence.')
