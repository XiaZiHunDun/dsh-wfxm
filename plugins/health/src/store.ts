/**
 * 健康记录本地存储（S-L）。
 *
 * 记录正本在服务器：单库 `ops.sqlite` 的 `health_records` 表。
 * 不接手环/体脂秤，也不调用任何医院或健康平台接口。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'

const MIGRATION_MODULE = 'health'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export type HealthKind = 'water' | 'weight' | 'blood_pressure' | 'sleep' | 'exercise'

export interface StoredHealthRecord {
  recordId: string
  kind: HealthKind
  value: number
  /** 仅血压使用：舒张压。 */
  secondValue: number | null
  unit: string
  note: string
  recordedAt: string
  recordedMs: number
  createdAt: string
}

export interface HealthRecordWrite {
  kind: HealthKind
  value: number
  secondValue?: number
  unit: string
  note?: string
  recordedAt: string
}

export interface HealthStore {
  addRecord(input: HealthRecordWrite): StoredHealthRecord
  listRecords(range: { startMs: number; endMs: number }): StoredHealthRecord[]
  close(): void
}

interface Row {
  id: string
  kind: string
  value_num: number
  value_second: number | null
  unit: string
  note: string | null
  recorded_at: string
  recorded_ms: number
  created_at: string
}

function kindOf(value: string): HealthKind {
  if (value === 'weight' || value === 'blood_pressure' || value === 'sleep' || value === 'exercise') {
    return value
  }
  return 'water'
}

function toRecord(row: Row): StoredHealthRecord {
  return {
    recordId: row.id,
    kind: kindOf(row.kind),
    value: row.value_num,
    secondValue: row.value_second,
    unit: row.unit,
    note: row.note ?? '',
    recordedAt: row.recorded_at,
    recordedMs: row.recorded_ms,
    createdAt: row.created_at,
  }
}

/** 默认库路径与宿主一致：`DSH_WFXM_DB` → `<DSH_WFXM_DATA_DIR>/ops.sqlite`。 */
export function defaultHealthDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_WFXM_DB?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const dataDir = env.DSH_WFXM_DATA_DIR?.trim()
  return join(dataDir === undefined || dataDir === '' ? '/var/lib/dsh-wfxm' : dataDir, 'ops.sqlite')
}

function migrate(db: Database): void {
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
}

function newRecordId(): string {
  return `hlt_${randomBytes(10).toString('hex')}`
}

export function createHealthStore(dbPath: string = defaultHealthDbPath()): HealthStore {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  migrate(db)

  const insert = db.prepare(`
    INSERT INTO health_records
      (id, kind, value_num, value_second, unit, note, recorded_at, recorded_ms, created_at)
    VALUES
      (@id, @kind, @value, @secondValue, @unit, @note, @recordedAt, @recordedMs, @createdAt)
  `)
  const selectRange = db.prepare(`
    SELECT * FROM health_records
    WHERE recorded_ms >= ? AND recorded_ms < ?
    ORDER BY recorded_ms ASC, created_at ASC
  `)

  return {
    addRecord(input) {
      const record: StoredHealthRecord = {
        recordId: newRecordId(),
        kind: input.kind,
        value: input.value,
        secondValue: input.secondValue ?? null,
        unit: input.unit,
        note: input.note ?? '',
        recordedAt: input.recordedAt,
        recordedMs: Date.parse(input.recordedAt),
        createdAt: new Date().toISOString(),
      }
      insert.run({
        id: record.recordId,
        kind: record.kind,
        value: record.value,
        secondValue: record.secondValue,
        unit: record.unit,
        note: record.note === '' ? null : record.note,
        recordedAt: record.recordedAt,
        recordedMs: record.recordedMs,
        createdAt: record.createdAt,
      })
      return record
    },

    listRecords(range) {
      const rows = selectRange.all(range.startMs, range.endMs) as Row[]
      return rows.map(toRecord)
    },

    close() {
      db.close()
    },
  }
}
