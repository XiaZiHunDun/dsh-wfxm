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

/**
 * S-R/S-AJ：条件类型。判断都在宿主点火时做一次。
 *
 * - `calendar-busy`：那时日历正忙，顺延到 `fallbackAt`（只顺延一次）；
 * - `weather`：该城市目标日期有雨/雪时才提醒（天气查询在宿主注入的端口里）。
 */
export type ReminderConditionKind = 'calendar-busy' | 'weather'

/** S-AJ：天气条件的降水类型；`any` = 雨或雪都算命中。 */
export type ReminderPrecipitation = 'rain' | 'snow' | 'any'

/**
 * S-R/S-AJ：创建时约定的条件。
 *
 * 天气条件只允许一次性提醒（`repeat` 必须是 `none`）：目标日期写死，
 * 周期重复会对着同一个日期反复判定。
 */
export type ReminderCondition =
  | { kind: 'calendar-busy'; fallbackAt: string }
  | {
      kind: 'weather'
      /** 城市名，1..30 字；交给注入的预报端口解析。 */
      location: string
      precipitation: ReminderPrecipitation
      /** 目标日期 `YYYY-MM-DD`（上海日期）。 */
      date: string
    }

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
  /** S-AJ：天气条件的城市；非天气条件为 `null`。 */
  conditionLocation: string | null
  /** S-AJ：天气条件的降水类型；非天气条件为 `null`。 */
  conditionPrecip: ReminderPrecipitation | null
  /** S-AJ：天气条件的目标日期 `YYYY-MM-DD`；非天气条件为 `null`。 */
  conditionDate: string | null
}

export interface CreateReminderInput {
  threadId: string
  text: string
  /** `Date` 或可解析的 ISO 字符串；不能是过去时间（由调用方保证业务上限）。 */
  dueAt: string | Date
  repeat?: ReminderRepeat
  sourceMsgId?: string | null
  now?: Date
  /** S-R/S-AJ：条件提醒；日历顺延时刻必须带时区偏移且晚于 `dueAt`。 */
  condition?: ReminderCondition
}

export interface MarkReminderFiredInput {
  /** 周期提醒的下一次时间；一次性传 `null`/省略即结束。 */
  nextDueAt?: string | null
  now?: Date
}

/** J11: structured expiry items (bills / subscriptions / documents / renewals). */
export type ExpiryKind = 'bill' | 'subscription' | 'document' | 'renewal' | 'other'
export type ExpiryRepeat = 'none' | 'monthly' | 'quarterly' | 'yearly'
export type ExpiryStatus = 'active' | 'done'

export interface ExpiryItem {
  id: string
  name: string
  kind: ExpiryKind
  /** Shanghai local date `YYYY-MM-DD`. */
  dueDate: string
  repeat: ExpiryRepeat
  /** How many days before `dueDate` the patrol starts reminding. */
  leadDays: number
  threadId: string | null
  note: string | null
  status: ExpiryStatus
  lastDoneAt: string | null
  /** `due_date` value for which the patrol already enqueued a reminder. */
  alertedFor: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateExpiryInput {
  name: string
  kind?: ExpiryKind
  dueDate: string
  repeat?: ExpiryRepeat
  leadDays?: number
  threadId?: string | null
  note?: string | null
  now?: Date
}

export interface ExpiryStore {
  upsert(input: CreateExpiryInput): { item: ExpiryItem; updated: boolean }
  list(limit?: number): ExpiryItem[]
  findByName(name: string): ExpiryItem | null
  listDue(now: Date, limit?: number): ExpiryItem[]
  markAlerted(id: string, dueDate: string, now?: Date): ExpiryItem | null
  /** Confirm renewal: recurring advances to the next future cycle; one-off marks done. */
  complete(nameOrId: string, now?: Date): ExpiryItem | null
  remove(nameOrId: string): boolean
}

/** J8: web subscription + content hash snapshot for change-only notifications. */
export interface WatchSubscription {
  id: string
  name: string
  url: string
  intervalMinutes: number
  threadId: string | null
  lastCheckedAt: string | null
  lastChangedAt: string | null
  lastHash: string | null
  lastContent: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export interface WatchUpsertInput {
  name: string
  url: string
  intervalMinutes?: number
  threadId?: string | null
  now?: Date
}

export interface WatchCheckInput {
  id: string
  hash: string
  content: string
  checkedAt: Date
  changed: boolean
}

export interface WatchStore {
  upsert(input: WatchUpsertInput): { item: WatchSubscription; updated: boolean }
  list(limit?: number): WatchSubscription[]
  findByName(name: string): WatchSubscription | null
  get(id: string): WatchSubscription | null
  listDue(now: Date, limit?: number): WatchSubscription[]
  recordCheck(input: WatchCheckInput): WatchSubscription | null
  recordError(id: string, error: string, checkedAt: Date): WatchSubscription | null
  remove(nameOrId: string): boolean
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
  /**
   * S-AJ：天气条件明确不成立（或判定不了按跳过处理）时结束这条提醒：
   * `status='done'`、`fired_at=now`、`fallback_used=1`，**不产生任何投递**。
   */
  skip(id: string, now?: Date): Reminder | null
  /** J11 expiry items live in the same ops.sqlite module/migration chain. */
  expiry: ExpiryStore
  /** J8 web subscriptions live in the same ops.sqlite module/migration chain. */
  watch: WatchStore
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
  condition_location: string | null
  condition_precip: ReminderPrecipitation | null
  condition_date: string | null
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
    conditionLocation: row.condition_location,
    conditionPrecip: row.condition_precip,
    conditionDate: row.condition_date,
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

/** S-AJ：目标日期 `YYYY-MM-DD`，必须是真实存在的日期（`2026-02-31` 拒绝）。 */
function localDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ReminderError(`${field} must be a YYYY-MM-DD date`)
  }
  const ms = Date.parse(`${value}T00:00:00Z`)
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new ReminderError(`${field} is not a valid date`)
  }
  return value
}

interface ExpiryRow {
  id: string
  name: string
  kind: ExpiryKind
  due_date: string
  repeat: ExpiryRepeat
  lead_days: number
  thread_id: string | null
  note: string | null
  status: ExpiryStatus
  last_done_at: string | null
  alerted_for: string | null
  created_at: string
  updated_at: string
}

interface WatchRow {
  id: string
  name: string
  url: string
  interval_minutes: number
  thread_id: string | null
  last_checked_at: string | null
  last_changed_at: string | null
  last_hash: string | null
  last_content: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

function toWatch(row: WatchRow): WatchSubscription {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    intervalMinutes: row.interval_minutes,
    threadId: row.thread_id,
    lastCheckedAt: row.last_checked_at,
    lastChangedAt: row.last_changed_at,
    lastHash: row.last_hash,
    lastContent: row.last_content,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toExpiry(row: ExpiryRow): ExpiryItem {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    dueDate: row.due_date,
    repeat: row.repeat,
    leadDays: row.lead_days,
    threadId: row.thread_id,
    note: row.note,
    status: row.status,
    lastDoneAt: row.last_done_at,
    alertedFor: row.alerted_for,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const EXPIRY_KINDS: readonly ExpiryKind[] = ['bill', 'subscription', 'document', 'renewal', 'other']
const EXPIRY_REPEATS: readonly ExpiryRepeat[] = ['none', 'monthly', 'quarterly', 'yearly']
const EXPIRY_MAX_LEAD_DAYS = 30

/** Shanghai wall date `YYYY-MM-DD` for a point in time. */
export function shanghaiDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

function addDaysDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`)
  at.setUTCDate(at.getUTCDate() + days)
  return at.toISOString().slice(0, 10)
}

function addMonthsDate(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const targetMonthIndex = month - 1 + months
  const targetYear = year + Math.floor(targetMonthIndex / 12)
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
  const clamped = Math.min(day, lastDay)
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth + 1).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`
}

function repeatMonths(repeat: ExpiryRepeat): number {
  if (repeat === 'monthly') return 1
  if (repeat === 'quarterly') return 3
  if (repeat === 'yearly') return 12
  return 0
}

/** Next due date after completing a cycle: always strictly after today for recurring items. */
export function nextExpiryDate(dueDate: string, repeat: ExpiryRepeat, now: Date): string | null {
  const step = repeatMonths(repeat)
  if (step === 0) return null
  const today = shanghaiDate(now)
  let next = dueDate
  do {
    next = addMonthsDate(next, step)
  } while (next <= today)
  return next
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
      condition_kind, fallback_at, fallback_used,
      condition_location, condition_precip, condition_date
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?, 0, ?, ?, ?)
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
  const skipStmt = db.prepare(`
    UPDATE reminders
       SET status = 'done', fired_at = ?, fallback_used = 1
     WHERE id = ? AND status = 'pending'
  `)

  const insertExpiry = db.prepare(`
    INSERT INTO expiry_items(
      id, name, kind, due_date, repeat, lead_days, thread_id, note, status,
      last_done_at, alerted_for, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?)
  `)
  const updateExpiry = db.prepare(`
    UPDATE expiry_items
       SET name = ?, kind = ?, due_date = ?, repeat = ?, lead_days = ?, thread_id = ?,
           note = ?, status = 'active', alerted_for = NULL, updated_at = ?
     WHERE id = ?
  `)
  const selectExpiryById = db.prepare('SELECT * FROM expiry_items WHERE id = ?')
  const selectExpiryByName = db.prepare(`
    SELECT * FROM expiry_items WHERE lower(name) = lower(?) AND status = 'active' LIMIT 1
  `)
  const listExpiryStmt = db.prepare(`
    SELECT * FROM expiry_items WHERE status = 'active'
     ORDER BY due_date ASC, created_at ASC LIMIT ?
  `)
  const markExpiryAlertedStmt = db.prepare(`
    UPDATE expiry_items SET alerted_for = ?, updated_at = ?
     WHERE id = ? AND status = 'active' AND due_date = ?
  `)
  const completeExpiryRecurring = db.prepare(`
    UPDATE expiry_items
       SET due_date = ?, alerted_for = NULL, last_done_at = ?, updated_at = ?
     WHERE id = ? AND status = 'active'
  `)
  const completeExpiryOnce = db.prepare(`
    UPDATE expiry_items
       SET status = 'done', alerted_for = NULL, last_done_at = ?, updated_at = ?
     WHERE id = ? AND status = 'active'
  `)
  const deleteExpiryById = db.prepare('DELETE FROM expiry_items WHERE id = ?')
  const deleteExpiryByName = db.prepare('DELETE FROM expiry_items WHERE lower(name) = lower(?)')

  const insertWatch = db.prepare(`
    INSERT INTO watch_subscriptions(
      id, name, url, interval_minutes, thread_id, last_checked_at, last_changed_at,
      last_hash, last_content, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
  `)
  const selectWatchById = db.prepare('SELECT * FROM watch_subscriptions WHERE id = ?')
  const selectWatchByName = db.prepare('SELECT * FROM watch_subscriptions WHERE lower(name) = lower(?) LIMIT 1')
  const listWatchStmt = db.prepare(`
    SELECT * FROM watch_subscriptions ORDER BY created_at ASC, id ASC LIMIT ?
  `)
  const updateWatchMeta = db.prepare(`
    UPDATE watch_subscriptions
       SET name = ?, url = ?, interval_minutes = ?, thread_id = ?, updated_at = ?
     WHERE id = ?
  `)
  const resetWatchSnapshot = db.prepare(`
    UPDATE watch_subscriptions
       SET last_checked_at = NULL, last_changed_at = NULL, last_hash = NULL,
           last_content = NULL, last_error = NULL, updated_at = ?
     WHERE id = ?
  `)
  const recordWatchCheck = db.prepare(`
    UPDATE watch_subscriptions
       SET last_checked_at = ?, last_hash = ?, last_content = ?, last_error = NULL,
           last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
           updated_at = ?
     WHERE id = ?
  `)
  const recordWatchError = db.prepare(`
    UPDATE watch_subscriptions
       SET last_checked_at = ?, last_error = ?, updated_at = ?
     WHERE id = ?
  `)
  const deleteWatchById = db.prepare('DELETE FROM watch_subscriptions WHERE id = ?')
  const deleteWatchByName = db.prepare('DELETE FROM watch_subscriptions WHERE lower(name) = lower(?)')

  const watch: WatchStore = {
    upsert(input) {
      const name = requiredText(input.name, 'name', 60)
      const url = requiredText(input.url, 'url', 500)
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new ReminderError('url must be a valid http(s) URL')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ReminderError('url must use http or https')
      }
      const rawInterval = input.intervalMinutes ?? 60
      if (!Number.isInteger(rawInterval) || rawInterval < 5 || rawInterval > 1440) {
        throw new ReminderError('intervalMinutes must be an integer 5..1440')
      }
      const now = input.now ?? new Date()
      const nowIso = now.toISOString()
      const existing = selectWatchByName.get(name) as WatchRow | undefined
      if (existing !== undefined) {
        updateWatchMeta.run(name, url, rawInterval, input.threadId ?? existing.thread_id, nowIso, existing.id)
        if (existing.url !== url) resetWatchSnapshot.run(nowIso, existing.id)
        return { item: toWatch(selectWatchById.get(existing.id) as WatchRow), updated: true }
      }
      const id = randomUUID()
      insertWatch.run(id, name, url, rawInterval, input.threadId ?? null, nowIso, nowIso)
      return { item: toWatch(selectWatchById.get(id) as WatchRow), updated: false }
    },

    list(limit = 50) {
      return (listWatchStmt.all(Math.max(1, limit)) as WatchRow[]).map(toWatch)
    },

    findByName(name) {
      const row = selectWatchByName.get(name.trim()) as WatchRow | undefined
      return row === undefined ? null : toWatch(row)
    },

    get(id) {
      const row = selectWatchById.get(id) as WatchRow | undefined
      return row === undefined ? null : toWatch(row)
    },

    listDue(now, limit = 10) {
      const rows = listWatchStmt.all(500) as WatchRow[]
      const nowMs = now.getTime()
      const due: WatchSubscription[] = []
      for (const row of rows) {
        const item = toWatch(row)
        if (item.lastCheckedAt !== null) {
          const last = Date.parse(item.lastCheckedAt)
          if (!Number.isNaN(last) && last + item.intervalMinutes * 60_000 > nowMs) continue
        }
        due.push(item)
        if (due.length >= limit) break
      }
      return due
    },

    recordCheck(input) {
      const changed = recordWatchCheck.run(
        input.checkedAt.toISOString(), input.hash, input.content,
        input.changed ? 1 : 0, input.checkedAt.toISOString(), input.checkedAt.toISOString(), input.id,
      ).changes
      if (changed === 0) return null
      return toWatch(selectWatchById.get(input.id) as WatchRow)
    },

    recordError(id, error, checkedAt) {
      const changed = recordWatchError.run(
        checkedAt.toISOString(), error.slice(0, 500), checkedAt.toISOString(), id,
      ).changes
      if (changed === 0) return null
      return toWatch(selectWatchById.get(id) as WatchRow)
    },

    remove(nameOrId) {
      const trimmed = nameOrId.trim()
      if (trimmed === '') return false
      if (deleteWatchById.run(trimmed).changes > 0) return true
      return deleteWatchByName.run(trimmed).changes > 0
    },
  }

  function expiryFind(nameOrId: string): ExpiryRow | null {
    const byId = selectExpiryById.get(nameOrId) as ExpiryRow | undefined
    if (byId !== undefined && byId.status === 'active') return byId
    const byName = selectExpiryByName.get(nameOrId) as ExpiryRow | undefined
    return byName ?? null
  }

  const expiry: ExpiryStore = {
    upsert(input) {
      const name = requiredText(input.name, 'name', 60)
      const kind = input.kind ?? 'other'
      if (!EXPIRY_KINDS.includes(kind)) {
        throw new ReminderError(`kind must be ${EXPIRY_KINDS.join('|')}, got ${String(kind)}`)
      }
      const dueDate = localDate(input.dueDate, 'dueDate')
      const repeat = input.repeat ?? 'none'
      if (!EXPIRY_REPEATS.includes(repeat)) {
        throw new ReminderError(`repeat must be ${EXPIRY_REPEATS.join('|')}, got ${String(repeat)}`)
      }
      const rawLead = input.leadDays ?? 7
      if (!Number.isInteger(rawLead) || rawLead < 1 || rawLead > EXPIRY_MAX_LEAD_DAYS) {
        throw new ReminderError(`leadDays must be an integer 1..${EXPIRY_MAX_LEAD_DAYS}`)
      }
      const now = input.now ?? new Date()
      const nowIso = now.toISOString()
      const existing = selectExpiryByName.get(name) as ExpiryRow | undefined
      if (existing !== undefined) {
        updateExpiry.run(
          name, kind, dueDate, repeat, rawLead, input.threadId ?? existing.thread_id,
          input.note ?? existing.note, nowIso, existing.id,
        )
        return { item: toExpiry(selectExpiryById.get(existing.id) as ExpiryRow), updated: true }
      }
      const id = randomUUID()
      insertExpiry.run(
        id, name, kind, dueDate, repeat, rawLead, input.threadId ?? null,
        input.note ?? null, nowIso, nowIso,
      )
      return { item: toExpiry(selectExpiryById.get(id) as ExpiryRow), updated: false }
    },

    list(limit = 50) {
      return (listExpiryStmt.all(Math.max(1, limit)) as ExpiryRow[]).map(toExpiry)
    },

    findByName(name) {
      const row = selectExpiryByName.get(name.trim()) as ExpiryRow | undefined
      return row === undefined ? null : toExpiry(row)
    },

    listDue(now, limit = 50) {
      const today = shanghaiDate(now)
      const rows = listExpiryStmt.all(500) as ExpiryRow[]
      const due: ExpiryItem[] = []
      for (const row of rows) {
        const item = toExpiry(row)
        if (item.alertedFor === item.dueDate) continue
        if (item.dueDate > addDaysDate(today, item.leadDays)) continue
        due.push(item)
        if (due.length >= limit) break
      }
      return due
    },

    markAlerted(id, dueDate, now = new Date()) {
      const changed = markExpiryAlertedStmt.run(dueDate, now.toISOString(), id, dueDate).changes
      if (changed === 0) return null
      const row = selectExpiryById.get(id) as ExpiryRow | undefined
      return row === undefined ? null : toExpiry(row)
    },

    complete(nameOrId, now = new Date()) {
      const row = expiryFind(nameOrId.trim())
      if (row === null) return null
      const nowIso = now.toISOString()
      if (row.repeat === 'none') {
        completeExpiryOnce.run(nowIso, nowIso, row.id)
      } else {
        const next = nextExpiryDate(row.due_date, row.repeat, now)
        if (next === null) return null
        completeExpiryRecurring.run(next, nowIso, nowIso, row.id)
      }
      return toExpiry(selectExpiryById.get(row.id) as ExpiryRow)
    },

    remove(nameOrId) {
      const trimmed = nameOrId.trim()
      if (trimmed === '') return false
      if (deleteExpiryById.run(trimmed).changes > 0) return true
      return deleteExpiryByName.run(trimmed).changes > 0
    },
  }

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

      // S-R/S-AJ：条件落库。日历条件要求顺延时刻严格晚于到点；天气条件只允许
      // 一次性提醒，并记下城市 / 降水类型 / 目标日期三列。
      let conditionKind: ReminderConditionKind | null = null
      let fallbackAt: string | null = null
      let conditionLocation: string | null = null
      let conditionPrecip: ReminderPrecipitation | null = null
      let conditionDate: string | null = null
      if (input.condition !== undefined) {
        const condition = input.condition
        if (condition.kind === 'calendar-busy') {
          const fallback = offsetIso(condition.fallbackAt, 'condition.fallbackAt')
          if (Date.parse(fallback) <= due.getTime()) {
            throw new ReminderError('condition.fallbackAt must be later than dueAt')
          }
          conditionKind = 'calendar-busy'
          fallbackAt = fallback
        } else if (condition.kind === 'weather') {
          if ('fallbackAt' in condition) {
            throw new ReminderError('weather condition cannot carry fallbackAt')
          }
          if (repeat !== 'none') {
            throw new ReminderError('weather condition only supports one-off reminders')
          }
          if (condition.precipitation !== 'rain'
            && condition.precipitation !== 'snow'
            && condition.precipitation !== 'any') {
            throw new ReminderError(
              `condition.precipitation must be rain|snow|any, got ${String(condition.precipitation)}`,
            )
          }
          conditionKind = 'weather'
          conditionLocation = requiredText(condition.location, 'condition.location', 30)
          conditionPrecip = condition.precipitation
          conditionDate = localDate(condition.date, 'condition.date')
        } else {
          throw new ReminderError(
            `condition.kind must be calendar-busy|weather, got ${String((condition as { kind?: unknown }).kind)}`,
          )
        }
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
        condition_location: conditionLocation,
        condition_precip: conditionPrecip,
        condition_date: conditionDate,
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
        row.condition_location,
        row.condition_precip,
        row.condition_date,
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

    skip(id, now = new Date()) {
      const changed = skipStmt.run(now.toISOString(), id).changes
      if (changed === 0) return null
      const row = select.get(id) as ReminderRow | undefined
      return row === undefined ? null : toReminder(row)
    },

    expiry,
    watch,

    close() {
      db.close()
    },
  }
}

export { nextDueAt }
