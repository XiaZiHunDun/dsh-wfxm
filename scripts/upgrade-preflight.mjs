#!/usr/bin/env node
/**
 * Pre-upgrade gate (docs/30 P1). Read-only unless `--backup` is explicitly set.
 *
 *   node scripts/upgrade-preflight.mjs --version <v> --root /opt/dsh-wfxm
 *          [--db /var/lib/dsh-wfxm/ops.sqlite] [--data-dir ...]
 *          [--backup /path/to/pre-upgrade.tar.gz] [--json]
 *
 * When the target has pending migrations, a verified backup archive is
 * required. This command never stops the service, switches `current`, restores
 * data, or runs migrations. The human/owner performs those explicit steps.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compareMigrations, migrationInventory, readAppliedMigrations } from './lib/migration-manifest.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { defaultDataDir } from './lib/paths.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const options = { root: '/opt/dsh-wfxm', json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (argv[index] === undefined) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    if (arg === '--version') options.version = next()
    else if (arg === '--root') options.root = resolve(next())
    else if (arg === '--db') options.db = resolve(next())
    else if (arg === '--data-dir') options.dataDir = resolve(next())
    else if (arg === '--env-file') options.envFile = resolve(next())
    else if (arg === '--backup') options.backup = resolve(next())
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function verifyBackup(path) {
  if (!existsSync(path)) return { ok: false, detail: `backup not found: ${path}` }
  const sidecar = `${path}.sha256`
  if (!existsSync(sidecar)) return { ok: false, detail: `backup checksum sidecar missing: ${sidecar}` }
  const expected = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]?.toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected ?? '')) return { ok: false, detail: 'backup checksum sidecar is invalid' }
  const actual = sha256(path)
  if (actual !== expected) return { ok: false, detail: 'backup SHA256 mismatch; do not upgrade' }
  return { ok: true, detail: `backup checksum ok (${actual.slice(0, 16)}…)` }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help || !options.version) {
    console.log('usage: upgrade-preflight.mjs --version <v> [--root /opt/dsh-wfxm] [--db <ops.sqlite>] [--backup <tar.gz>] [--json]')
    return options.help ? 0 : 2
  }
  const releaseDir = join(options.root, 'releases', options.version)
  const checks = []
  const add = (id, ok, detail) => checks.push({ id, status: ok ? 'PASS' : 'FAIL', detail })
  add('release', existsSync(join(releaseDir, 'scripts', 'serve.mjs')), releaseDir)

  const runtimeEnv = {
    ...loadEnvFile(options.envFile ?? '/etc/dsh-wfxm/env'),
    ...process.env,
  }
  const dataDir = options.dataDir ?? defaultDataDir({ repoRoot, env: runtimeEnv })
  const dbPath = options.db ?? runtimeEnv.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite')
  const applied = readAppliedMigrations(dbPath)
  if (applied === null) {
    add('database', true, `${dbPath} does not exist; first install will initialize it`)
  } else {
    add('database', true, `read-only migration metadata: ${dbPath}`)
  }

  let migrationResult = { pending: [], modified: [], missingFiles: [] }
  if (applied !== null) {
    migrationResult = compareMigrations(migrationInventory(releaseDir), applied)
    add('migration-files', migrationResult.modified.length === 0 && migrationResult.missingFiles.length === 0,
      `pending=${migrationResult.pending.length}, modified=${migrationResult.modified.length}, missing=${migrationResult.missingFiles.length}`)
  }
  const needsBackup = migrationResult.pending.length > 0
  if (needsBackup) {
    if (!options.backup) add('pre-upgrade-backup', false, 'pending migrations require --backup <verified tar.gz>')
    else add('pre-upgrade-backup', verifyBackup(options.backup).ok, verifyBackup(options.backup).detail)
  } else {
    checks.push({ id: 'pre-upgrade-backup', status: options.backup ? 'PASS' : 'SKIP', detail: 'no pending migrations; explicit backup still recommended' })
    if (options.backup) {
      const backup = verifyBackup(options.backup)
      if (!backup.ok) add('backup-checksum', false, backup.detail)
    }
  }

  const ok = !checks.some((check) => check.status === 'FAIL')
  const result = {
    ok,
    version: options.version,
    dbPath,
    needsBackup,
    ...migrationResult,
    checks,
  }
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    for (const check of checks) console.log(`${check.status.padEnd(4)} ${check.id}: ${check.detail}`)
    for (const item of migrationResult.pending) console.log(`PENDING ${item.module} v${item.version} ${item.name}`)
    console.log(ok ? 'upgrade preflight OK' : 'upgrade preflight FAILED')
  }
  return ok ? 0 : 1
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`upgrade-preflight: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
