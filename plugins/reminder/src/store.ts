/**
 * `reminders` store（J5）。
 *
 * 单库 `ops.sqlite`，本模块是提醒的唯一写者（AR33）。一条提醒只落在**创建它的
 * 线程**（11 §SchedPort：定时不得投递到非原会话），host 的 pump 负责到点入队。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'
import { isReminderRepeat, nextDueAt, type ReminderRepeat } from './time.js'

const MIGRATION_MODULE = 'reminder'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export type ReminderStatus = 'pending' | 'done' | 'cancelled'

/** S-R：条件类型。当前只有「那时日历正忙」一种，判断在宿主点火时做一次。 */
export type ReminderConditionKind = 'calendar-busy'

export interface Reminder {
  id: string
  threadId: string
  text: string
  /** UTC ISO 字符串。 */
  dueAt: string
  repeat: ReminderRepeat
  status: ReminderStatus
  sourceMsgId: string | null
  createdAt: string
  firedAt: string | null
  /** S-R：条件类型；没有条件为 `null`。 */
  conditionKind: ReminderConditionKind | null
  /** S-R：条件成真时的顺延时刻；没有条件为 `null`。 */
  fallbackAt: string | null
  /** S-R：是否已经顺延过一次（「只顺延一次」）。 */
  fallbackUsed: boolean
}

export interface CreateReminderInput {
  threadId: string
  text: string
  /** `Date` 或可解析的 ISO 字符串；不能是过去时间（由调用方保证业务上限）。 */
  dueAt: string | Date
  repeat?: ReminderRepeat
  sourceMsgId?: string | null
  now?: Date
  /** S-R：条件提醒；`fallbackAt` 必须带时区偏移且晚于 `dueAt`。 */
  condition?: { kind: ReminderConditionKind; fallbackAt: string }
}

export interface MarkReminderFiredInput {
  /** 周期提醒的下一次时间；一次性传 `null`/省略即结束。 */
  nextDueAt?: string | null
  now?: Date
}

export interface ReminderStore {
  create(input: CreateReminderInput): Reminder
  get(id: string): Reminder | null
  /** 某线程按时间升序的待触发提醒（列表/取序号用）。 */
  listPending(threadId: string, limit?: number): Reminder[]
  /** 全部到期未触发的提醒（pump 用）。 */
  listDue(now: Date, limit?: number): Reminder[]
  /** 记录一次触发：一次性转 `done`，周期转下一次 `pending`。 */
  markFired(id: string, input?: MarkReminderFiredInput): Reminder | null
  /**
   * S-R：把一条未触发的条件提醒顺延到 `fallbackAt` 并置 `fallback_used = 1`。
   * 只对 `pending` 且从未顺延过的行生效；不满足或 `fallbackAt` 已过返回 `null`。
   */
  defer(id: string, fallbackAt: string, now?: Date): Reminder | null
  /** 只能取消 `pending`；不存在或已结束返回 `null`。 */
  cancel(id: string): Reminder | null
  close(): void
}

/** 参数/状态错误统一抛出，调用方据此给出可见反馈而不是静默失败。 */
export class ReminderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReminderError'
  }
}

interface ReminderRow {
  id: string
  thread_id: string
  text: string
  due_at: string
  repeat: ReminderRepeat
  status: ReminderStatus
  source_msg_id: string | null
  created_at: string
  fired_at: string | null
  condition_kind: ReminderConditionKind | null
  fallback_at: string | null
  fallback_used: number
}

function toReminder(row: ReminderRow): Reminder {
  return {
    id: row.id,
    threadId: row.thread_id,
    text: row.text,
    dueAt: row.due_at,
    repeat: row.repeat,
    status: row.status,
    sourceMsgId: row.source_msg_id,
    createdAt: row.created_at,
    firedAt: row.fired_at,
    conditionKind: row.condition_kind,
    fallbackAt: row.fallback_at,
    fallbackUsed: row.fallback_used === 1,
  }
}

function migrate(db: Database): void {
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new ReminderError(`${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new ReminderError(`${field} must not be empty`)
  if (trimmed.length > max) throw new ReminderError(`${field} exceeds ${max} characters`)
  return trimmed
}

/** 带时区偏移的 ISO 时间（`Z` 或 `+08:00`）；不带偏移会被按进程时区解释，一律拒绝。 */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

function offsetIso(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_WITH_OFFSET.test(value)) {
    throw new ReminderError(`${field} must be an ISO timestamp with an offset`)
  }
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new ReminderError(`${field} is not a valid date`)
  return new Date(ms).toISOString()
}

export function createReminderStore(dbPath: string): ReminderStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  migrate(db)

  const insert = db.prepare(`
    INSERT INTO reminders(
      id, thread_id, text, due_at, repeat, status, source_msg_id, created_at, fired_at,
      condition_kind, fallback_at, fallback_used
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?, 0)
  `)
  const select = db.prepare('SELECT * FROM reminders WHERE id = ?')
  const listPending = db.prepare(`
    SELECT * FROM reminders
     WHERE thread_id = ? AND status = 'pending'
     ORDER BY due_at ASC, created_at ASC
     LIMIT ?
  `)
  const listDue = db.prepare(`
    SELECT * FROM reminders
     WHERE status = 'pending' AND due_at <= ?
     ORDER BY due_at ASC, created_at ASC
     LIMIT ?
  `)
  const finish = db.prepare(`
    UPDATE reminders
       SET status = 'done', fired_at = ?
     WHERE id = ? AND status = 'pending'
  `)
  const advance = db.prepare(`
    UPDATE reminders
       SET due_at = ?, fired_at = ?
     WHERE id = ? AND status = 'pending'
  `)
  const cancelStmt = db.prepare(`
    UPDATE reminders SET status = 'cancelled'
     WHERE id = ? AND status = 'pending'
  `)
  const deferStmt = db.prepare(`
    UPDATE reminders
       SET due_at = ?, fallback_used = 1
     WHERE id = ? AND status = 'pending' AND fallback_used = 0
  `)

  return {
    create(input) {
      const threadId = requiredText(input.threadId, 'threadId', 200)
      const text = requiredText(input.text, 'text', 200)
      const repeat = input.repeat ?? 'none'
      if (!isReminderRepeat(repeat)) {
        throw new ReminderError(`repeat must be none|daily|weekly|weekday|monthly, got ${String(repeat)}`)
      }
      const due = input.dueAt instanceof Date ? input.dueAt : new Date(input.dueAt)
      if (Number.isNaN(due.getTime())) throw new ReminderError('dueAt is not a valid date')

      // S-R：条件与顺延时刻一起落库；顺延时刻必须严格晚于到点时刻。
      let conditionKind: ReminderConditionKind | null = null
      let fallbackAt: string | null = null
      if (input.condition !== undefined) {
        if (input.condition.kind !== 'calendar-busy') {
          throw new ReminderError(`condition.kind must be calendar-busy, got ${String(input.condition.kind)}`)
        }
        const fallback = offsetIso(input.condition.fallbackAt, 'condition.fallbackAt')
        if (Date.parse(fallback) <= due.getTime()) {
          throw new ReminderError('condition.fallbackAt must be later than dueAt')
        }
        conditionKind = 'calendar-busy'
        fallbackAt = fallback
      }

      const now = input.now ?? new Date()
      const row: ReminderRow = {
        id: randomUUID(),
        thread_id: threadId,
        text,
        due_at: due.toISOString(),
        repeat,
        status: 'pending',
        source_msg_id: input.sourceMsgId ?? null,
        created_at: now.toISOString(),
        fired_at: null,
        condition_kind: conditionKind,
        fallback_at: fallbackAt,
        fallback_used: 0,
      }
      insert.run(
        row.id,
        row.thread_id,
        row.text,
        row.due_at,
        row.repeat,
        row.source_msg_id,
        row.created_at,
        row.condition_kind,
        row.fallback_at,
      )
      return toReminder(row)
    },

    get(id) {
      const row = select.get(id) as ReminderRow | undefined
      return row === undefined ? null : toReminder(row)
    },

    listPending(threadId, limit = 10) {
      const rows = listPending.all(threadId, Math.max(1, limit)) as ReminderRow[]
      return rows.map(toReminder)
    },

    listDue(now, limit = 50) {
      const rows = listDue.all(now.toISOString(), Math.max(1, limit)) as ReminderRow[]
      return rows.map(toReminder)
    },

    markFired(id, input = {}) {
      const now = input.now ?? new Date()
      const next = input.nextDueAt ?? null
      const changed = next === null
        ? finish.run(now.toISOString(), id).changes
        : advance.run(next, now.toISOString(), id).changes
      if (changed === 0) return null
      const row = select.get(id) as ReminderRow | undefined
      return row === undefined ? null : toReminder(row)
    },

    cancel(id) {
      const changed = cancelStmt.run(id).changes
      if (changed === 0) return null
      const row = select.get(id) as ReminderRow | undefined
      return row === undefined ? null : toReminder(row)
    },

    defer(id, fallbackAt, now = new Date()) {
      const target = offsetIso(fallbackAt, 'fallbackAt')
      // 已经过去的顺延时刻没有意义（下一次 pump 会立刻发出来），当成无条件可用。
      if (Date.parse(target) <= now.getTime()) return null
      const changed = deferStmt.run(target, id).changes
      if (changed === 0) return null
      const row = select.get(id) as ReminderRow | undefined
      return row === undefined ? null : toReminder(row)
    },

    close() {
      db.close()
    },
  }
}

export { nextDueAt }
