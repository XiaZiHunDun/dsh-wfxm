/**
 * `media_usage` store (docs/15 §三 module ⑧).
 *
 * One append-only row per provider call keeps quota explainable: the daily
 * check sums `units` of successful rows since 00:00 Asia/Shanghai. Failed calls
 * are recorded with `units = 0` so a repeated auth/format error cannot drain
 * the quota, while still leaving an audit trail.
 *
 * The same `ops.sqlite` as ①/⑤ is used; this module is the only writer of
 * `media_usage` (AR33).
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'
import type { MediaKind } from './model.js'

const MIGRATION_MODULE = 'media'
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export interface MediaUsageInput {
  kind: MediaKind
  model: string
  units: number
  bytes?: number | null
  taskId?: string | null
  actorId?: string | null
  status: 'ok' | 'failed'
  errorCode?: string | null
  now?: Date
}

export interface MediaUsageRow extends MediaUsageInput {
  id: string
  createdAt: string
}

export interface MediaStore {
  recordUsage(input: MediaUsageInput): MediaUsageRow
  sumUnitsSince(iso: string): number
  close(): void
}

export function createMediaStore(dbPath: string): MediaStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db: Database = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })

  const insert = db.prepare(`
    INSERT INTO media_usage(
      id, kind, model, units, bytes, task_id, actor_id, status, error_code, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const sum = db.prepare(`
    SELECT COALESCE(SUM(units), 0) AS total
      FROM media_usage
     WHERE status = 'ok' AND created_at >= ?
  `)

  return {
    recordUsage(input) {
      const createdAt = (input.now ?? new Date()).toISOString()
      const row: MediaUsageRow = {
        ...input,
        id: randomUUID(),
        createdAt,
      }
      insert.run(
        row.id,
        row.kind,
        row.model,
        row.units,
        row.bytes ?? null,
        row.taskId ?? null,
        row.actorId ?? null,
        row.status,
        row.errorCode ?? null,
        createdAt,
      )
      return row
    },
    sumUnitsSince(iso) {
      const row = sum.get(iso) as { total: number } | undefined
      return Number(row?.total ?? 0)
    },
    close() {
      db.close()
    },
  }
}

/** Read the migration file's table name without opening a DB (verify helper). */
export function mediaMigrationSql(): string {
  return readFileSync(join(MIGRATIONS_DIR, '001_media_usage.sql'), 'utf8')
}
