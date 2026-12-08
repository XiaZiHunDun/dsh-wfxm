#!/usr/bin/env node
/** Upgrade migration compatibility + verified pre-upgrade backup tests. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
import { DatabaseSync } from 'node:sqlite'

import { compareMigrations, migrationInventory, readAppliedMigrations } from './lib/migration-manifest.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const releaseScript = join(root, 'scripts', 'release.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-upgrade-${label}-`))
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

function writeRequiredReleaseFiles(releaseRoot) {
  const files = [
    'package.json',
    'scripts/serve.mjs',
    'scripts/lib/startup.mjs',
    'plugins/orchestrator/assets/frontdesk.sdk.patch.yml',
    'plugins/host/package.json',
    'plugins/gateway/package.json',
    'plugins/tasks/package.json',
  ]
  for (const rel of files) {
    const path = join(releaseRoot, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rel.endsWith('package.json') ? JSON.stringify({ name: `@dsh-wfxm/${rel.split('/')[1]}` }) : 'fixture\n')
  }
}

function writeMigration(releaseRoot, moduleDir, version, name, sql) {
  const dir = join(releaseRoot, moduleDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${String(version).padStart(3, '0')}_${name}.sql`), sql)
}

function databaseWithRows(path, rows) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE schema_migrations (
    module TEXT NOT NULL, version INTEGER NOT NULL, name TEXT, checksum TEXT, applied_at TEXT NOT NULL,
    PRIMARY KEY(module, version)
  )`)
  const insert = db.prepare('INSERT INTO schema_migrations(module, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)')
  for (const row of rows) insert.run(row.module, row.version, row.name ?? null, row.checksum ?? null, '2026-12-08T00:00:00Z')
  db.close()
}

function runRelease(args, env = {}) {
  return spawnSync(process.execPath, [releaseScript, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env, LD_LIBRARY_PATH: '' },
    timeout: 120_000,
  })
}

try {
  check('inventory computes checksums and compares pending/missing/modified', () => {
    const release = temp('inventory')
    writeMigration(release, 'plugins/tasks/migrations', 1, 'init', 'CREATE TABLE t(id INTEGER);')
    writeMigration(release, 'plugins/tasks/migrations', 2, 'next', 'ALTER TABLE t ADD COLUMN x TEXT;')
    const inventory = migrationInventory(release)
    equal(inventory.tasks.files.length, 2, 'two task migrations')
    const first = inventory.tasks.files[0]
    const applied = [
      { module: 'tasks', version: 1, checksum: first.checksum },
      { module: 'gateway', version: 99, checksum: null },
    ]
    const result = compareMigrations(inventory, applied)
    equal(result.pending.length, 1, 'one pending')
    equal(result.pending[0].version, 2, 'pending v2')
    equal(result.missingFiles.length, 1, 'gateway 99 missing')
    const modified = compareMigrations(inventory, [{ module: 'tasks', version: 1, checksum: 'deadbeef' }])
    equal(modified.modified.length, 1, 'checksum mismatch detected')
  })

  check('legacy schema_migrations with only module/version remains readable', () => {
    const dir = temp('legacy-schema')
    const dbPath = join(dir, 'ops.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE schema_migrations (module TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(module, version))')
    db.prepare('INSERT INTO schema_migrations(module, version) VALUES (?, ?)').run('tasks', 1)
    db.close()
    const rows = readAppliedMigrations(dbPath)
    equal(rows.length, 1, 'one legacy row')
    equal(rows[0].name, null, 'name defaults to null')
    equal(rows[0].checksum, null, 'checksum defaults to null')
  })

  check('release migrations is read-only and reports pending without migrating', () => {
    const releaseRoot = temp('cli-root')
    const version = 'v-pending'
    const release = join(releaseRoot, 'releases', version)
    mkdirSync(release, { recursive: true })
    writeMigration(release, 'plugins/tasks/migrations', 1, 'init', 'CREATE TABLE t(id INTEGER);')
    const data = temp('cli-data')
    const dbPath = join(data, 'ops.sqlite')
    databaseWithRows(dbPath, [])
    const result = runRelease(['migrations', '--version', version, '--root', releaseRoot, '--db', dbPath])
    equal(result.status, 0, `migrations command: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout.slice(0, result.stdout.indexOf('\n}\n') + 2))
    equal(report.pending.length, 1, 'reports pending')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const count = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n
      equal(count, 0, 'database remains unapplied (read-only)')
    } finally {
      db.close()
    }
  })

  check('rollback blocks when old release lacks an applied migration, then explicit override works', () => {
    const releaseRoot = temp('rollback-root')
    const oldRelease = join(releaseRoot, 'releases', 'v1')
    const newRelease = join(releaseRoot, 'releases', 'v2')
    for (const release of [oldRelease, newRelease]) {
      mkdirSync(release, { recursive: true })
      writeRequiredReleaseFiles(release)
      writeMigration(release, 'plugins/tasks/migrations', 1, 'init', 'CREATE TABLE t(id INTEGER);')
    }
    writeMigration(newRelease, 'plugins/tasks/migrations', 2, 'new-column', 'ALTER TABLE t ADD COLUMN x TEXT;')
    const current = join(releaseRoot, 'current')
    symlinkSync('releases/v2', current, 'dir')
    const data = temp('rollback-data')
    const dbPath = join(data, 'ops.sqlite')
    const newInventory = migrationInventory(newRelease)
    databaseWithRows(dbPath, [
      { module: 'tasks', version: 1, checksum: newInventory.tasks.files[0].checksum },
      { module: 'tasks', version: 2, checksum: newInventory.tasks.files[1].checksum },
    ])
    const missingDb = runRelease([
      'rollback', '--root', releaseRoot, '--db', join(data, 'missing.sqlite'),
    ])
    equal(missingDb.status, 1, 'missing DB path must not silently bypass rollback gate')
    assert(/cannot verify database compatibility/.test(missingDb.stderr), `missing DB reason: ${missingDb.stderr}`)

    const blocked = runRelease(['rollback', '--root', releaseRoot, '--db', dbPath])
    equal(blocked.status, 1, `rollback should block: ${blocked.stdout}`)
    assert(/blocked by database compatibility/.test(blocked.stderr), `clear reason: ${blocked.stderr}`)
    assert(existsSync(current), 'current symlink remains')
    const overridden = runRelease([
      'rollback', '--root', releaseRoot, '--db', dbPath, '--allow-migration-risk',
    ])
    equal(overridden.status, 0, `explicit override: ${overridden.stdout}\n${overridden.stderr}`)
  })

  check('upgrade-preflight requires and verifies backup only when migrations are pending', () => {
    const releaseRoot = temp('preflight-root')
    const version = 'v2'
    const release = join(releaseRoot, 'releases', version)
    writeRequiredReleaseFiles(release)
    writeMigration(release, 'plugins/tasks/migrations', 1, 'init', 'CREATE TABLE t(id INTEGER);')
    writeMigration(release, 'plugins/tasks/migrations', 2, 'next', 'ALTER TABLE t ADD COLUMN x TEXT;')
    const data = temp('preflight-data')
    const dbPath = join(data, 'ops.sqlite')
    const inventory = migrationInventory(release)
    databaseWithRows(dbPath, [{ module: 'tasks', version: 1, checksum: inventory.tasks.files[0].checksum }])
    const script = join(root, 'scripts', 'upgrade-preflight.mjs')
    const runPreflight = (extra) => spawnSync(process.execPath, [
      script, '--version', version, '--root', releaseRoot, '--db', dbPath, '--json', ...extra,
    ], { cwd: root, encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: '' }, timeout: 60_000 })

    const missing = runPreflight([])
    equal(missing.status, 1, 'backup required')
    assert(/pending migrations require --backup/.test(missing.stdout), 'clear backup requirement')

    const backup = join(data, 'pre.tar.gz')
    writeFileSync(backup, 'valid backup')
    const digest = createHash('sha256').update(readFileSync(backup)).digest('hex')
    writeFileSync(`${backup}.sha256`, `${digest}  ${backup}\n`)
    const valid = runPreflight(['--backup', backup])
    equal(valid.status, 0, `valid backup: ${valid.stdout}\n${valid.stderr}`)

    writeFileSync(backup, 'corrupt')
    const corrupt = runPreflight(['--backup', backup])
    equal(corrupt.status, 1, 'corrupt backup rejected')
    assert(/SHA256 mismatch/.test(corrupt.stdout), 'checksum failure visible')
  })

  check('preflight reads DSH_WFXM_DATA_DIR from env file without executing it', () => {
    const releaseRoot = temp('env-root')
    const release = join(releaseRoot, 'releases', 'v1')
    writeRequiredReleaseFiles(release)
    writeMigration(release, 'plugins/tasks/migrations', 1, 'init', 'CREATE TABLE t(id INTEGER);')
    const data = temp('env-data')
    const dbPath = join(data, 'ops.sqlite')
    const inventory = migrationInventory(release)
    databaseWithRows(dbPath, [{ module: 'tasks', version: 1, checksum: inventory.tasks.files[0].checksum }])
    const envFile = join(data, 'serve.env')
    writeFileSync(envFile, `DSH_WFXM_DATA_DIR=${data}\nDSH_WFXM_CHANNEL=$(touch SHOULD_NOT_EXIST)\n`)
    const result = spawnSync(process.execPath, [
      join(root, 'scripts', 'upgrade-preflight.mjs'), '--version', 'v1',
      '--root', releaseRoot, '--env-file', envFile, '--json',
    ], { cwd: root, encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: '' }, timeout: 60_000 })
    equal(result.status, 0, `preflight env-file: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.dbPath, dbPath, 'data dir from env file')
    assert(!existsSync(join(data, 'SHOULD_NOT_EXIST')), 'env file was parsed, not executed')
  })

  check('backup sidecar verification detects corruption before upgrade', () => {
    const dir = temp('backup')
    const archive = join(dir, 'pre-upgrade.tar.gz')
    writeFileSync(archive, 'backup-archive')
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
    writeFileSync(`${archive}.sha256`, `${digest}  ${archive}\n`)
    const verify = (path) => {
      const expected = readFileSync(`${path}.sha256`, 'utf8').trim().split(/\s+/)[0]
      const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
      return expected === actual
    }
    equal(verify(archive), true, 'valid backup accepted')
    writeFileSync(archive, 'corrupted')
    equal(verify(archive), false, 'corrupt backup rejected')
  })

  console.log(`\n${passed} passed · ${failed} failed`)
} finally {
  for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1
