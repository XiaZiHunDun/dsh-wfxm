/**
 * 前台/宿主共用的提醒视图与端口（J5）。
 *
 * 视图里的 `when` / `repeatLabel` 是**展示用**、按 `Asia/Shanghai` 预格式化，
 * 这样决策包与确认文案都不需要再做时区计算。
 */

import type {
  Reminder,
  ReminderCondition,
  ReminderPrecipitation,
  ReminderStore,
} from './store.js'
import type { Todo, TodoStore } from './todos.js'
import {
  formatReminderDue,
  leadLabel,
  repeatSuffix,
  type ReminderRepeat,
} from './time.js'

/** 提前量提醒（`reminder.lead`）：`dueAt` 之前 N 分钟单独落的一条一次性提醒。 */
export interface ReminderLeadView {
  dueAt: string
  /** 展示用时间，例如「12-22 15:00」。 */
  when: string
  /** 展示用提前量，例如「1 天」。 */
  label: string
}

export interface ReminderView {
  id: string
  text: string
  dueAt: string
  repeat: ReminderRepeat
  /** 展示用时间，例如「明天 09:00」。 */
  when: string
  /** 「（每天）」/「（每周）」；一次性为空串。 */
  repeatLabel: string
  /** 提前量提醒；没有提前量时省略。 */
  leads?: ReminderLeadView[]
  /** S-R：条件提醒；没有条件时省略。 */
  condition?: ReminderConditionView
}

/** S-R/S-AJ：条件提醒的展示视图。 */
export type ReminderConditionView =
  | {
      kind: 'calendar-busy'
      fallbackAt: string
      /** 展示用顺延时刻，例如「今天 21:30」。 */
      fallbackWhen: string
    }
  | {
      kind: 'weather'
      location: string
      precipitation: ReminderPrecipitation
      /** 目标日期 `YYYY-MM-DD`。 */
      date: string
    }

/** 前台创建提醒的入参；`leadMinutes` 只对一次性提醒生效（周期重复不做展开）。 */
export interface ReminderCreateRequest {
  threadId: string
  text: string
  dueAt: string
  repeat: ReminderRepeat
  sourceMsgId: string | null
  /** 提前量（分钟），最多 3 个；`0` 或已过时刻的提前量会被跳过。 */
  leadMinutes?: readonly number[]
  /** S-R/S-AJ：条件提醒；条件入参与创建时一致。 */
  condition?: ReminderCondition
}

export interface ReminderPort {
  create(input: ReminderCreateRequest): ReminderView
  listPending(threadId: string, limit?: number): ReminderView[]
  cancel(id: string): ReminderView | null
}

export function toReminderView(item: Reminder, now: Date): ReminderView {
  const condition = conditionViewOf(item, now)
  return {
    id: item.id,
    text: item.text,
    dueAt: item.dueAt,
    repeat: item.repeat,
    when: formatReminderDue(item.dueAt, now),
    repeatLabel: repeatSuffix(item.repeat),
    ...condition === null ? {} : { condition },
  }
}

function conditionViewOf(item: Reminder, now: Date): ReminderConditionView | null {
  if (item.conditionKind === 'calendar-busy') {
    if (item.fallbackAt === null) return null
    return {
      kind: 'calendar-busy',
      fallbackAt: item.fallbackAt,
      fallbackWhen: formatReminderDue(item.fallbackAt, now),
    }
  }
  if (item.conditionKind === 'weather') {
    if (item.conditionLocation === null || item.conditionPrecip === null || item.conditionDate === null) {
      return null
    }
    return {
      kind: 'weather',
      location: item.conditionLocation,
      precipitation: item.conditionPrecip,
      date: item.conditionDate,
    }
  }
  return null
}

/** 一条提醒最多挂 3 个提前量，避免一句话刷出十几条。 */
export const MAX_REMINDER_LEADS = 3

/** 把 store 适配成前台端口；`clock` 可注入，展示时间随调用时刻刷新。 */
export function createReminderPort(
  store: ReminderStore,
  clock: () => Date = () => new Date(),
): ReminderPort {
  return {
    create(input) {
      const at = clock()
      const dueMs = Date.parse(input.dueAt)
      const { leadMinutes: requested, condition, ...base } = input
      const leads: ReminderLeadView[] = []
      // 周期提醒不做提前量展开：每条周期都展开会让提前量自己变成周期任务。
      if (base.repeat === 'none' && !Number.isNaN(dueMs)) {
        for (const minutes of (requested ?? []).slice(0, MAX_REMINDER_LEADS)) {
          if (!Number.isFinite(minutes) || minutes <= 0) continue
          const leadAt = dueMs - minutes * 60_000
          if (leadAt <= at.getTime()) continue
          // S-R：条件只挂在主提醒上；提前量提醒更早触发，那时忙不忙与条件无关。
          const lead = store.create({ ...base, dueAt: new Date(leadAt).toISOString(), now: at })
          leads.push({
            dueAt: lead.dueAt,
            when: formatReminderDue(lead.dueAt, at),
            label: leadLabel(minutes),
          })
        }
      }
      const item = store.create({
        ...base,
        ...condition === undefined ? {} : { condition },
        now: at,
      })
      const view = toReminderView(item, at)
      return leads.length === 0 ? view : { ...view, leads }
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

/** 前台/宿主共用的待办视图（J5 个人待办清单；S-O 补优先级/截止/备注）。 */
export interface TodoView {
  id: string
  text: string
  createdAt: string
  /** 0 普通 / 1 高 / 2 紧急。 */
  priority: number
  /** 截止日 `YYYY-MM-DD`；没有截止为 `null`。 */
  dueAt: string | null
  note: string | null
}

/** 局部更新：只带要改的字段。 */
export interface TodoUpdatePatch {
  priority?: number
  dueAt?: string | null
  note?: string | null
}

/** 前台能做的待办写入；端口缺失即能力不存在。 */
export interface TodoPort {
  create(input: {
    ownerId: string | null
    threadId: string
    text: string
    sourceMsgId: string | null
    priority?: number
    dueAt?: string | null
    note?: string | null
  }): TodoView
  listOpen(ownerId: string | null, limit?: number): TodoView[]
  countOpen(ownerId: string | null): number
  done(id: string): TodoView | null
  update(id: string, patch: TodoUpdatePatch): TodoView | null
  findOpenByText(ownerId: string | null, needle: string): TodoView | null
  listOlderThan(ownerId: string | null, days: number): TodoView[]
}

export function toTodoView(item: Todo): TodoView {
  return {
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    priority: item.priority,
    dueAt: item.dueAt,
    note: item.note,
  }
}

/** 把待办 store 适配成前台端口；`clock` 注入创建/更新/完成时间。 */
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
    update(id, patch) {
      const item = store.update(id, patch, clock())
      return item === null ? null : toTodoView(item)
    },
    findOpenByText(ownerId, needle) {
      const item = store.findOpenByText(ownerId, needle)
      return item === null ? null : toTodoView(item)
    },
    listOlderThan(ownerId, days) {
      return store.listOlderThan(ownerId, days, clock()).map(toTodoView)
    },
  }
}
