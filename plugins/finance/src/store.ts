/**
 * 账本本地存储（S-L）。
 *
 * 账目正本在服务器：单库 `ops.sqlite` 的 `finance_entries` 表。
 * 不接银行、不接支付渠道，也不调用任何外部记账 API。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'

const MIGRATION_MODULE = 'finance'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export type FinanceKind = 'expense' | 'income'

export interface StoredFinanceEntry {
  entryId: string
  kind: FinanceKind
  amountCents: number
  currency: string
  category: string
  merchant: string
  note: string
  occurredAt: string
  occurredMs: number
  createdAt: string
}

export interface FinanceEntryWrite {
  kind: FinanceKind
  amountCents: number
  currency: string
  category: string
  merchant?: string
  note?: string
  occurredAt: string
}

/** 月度预算（S-Q）：同一「分类 + 上海自然月」只有一行。 */
export interface StoredBudget {
  id: string
  category: string
  /** `YYYY-MM`（上海）。 */
  period: string
  limitCents: number
  /** 超支提醒成功入队的时间；`null` 表示还没提醒过。 */
  alertedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface BudgetWrite {
  category: string
  period: string
  limitCents: number
}

/** 超支的预算 + 当月已花（只算支出）。 */
export interface ExceededBudget {
  budget: StoredBudget
  spentCents: number
}

export interface FinanceStore {
  addEntry(input: FinanceEntryWrite): StoredFinanceEntry
  listEntries(range: { startMs: number; endMs: number; category?: string }): StoredFinanceEntry[]
  /** 按 (category, period) 唯一：已存在则改限额并清空 `alerted_at`。 */
  upsertBudget(input: BudgetWrite): StoredBudget
  getBudget(id: string): StoredBudget | null
  listBudgets(): StoredBudget[]
  /** 该分类在该月的支出合计（上海自然月区间，只算 `kind='expense'`）。 */
  spentInPeriod(input: { category: string; period: string }): number
  /** 花费严格大于限额、且还没提醒过的预算。 */
  listExceededBudgets(): ExceededBudget[]
  /** 仅当 `alerted_at` 仍为 NULL 时写入；返回是否真的标记成功。 */
  markBudgetAlerted(id: string, at: string): boolean
  close(): void
}

interface Row {
  id: string
  kind: string
  amount_cents: number
  currency: string
  category: string
  merchant: string | null
  note: string | null
  occurred_at: string
  occurred_ms: number
  created_at: string
}

function toEntry(row: Row): StoredFinanceEntry {
  return {
    entryId: row.id,
    kind: row.kind === 'income' ? 'income' : 'expense',
    amountCents: row.amount_cents,
    currency: row.currency,
    category: row.category,
    merchant: row.merchant ?? '',
    note: row.note ?? '',
    occurredAt: row.occurred_at,
    occurredMs: row.occurred_ms,
    createdAt: row.created_at,
  }
}

interface BudgetRow {
  id: string
  category: string
  period: string
  limit_cents: number
  alerted_at: string | null
  created_at: string
  updated_at: string
}

function toBudget(row: BudgetRow): StoredBudget {
  return {
    id: row.id,
    category: row.category,
    period: row.period,
    limitCents: row.limit_cents,
    alertedAt: row.alerted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const BUDGET_PERIOD = /^(\d{4})-(\d{2})$/

/** `YYYY-MM` → 上海自然月区间 [月初 00:00, 次月 1 日 00:00)。 */
function monthBounds(period: string): { startMs: number; endMs: number } {
  const match = BUDGET_PERIOD.exec(period)
  if (match === null) throw new Error(`budget period must be YYYY-MM: ${period}`)
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) throw new Error(`budget period must be YYYY-MM: ${period}`)
  const nextYear = month === 12 ? year + 1 : year
  const nextMonth = month === 12 ? 1 : month + 1
  return {
    startMs: Date.parse(`${match[1]}-${match[2]}-01T00:00:00+08:00`),
    endMs: Date.parse(`${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+08:00`),
  }
}

/** 默认库路径与宿主一致：`DSH_WFXM_DB` → `<DSH_WFXM_DATA_DIR>/ops.sqlite`。 */
export function defaultFinanceDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_WFXM_DB?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const dataDir = env.DSH_WFXM_DATA_DIR?.trim()
  return join(dataDir === undefined || dataDir === '' ? '/var/lib/dsh-wfxm' : dataDir, 'ops.sqlite')
}

function migrate(db: Database): void {
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
}

function newEntryId(): string {
  return `fin_${randomBytes(10).toString('hex')}`
}

function newBudgetId(): string {
  return `bgt_${randomBytes(10).toString('hex')}`
}

export function createFinanceStore(dbPath: string = defaultFinanceDbPath()): FinanceStore {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  migrate(db)

  const insert = db.prepare(`
    INSERT INTO finance_entries
      (id, kind, amount_cents, currency, category, merchant, note, occurred_at, occurred_ms, created_at, updated_at)
    VALUES
      (@id, @kind, @amountCents, @currency, @category, @merchant, @note, @occurredAt, @occurredMs, @createdAt, @createdAt)
  `)

  function query(range: { startMs: number; endMs: number; category?: string }): StoredFinanceEntry[] {
    const rows = range.category === undefined
      ? db.prepare(`
          SELECT * FROM finance_entries
          WHERE occurred_ms >= ? AND occurred_ms < ?
          ORDER BY occurred_ms ASC, created_at ASC
        `).all(range.startMs, range.endMs)
      : db.prepare(`
          SELECT * FROM finance_entries
          WHERE occurred_ms >= ? AND occurred_ms < ? AND category = ?
          ORDER BY occurred_ms ASC, created_at ASC
        `).all(range.startMs, range.endMs, range.category)
    return (rows as Row[]).map(toEntry)
  }

  const selectBudget = db.prepare('SELECT * FROM finance_budgets WHERE id = ?')
  const selectBudgetByKey = db.prepare(
    'SELECT * FROM finance_budgets WHERE category = ? AND period = ?',
  )
  const selectBudgets = db.prepare(
    'SELECT * FROM finance_budgets ORDER BY period DESC, category ASC',
  )
  const insertBudget = db.prepare(`
    INSERT INTO finance_budgets
      (id, category, period, limit_cents, alerted_at, created_at, updated_at)
    VALUES
      (@id, @category, @period, @limitCents, NULL, @createdAt, @createdAt)
  `)
  const updateBudget = db.prepare(`
    UPDATE finance_budgets
    SET limit_cents = @limitCents, updated_at = @updatedAt, alerted_at = NULL
    WHERE id = @id
  `)
  const markAlerted = db.prepare(
    'UPDATE finance_budgets SET alerted_at = ? WHERE id = ? AND alerted_at IS NULL',
  )
  const sumSpent = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total FROM finance_entries
    WHERE kind = 'expense' AND category = ? AND occurred_ms >= ? AND occurred_ms < ?
  `)

  function budgetOf(id: string): StoredBudget | null {
    const row = selectBudget.get(id) as BudgetRow | undefined
    return row === undefined ? null : toBudget(row)
  }

  function spentOf(input: { category: string; period: string }): number {
    const { startMs, endMs } = monthBounds(input.period)
    const row = sumSpent.get(input.category, startMs, endMs) as { total: number }
    return row.total
  }

  function exceededBudgets(): ExceededBudget[] {
    const exceeded: ExceededBudget[] = []
    for (const budget of (selectBudgets.all() as BudgetRow[]).map(toBudget)) {
      if (budget.alertedAt !== null) continue
      const spentCents = spentOf({ category: budget.category, period: budget.period })
      if (spentCents > budget.limitCents) exceeded.push({ budget, spentCents })
    }
    return exceeded
  }

  return {
    addEntry(input) {
      const entry: StoredFinanceEntry = {
        entryId: newEntryId(),
        kind: input.kind,
        amountCents: input.amountCents,
        currency: input.currency,
        category: input.category,
        merchant: input.merchant ?? '',
        note: input.note ?? '',
        occurredAt: input.occurredAt,
        occurredMs: Date.parse(input.occurredAt),
        createdAt: new Date().toISOString(),
      }
      insert.run({
        id: entry.entryId,
        kind: entry.kind,
        amountCents: entry.amountCents,
        currency: entry.currency,
        category: entry.category,
        merchant: entry.merchant === '' ? null : entry.merchant,
        note: entry.note === '' ? null : entry.note,
        occurredAt: entry.occurredAt,
        occurredMs: entry.occurredMs,
        createdAt: entry.createdAt,
      })
      return entry
    },

    listEntries(range) {
      return query(range)
    },

    upsertBudget(input) {
      const at = new Date().toISOString()
      const existing = selectBudgetByKey.get(input.category, input.period) as BudgetRow | undefined
      if (existing === undefined) {
        const id = newBudgetId()
        insertBudget.run({
          id,
          category: input.category,
          period: input.period,
          limitCents: input.limitCents,
          createdAt: at,
        })
        const created = budgetOf(id)
        if (created === null) throw new Error(`budget ${id} vanished after insert`)
        return created
      }
      // 阈值变了要重新评估：老提醒不算数，清空 `alerted_at`。
      updateBudget.run({ id: existing.id, limitCents: input.limitCents, updatedAt: at })
      const updated = budgetOf(existing.id)
      if (updated === null) throw new Error(`budget ${existing.id} vanished after update`)
      return updated
    },

    getBudget(id) {
      return budgetOf(id)
    },

    listBudgets() {
      return (selectBudgets.all() as BudgetRow[]).map(toBudget)
    },

    spentInPeriod(input) {
      return spentOf(input)
    },

    listExceededBudgets() {
      return exceededBudgets()
    },

    markBudgetAlerted(id, at) {
      return markAlerted.run(at, id).changes > 0
    },

    close() {
      db.close()
    },
  }
}
