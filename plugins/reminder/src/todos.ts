/**
 * `todos` store（J5 个人待办清单）。
 *
 * 与 `reminders` 同库同模块，但语义不同：
 * - 待办没有时间，不会到点推送，也不参与 host pump；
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

export interface Todo {
  id: string
  ownerId: string | null
  threadId: string
  text: string
  status: TodoStatus
  sourceMsgId: string | null
  createdAt: string
  doneAt: string | null
}

export interface CreateTodoInput {
  /** ① `actors.id`；未配对消息为 `null`（只与同样未配对时互相可见）。 */
  ownerId: string | null
  /** 创建线程，仅作来源记录。 */
  threadId: string
  text: string
  sourceMsgId?: string | null
  now?: Date
}

export interface TodoStore {
  create(input: CreateTodoInput): Todo
  get(id: string): Todo | null
  /** 未完成待办，按创建时间升序（序号从 1 开始，跨线程可见）。 */
  listOpen(ownerId: string | null, limit?: number): Todo[]
  countOpen(ownerId: string | null): number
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
  source_msg_id: string | null
  created_at: string
  done_at: string | null
}

function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    ownerId: row.owner_id,
    threadId: row.thread_id,
    text: row.text,
    status: row.status,
    sourceMsgId: row.source_msg_id,
    createdAt: row.created_at,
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

export function createTodoStore(dbPath: string): TodoStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  migrate(db)

  // `IS ?` 在 SQLite 里对 NULL 也成立：未配对写入与未配对读取保持一致。
  const insert = db.prepare(`
    INSERT INTO todos(
      id, owner_id, thread_id, text, status, source_msg_id, created_at, done_at
    ) VALUES (?, ?, ?, ?, 'open', ?, ?, NULL)
  `)
  const select = db.prepare('SELECT * FROM todos WHERE id = ?')
  const listOpen = db.prepare(`
    SELECT * FROM todos
     WHERE owner_id IS ? AND status = 'open'
     ORDER BY created_at ASC, rowid ASC
     LIMIT ?
  `)
  const countOpen = db.prepare(`
    SELECT COUNT(*) AS n FROM todos WHERE owner_id IS ? AND status = 'open'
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
      const row: TodoRow = {
        id: randomUUID(),
        owner_id: ownerId,
        thread_id: threadId,
        text,
        status: 'open',
        source_msg_id: input.sourceMsgId ?? null,
        created_at: now.toISOString(),
        done_at: null,
      }
      insert.run(
        row.id,
        row.owner_id,
        row.thread_id,
        row.text,
        row.source_msg_id,
        row.created_at,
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
