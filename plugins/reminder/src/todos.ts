/**
 * `todos` store（J5 个人待办清单）。
 *
 * 与 `reminders` 同库同模块，但语义不同：
 * - 待办不会到点推送，也不参与 host pump；`due_at` 只是截止日（S-O），
 *   过期与否由列表排序和「超过 N 天未完成」查询体现；
 * - 待办是**个人清单**，按 `owner_id` 全局可见，不按线程过滤（提醒必须回到原线程）；
 * - 待办永远不是任务：不写 `tasks`、不进入 ⑤、不产生执行回执。
 *
 * 本模块是 `todos` 表的唯一写者（AR33）；完成后只改状态，不物理删除。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'
import { ReminderError } from './store.js'

const MIGRATION_MODULE = 'reminder'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

/** 待办语最多 200 字：它是清单条目，不是任务描述。 */
export const MAX_TODO_TEXT = 200
/** 列表与 `todo_done` 的序号上限一致。 */
export const MAX_TODO_LIST = 20

export type TodoStatus = 'open' | 'done'

/** 优先级：0 普通 / 1 高 / 2 紧急（docs/34 §四 `todo.meta`）。 */
export const TODO_PRIORITY_MAX = 2
/** 「超过 N 天未完成」的天数上限，与前台解析的 1..3650 一致。 */
export const MAX_TODO_AGE_DAYS = 3650

export interface Todo {
  id: string
  ownerId: string | null
  threadId: string
  text: string
  status: TodoStatus
  /** 0 普通 / 1 高 / 2 紧急。 */
  priority: number
  /** 截止日 `YYYY-MM-DD`（上海墙钟），没有截止为 `null`。 */
  dueAt: string | null
  note: string | null
  sourceMsgId: string | null
  createdAt: string
  updatedAt: string | null
  doneAt: string | null
}

export interface CreateTodoInput {
  /** ① `actors.id`；未配对消息为 `null`（只与同样未配对时互相可见）。 */
  ownerId: string | null
  /** 创建线程，仅作来源记录。 */
  threadId: string
  text: string
  priority?: number
  dueAt?: string | null
  note?: string | null
  sourceMsgId?: string | null
  now?: Date
}

/** 局部更新：只写给定字段，其余保持原值。 */
export interface TodoPatch {
  priority?: number
  dueAt?: string | null
  note?: string | null
}

export interface TodoStore {
  create(input: CreateTodoInput): Todo
  get(id: string): Todo | null
  /**
   * 未完成待办：优先级高的在前，其次截止日早的在前（无截止排在有截止之后），
   * 同档按创建时间升序（序号从 1 开始，跨线程可见）。
   */
  listOpen(ownerId: string | null, limit?: number): Todo[]
  countOpen(ownerId: string | null): number
  /** 「超过 N 天未完成」：`created_at <= now - days*86400000`，按创建升序。 */
  listOlderThan(ownerId: string | null, days: number, now?: Date): Todo[]
  /** 按字面匹配未完成待办；多条命中取最早创建的那条。 */
  findOpenByText(ownerId: string | null, needle: string): Todo | null
  /** 只更新给定字段；不存在返回 `null`。 */
  update(id: string, patch: TodoPatch, now?: Date): Todo | null
  /** 只能完成 `open`；不存在或已完成返回 `null`。 */
  markDone(id: string, now?: Date): Todo | null
  close(): void
}

interface TodoRow {
  id: string
  owner_id: string | null
  thread_id: string
  text: string
  status: TodoStatus
  priority: number
  due_at: string | null
  note: string | null
  source_msg_id: string | null
  created_at: string
  updated_at: string | null
  done_at: string | null
}

function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    ownerId: row.owner_id,
    threadId: row.thread_id,
    text: row.text,
    status: row.status,
    priority: row.priority,
    dueAt: row.due_at,
    note: row.note,
    sourceMsgId: row.source_msg_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: row.done_at,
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

function optionalOwner(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new ReminderError('ownerId must be a string')
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** 0..2 的整数；缺省 0。 */
function optionalPriority(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > TODO_PRIORITY_MAX) {
    throw new ReminderError(`priority must be an integer 0..${TODO_PRIORITY_MAX}`)
  }
  return value
}

/** 截止日只认 `YYYY-MM-DD`；`null`/空串表示没有截止。 */
function optionalDueAt(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new ReminderError('dueAt must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) throw new ReminderError('dueAt must be YYYY-MM-DD')
  return trimmed
}

/** 备注与正文同口径：去空白，空串即没有备注。 */
function optionalNote(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new ReminderError('note must be a string')
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** LIKE 的字面量：`%` / `_` / `\` 都要转义，否则「100%」会当成通配。 */
function likePattern(needle: string): string {
  return `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
}

export function createTodoStore(dbPath: string): TodoStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  migrate(db)

  // `IS ?` 在 SQLite 里对 NULL 也成立：未配对写入与未配对读取保持一致。
  const insert = db.prepare(`
    INSERT INTO todos(
      id, owner_id, thread_id, text, status, priority, due_at, note,
      source_msg_id, created_at, updated_at, done_at
    ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL)
  `)
  const select = db.prepare('SELECT * FROM todos WHERE id = ?')
  // `due_at IS NULL` 升序 → 有截止的排在没截止的前面。
  const listOpen = db.prepare(`
    SELECT * FROM todos
     WHERE owner_id IS ? AND status = 'open'
     ORDER BY priority DESC, due_at IS NULL, due_at ASC, created_at ASC, rowid ASC
     LIMIT ?
  `)
  const countOpen = db.prepare(`
    SELECT COUNT(*) AS n FROM todos WHERE owner_id IS ? AND status = 'open'
  `)
  const listOlder = db.prepare(`
    SELECT * FROM todos
     WHERE owner_id IS ? AND status = 'open' AND created_at <= ?
     ORDER BY created_at ASC, rowid ASC
  `)
  const findOpen = db.prepare(`
    SELECT * FROM todos
     WHERE owner_id IS ? AND status = 'open' AND text LIKE ? ESCAPE '\\'
     ORDER BY created_at ASC, rowid ASC
     LIMIT 1
  `)
  const finish = db.prepare(`
    UPDATE todos SET status = 'done', done_at = ?
     WHERE id = ? AND status = 'open'
  `)

  return {
    create(input) {
      const ownerId = optionalOwner(input.ownerId)
      const threadId = requiredText(input.threadId, 'threadId', 200)
      const text = requiredText(input.text, 'text', MAX_TODO_TEXT)
      const now = input.now ?? new Date()
      // 创建即"更新过一次"：`updated_at` 与 `created_at` 同值，比较时不必区分空列。
      const at = now.toISOString()
      const row: TodoRow = {
        id: randomUUID(),
        owner_id: ownerId,
        thread_id: threadId,
        text,
        status: 'open',
        priority: optionalPriority(input.priority),
        due_at: optionalDueAt(input.dueAt),
        note: optionalNote(input.note),
        source_msg_id: input.sourceMsgId ?? null,
        created_at: at,
        updated_at: at,
        done_at: null,
      }
      insert.run(
        row.id,
        row.owner_id,
        row.thread_id,
        row.text,
        row.priority,
        row.due_at,
        row.note,
        row.source_msg_id,
        row.created_at,
        row.updated_at,
      )
      return toTodo(row)
    },

    get(id) {
      const row = select.get(id) as TodoRow | undefined
      return row === undefined ? null : toTodo(row)
    },

    listOpen(ownerId, limit = MAX_TODO_LIST) {
      const rows = listOpen.all(optionalOwner(ownerId), Math.max(1, limit)) as TodoRow[]
      return rows.map(toTodo)
    },

    countOpen(ownerId) {
      const row = countOpen.get(optionalOwner(ownerId)) as { n: number }
      return row.n
    },

    listOlderThan(ownerId, days, now = new Date()) {
      if (!Number.isInteger(days) || days < 1 || days > MAX_TODO_AGE_DAYS) {
        throw new ReminderError(`days must be an integer 1..${MAX_TODO_AGE_DAYS}`)
      }
      const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString()
      const rows = listOlder.all(optionalOwner(ownerId), cutoff) as TodoRow[]
      return rows.map(toTodo)
    },

    findOpenByText(ownerId, needle) {
      const text = requiredText(needle, 'needle', MAX_TODO_TEXT)
      const row = findOpen.get(optionalOwner(ownerId), likePattern(text)) as TodoRow | undefined
      return row === undefined ? null : toTodo(row)
    },

    update(id, patch, now = new Date()) {
      const sets: string[] = []
      const values: unknown[] = []
      // `undefined` 表示"不改"，`null` 表示"清空"：两者必须区分。
      if (patch.priority !== undefined) {
        sets.push('priority = ?')
        values.push(optionalPriority(patch.priority))
      }
      if (patch.dueAt !== undefined) {
        sets.push('due_at = ?')
        values.push(optionalDueAt(patch.dueAt))
      }
      if (patch.note !== undefined) {
        sets.push('note = ?')
        values.push(optionalNote(patch.note))
      }
      if (sets.length === 0) {
        const row = select.get(id) as TodoRow | undefined
        return row === undefined ? null : toTodo(row)
      }
      sets.push('updated_at = ?')
      values.push(now.toISOString(), id)
      const changed = db.prepare(`UPDATE todos SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes
      if (changed === 0) return null
      const row = select.get(id) as TodoRow | undefined
      return row === undefined ? null : toTodo(row)
    },

    markDone(id, now = new Date()) {
      const changed = finish.run(now.toISOString(), id).changes
      if (changed === 0) return null
      const row = select.get(id) as TodoRow | undefined
      return row === undefined ? null : toTodo(row)
    },

    close() {
      db.close()
    },
  }
}
