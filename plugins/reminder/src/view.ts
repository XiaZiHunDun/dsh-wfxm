/**
 * 前台/宿主共用的提醒视图与端口（J5）。
 *
 * 视图里的 `when` / `repeatLabel` 是**展示用**、按 `Asia/Shanghai` 预格式化，
 * 这样决策包与确认文案都不需要再做时区计算。
 */

import type { Reminder, ReminderStore } from './store.js'
import type { Todo, TodoStore } from './todos.js'
import {
  formatReminderDue,
  repeatSuffix,
  type ReminderRepeat,
} from './time.js'

export interface ReminderView {
  id: string
  text: string
  dueAt: string
  repeat: ReminderRepeat
  /** 展示用时间，例如「明天 09:00」。 */
  when: string
  /** 「（每天）」/「（每周）」；一次性为空串。 */
  repeatLabel: string
}

export interface ReminderPort {
  create(input: {
    threadId: string
    text: string
    dueAt: string
    repeat: ReminderRepeat
    sourceMsgId: string | null
  }): ReminderView
  listPending(threadId: string, limit?: number): ReminderView[]
  cancel(id: string): ReminderView | null
}

export function toReminderView(item: Reminder, now: Date): ReminderView {
  return {
    id: item.id,
    text: item.text,
    dueAt: item.dueAt,
    repeat: item.repeat,
    when: formatReminderDue(item.dueAt, now),
    repeatLabel: repeatSuffix(item.repeat),
  }
}

/** 把 store 适配成前台端口；`clock` 可注入，展示时间随调用时刻刷新。 */
export function createReminderPort(
  store: ReminderStore,
  clock: () => Date = () => new Date(),
): ReminderPort {
  return {
    create(input) {
      const item = store.create(input)
      return toReminderView(item, clock())
    },
    listPending(threadId, limit) {
      const at = clock()
      return store.listPending(threadId, limit).map((item) => toReminderView(item, at))
    },
    cancel(id) {
      const item = store.cancel(id)
      return item === null ? null : toReminderView(item, clock())
    },
  }
}

/** 前台/宿主共用的待办视图（J5 个人待办清单）。 */
export interface TodoView {
  id: string
  text: string
  createdAt: string
}

/** 前台能做的待办写入，仅此三项；端口缺失即能力不存在。 */
export interface TodoPort {
  create(input: {
    ownerId: string | null
    threadId: string
    text: string
    sourceMsgId: string | null
  }): TodoView
  listOpen(ownerId: string | null, limit?: number): TodoView[]
  countOpen(ownerId: string | null): number
  done(id: string): TodoView | null
}

export function toTodoView(item: Todo): TodoView {
  return { id: item.id, text: item.text, createdAt: item.createdAt }
}

/** 把待办 store 适配成前台端口；`clock` 注入创建/完成时间。 */
export function createTodoPort(
  store: TodoStore,
  clock: () => Date = () => new Date(),
): TodoPort {
  return {
    create(input) {
      return toTodoView(store.create({ ...input, now: clock() }))
    },
    listOpen(ownerId, limit) {
      return store.listOpen(ownerId, limit).map(toTodoView)
    },
    countOpen(ownerId) {
      return store.countOpen(ownerId)
    },
    done(id) {
      const item = store.markDone(id, clock())
      return item === null ? null : toTodoView(item)
    },
  }
}
