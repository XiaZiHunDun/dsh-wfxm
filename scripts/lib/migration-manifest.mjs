/**
 * Read-only migration inventory and rollback compatibility checks.
 *
 * The authoritative module mapping mirrors verify-migrations.mjs and the
 * store entry points. SQL files themselves remain SSOT; this module only walks
 * the same directories and never opens the database in write mode.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const MIGRATION_DIRS = [
  ['tasks', 'plugins/tasks/migrations'],
  ['gateway', 'plugins/gateway/migrations'],
  ['memory', 'plugins/knowledge/migrations'],
  ['calendar', 'plugins/calendar/migrations'],
  ['changes', 'plugins/changes/migrations'],
  ['reminder', 'plugins/reminder/migrations'],
  ['telemetry', 'plugins/telemetry/migrations'],
  ['inspection', 'plugins/svcops/migrations'],
  ['eval', 'plugins/eval/migrations'],
  ['snapshot', 'plugins/snapshot/migrations'],
  ['approval', 'plugins/governance/migrations/approval'],
  ['grant', 'plugins/governance/migrations/grant'],
  ['policy', 'plugins/governance/migrations/policy'],
  ['audit', 'plugins/governance/migrations/audit'],
  ['media', 'plugins/media/migrations'],
]

export function migrationInventory(root) {
  const modules = {}
  for (const [module, relativeDir] of MIGRATION_DIRS) {
    const dir = join(root, relativeDir)
    if (!existsSync(dir)) continue
    const files = readdirSync(dir)
      .filter((name) => /^\d{3}_.+\.sql$/.test(name))
      .sort()
      .map((name) => {
        const sql = readFileSync(join(dir, name))
        const match = /^(\d{3})_/.exec(name)
        return {
          version: Number(match[1]),
          name,
          checksum: createHash('sha256').update(sql).digest('hex'),
        }
      })
    modules[module] = { dir: relativeDir, files }
  }
  return modules
}

/**
 * Read applied rows without assuming every historical schema_migrations table
 * already has name/checksum. Returns null when the DB file does not exist.
 * The caller owns no connection: this function opens read-only and closes it.
 */
export function readAppliedMigrations(dbPath) {
  if (!existsSync(dbPath)) return null
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()
    if (!table) return []
    const columns = new Set(db.prepare('PRAGMA table_info(schema_migrations)').all().map((row) => row.name))
    const select = ['module', 'version', columns.has('name') ? 'name' : 'NULL AS name',
      columns.has('checksum') ? 'checksum' : 'NULL AS checksum'].join(', ')
    return db.prepare(`SELECT ${select} FROM schema_migrations`).all()
      .map((row) => ({ ...row, version: Number(row.version) }))
  } finally {
    db.close()
  }
}

/**
 * Compare an on-disk inventory with schema_migrations rows.
 * `applied` is an array of {module, version, checksum?}.
 */
export function compareMigrations(inventory, applied) {
  const rows = new Map()
  for (const row of applied) rows.set(`${row.module}:${row.version}`, row)
  const pending = []
  const modified = []
  const missingFiles = []
  for (const [module, definition] of Object.entries(inventory)) {
    for (const file of definition.files) {
      const row = rows.get(`${module}:${file.version}`)
      if (!row) {
        pending.push({ module, version: file.version, name: file.name })
        continue
      }
      if (row.checksum && row.checksum !== file.checksum) {
        modified.push({ module, version: file.version, name: file.name })
      }
    }
  }
  for (const row of applied) {
    const files = inventory[row.module]?.files ?? []
    if (!files.some((file) => file.version === row.version)) {
      missingFiles.push({ module: row.module, version: row.version, name: row.name ?? null })
    }
  }
  return { pending, modified, missingFiles }
}

/**
 * A target release can safely open a DB from the current release when it has
 * no pending/modified/missing migrations. For rollback, `missingFiles` in the
 * target means the database contains versions the old code does not know.
 */
export function rollbackBlockers(targetInventory, applied) {
  const comparison = compareMigrations(targetInventory, applied)
  return {
    ...comparison,
    incompatible: comparison.missingFiles.length > 0 || comparison.modified.length > 0,
  }
}
