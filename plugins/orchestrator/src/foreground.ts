/**
 * Model-backed front desk (docs/17 §二 `orchestrator`, slice D).
 *
 * The handler is still a `ForegroundHandler`: the host injects it exactly where
 * the rule foreground used to go, so nothing else in the composition changes.
 * What is new is *who decides* — one model turn turns the message into one of
 * seven validated decisions (`answer` / `ack` / `ask` / `accept` / `attach` /
 * `ignore` / `stop`) instead of every message becoming a task. Reminders and
 * todos never reach the model: S1 rules (`desk.ts`) answer them first.
 *
 * Guarantees kept by construction:
 *
 * - **#11 the front stage never executes**: it only creates tasks / queues input.
 *   The decision run itself is tool-less (see `assets/frontdesk.patch.yml`).
 * - **The model never widens scope**: `parseDecision` rejects R2/R3 and unknown
 *   shapes; a rejected or failed decision degrades to the deterministic rule
 *   foreground with a `note`, never to a guess.
 * - **A degradation is visible**: the outcome carries `note`, which the host
 *   records as a route decision (AR13: no silent drop, no silent fallback).
 *   A local quick answer carries `note: quick-answer:<kind>` for the same reason.
 */

import type { IngestResult } from '@dsh-wfxm/gateway'
import { EXPERT_USAGE, isSupplementForLiveInput, parseExpertDirective } from '@dsh-wfxm/tasks'
import type { TaskStore, TaskSubmitPort } from '@dsh-wfxm/tasks'
import { DEFAULT_MAX_INTENT_CHARS, parseDecision, type Decision, type DecisionRepeat } from './decision.js'
import { matchDeskAction, type DeskMatch } from './desk.js'
import { buildDecisionPrompt, type ConversationTurn } from './prompt.js'
import { DECISION_PROMPT_STAMP } from './prompt-assets.js'
import { createQuickAnswer, type QuickAnswer, type QuickChecks, type ResourceSnapshot } from './quick-answer.js'

/**
 * 已由宿主格式化好的提醒视图（本包不 import reminder，保持端口无关）。
 * `when` / `repeatLabel` 由宿主按 `Asia/Shanghai` 生成，模型与确认文案共用。
 */
export interface ReminderView {
  id: string
  text: string
  dueAt: string
  repeat: DecisionRepeat
  when: string
  repeatLabel: string
}

/** 前台能做的提醒写入，仅此三项；端口缺失即能力不存在。 */
export interface ReminderPort {
  create(input: {
    threadId: string
    text: string
    dueAt: string
    repeat: DecisionRepeat
    sourceMsgId: string | null
  }): ReminderView
  listPending(threadId: string, limit?: number): ReminderView[]
  cancel(id: string): ReminderView | null
}

/** 前台用的待办视图（J5 个人待办清单）；不依赖 reminder 包。 */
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

/**
 * docs/25 A-1: the prompt asset that produced a model decision. Present on every
 * outcome derived from a decision run, including degraded ones; deterministic
 * paths (quick answer, S1 rules) leave it absent.
 */
export interface PromptDecisionMeta {
  promptVersion?: string
}

export type ForegroundOutcome = (
  | { action: 'task-created'; taskId: string; note?: string }
  | { action: 'input-queued'; taskId: string; inputId: string; note?: string }
  | { action: 'reply'; text: string; threadId: string; evidenceRefs?: string[]; note?: string }
  | {
      action: 'reminder-created'
      reminderId: string
      text: string
      dueAt: string
      repeat: DecisionRepeat
      when: string
      repeatLabel: string
      threadId: string
      note?: string
    }
  | { action: 'reminder-list'; items: ReminderView[]; threadId: string; note?: string }
  | {
      action: 'reminder-cancelled'
      reminderId: string
      text: string
      when: string
      threadId: string
      note?: string
    }
  // Slice BY (J5): 个人待办；宿主据此生成回执，前台不执行任何外部动作。
  | { action: 'todo-added'; todoId: string; text: string; openCount: number; threadId: string; note?: string }
  | { action: 'todo-list'; items: TodoView[]; threadId: string; note?: string }
  | { action: 'todo-done'; todoId: string; text: string; openCount: number; threadId: string; note?: string }
  | { action: 'none'; reason: string; note?: string }
) & PromptDecisionMeta

export interface ForegroundInput {
  result: IngestResult
  /** Plain text body, already extracted from the channel payload. */
  text: string | null
  /** Recent turns of this thread (旧→新), assembled by the host. */
  history?: readonly ConversationTurn[]
}

export type ForegroundHandler = (
  input: ForegroundInput,
) => ForegroundOutcome | Promise<ForegroundOutcome>

/**
 * Statuses that accept more input instead of starting a new task (#9).
 * `paused` is deliberately absent: a rejected approval leaves the task paused,
 * there is no resume entry yet, so keeping it "live" made every later message
 * attach to a task that can never run again (2026-11-13 实测，线程被永久占住).
 */
export const DEFAULT_LIVE_STATUSES: readonly string[] = [
  'queued',
  'running',
  'waiting_input',
  'waiting_approval',
]

/** Shown when the channel sends something the front desk cannot act on. */
export const NON_TEXT_REPLY = '暂时只支持文本消息，请直接发文字。'

export interface OrchestratorForegroundOptions {
  tasks: TaskStore
  /** The model seam: prompt in, raw model text out. `createDshDecisionRunner`. */
  decide: (prompt: string, sessionKey?: string) => Promise<string>
  /** Downgrade path for a failed / rejected decision. Defaults to the rule foreground. */
  fallback?: ForegroundHandler
  liveStatuses?: readonly string[]
  maxReplyChars?: number
  /**
   * ⑤ rejects intents over 500 characters; validating here means an oversized
   * intent degrades instead of throwing inside `createTask`.
   */
  maxIntentChars?: number
  logger?: { warn?(message: string): void } | null
  /**
   * Read-only resource probe (svcops `createResourceProbe`). When set, a
   * short, unambiguous resource question is answered locally instead of
   * spending a decision run — milliseconds instead of seconds.
   */
  probe?: (() => Promise<ResourceSnapshot>) | null
  /** Slice S: read-only unit / port / log checks; absent methods fall through. */
  checks?: QuickChecks | null
  /** Slice AT (J5): 提醒端口；缺失时前台不提供提醒动作。 */
  reminders?: ReminderPort | null
  /** Slice BY (J5): 个人待办端口；缺失时前台不提供待办动作。 */
  todos?: TodoPort | null
  /**
   * Slice BN (J2): 邮件待办提取端口（只读取数 + 一次模型提取）。
   * 返回已渲染的回复文本；null 表示没有可读取的邮件。
   */
  mailTodos?: ((input: { hours: number }) => Promise<string | null>) | null
  /**
   * Slice BP (J4): 应用日历只读端口，返回已渲染的回复文本；
   * null 表示日历尚未创建。异常由前台转成可读话术。
   */
  calendarView?: ((input: { days: number }) => Promise<string | null>) | null
  /**
   * Slice CB (P0-2): the task-submit port. `accept` on an idle thread only
   * calls this; the front desk no longer writes tasks itself. A missing port
   * degrades loudly (`task-submit-unavailable`), never to a duplicate.
   */
  submitTask?: TaskSubmitPort | null
  /**
   * The runtime exposes `task_status` (read-only). Slice CB: `accept` no longer
   * needs a model-created task id — creation goes through `submitTask`.
   */
  toolsEnabled?: boolean
  /**
   * Slice CB: the runtime also exposes `task_control` / `task_rollback`, which
   * need this turn's ticket. It no longer means `say` (the front desk never
   * speaks through a tool now).
   */
  writeToolsEnabled?: boolean
  /** docs/25 H-5: `image_understand` / `image_generate` are mounted this turn. */
  mediaToolsEnabled?: boolean
  /** 可注入时钟（测试与提醒的相对时间换算）。 */
  now?: () => Date
}

interface LiveTask {
  id: string
  status: string
  intent: string
}

/** 「从邮件里提取最近 7 天的待办」这类明确请求；hours 已夹到 1..168。 */
export interface MailTodoRequest {
  hours: number
}

const MAIL_WORD = /(邮件|邮箱|收件箱|\binbox\b|\bmail\b)/i
const TODO_WORD = /(待办|待处理|要处理|需要处理|待跟进|要做的事|该处理|to[- ]?do)/i
/** 带副作用的邮件操作交给模型/执行者，不在这里劫持。 */
const MAIL_TODO_BLOCK = /(归档|删除|移除|清空|发送|发出|发一封|转发|退订|提醒)/

/** 默认回看 48 小时，与 `mail_todos` 的默认值一致。 */
const DEFAULT_MATCH_HOURS = 48
const MAX_MATCH_HOURS = 168

function matchHours(text: string): number {
  const days = /([0-9]+|[一两三四五六七])\s*(?:天|日)/.exec(text)
  if (days !== null) return clampHours(toNumber(days[1]) * 24)
  const hours = /([0-9]+|[一两三四五六七])\s*(?:个)?(?:小时|钟头|h\b)/i.exec(text)
  if (hours !== null) return clampHours(toNumber(hours[1]))
  if (/(一周|一个星期|一星期|最近一周|本周)/.test(text)) return MAX_MATCH_HOURS
  return DEFAULT_MATCH_HOURS
}

function toNumber(raw: string): number {
  const digits = Number(raw)
  if (Number.isInteger(digits)) return digits
  const numerals: Record<string, number> = { 一: 1, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7 }
  return numerals[raw] ?? 0
}

function clampHours(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 1
  return value > MAX_MATCH_HOURS ? MAX_MATCH_HOURS : Math.floor(value)
}

/**
 * 确定性识别「从邮件提取待办」。
 *
 * 模型在多轮对话里会把上一轮的回答当成答案（真机复现：重复同一请求只回
 * 「刚查过…」而不调用端口），所以命中这条窄句式时直接走端口，不经过决策
 * 模型。只认「邮件 + 待办/要处理」，带归档/发送/提醒等副作用词一律不拦截。
 */
export function matchMailTodoRequest(text: string): MailTodoRequest | null {
  if (!MAIL_WORD.test(text) || !TODO_WORD.test(text)) return null
  if (MAIL_TODO_BLOCK.test(text)) return null
  return { hours: matchHours(text) }
}

/** 「今天/明天/本周有什么日程」这类只读请求；days 已夹到 1..31。 */
export interface CalendarViewRequest {
  days: number
}

const CALENDAR_WORD = /(日程|日历|calendar)/i
const CALENDAR_VIEW_WORD = /(查看|看看|看一下|看下|有什么|有哪些|多少|哪些|忙不忙|空不空|安排|日程表|议程|排期)/i
/** 写意图/副作用词：交给模型与执行者，不在这里劫持。 */
const CALENDAR_WRITE_PATTERN =
  /(创建|新建|建立|添加|加一个|加个|建一个|建个|约|定在|定到|定个|定一个|修改|改成|更新|调整|推迟|提前|删除|取消|提醒)|安排[^。；;，,]{0,6}(?:会|会议|日程|日历)/
const MULTI_CLAUSE = /[，,。；;]|然后|顺便|再帮我/
const DEFAULT_CALENDAR_DAYS = 7
const MAX_CALENDAR_DAYS = 31

const NUMERALS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
}

function numeral(raw: string): number {
  const digits = Number(raw)
  if (Number.isInteger(digits)) return digits
  if (raw.length === 1) return NUMERALS[raw] ?? 0
  return 0
}

function clampDays(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 1
  return value > MAX_CALENDAR_DAYS ? MAX_CALENDAR_DAYS : Math.floor(value)
}

function calendarDays(text: string): number {
  const days = /([0-9]+|[一二两三四五六七八九十]+)\s*(?:天|日)/.exec(text)
  if (days !== null) return clampDays(numeral(days[1]))
  const weeks = /([0-9]+|[一二两三四五六七八九十]+)\s*(?:个)?(?:周|星期)/.exec(text)
  if (weeks !== null) return clampDays(numeral(weeks[1]) * 7)
  if (/(今天|今日)/.test(text)) return 1
  if (/(明天|明日)/.test(text)) return 2
  if (/(后天)/.test(text)) return 3
  if (/(本周|这周|本星期|这星期)/.test(text)) return 7
  return DEFAULT_CALENDAR_DAYS
}

/**
 * 确定性识别「看看日程」这类只读请求。
 *
 * 只认「日历/日程 + 查看词」的短句；写意图（建/加/改/约/安排会议/取消/
 * 提醒）一律不拦截，交给模型与执行者。误判的代价不对称：误直答会答错，
 * 误交模型只是慢一点。
 */
export function matchCalendarViewRequest(text: string): CalendarViewRequest | null {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > 40) return null
  if (MULTI_CLAUSE.test(trimmed)) return null
  if (!CALENDAR_WORD.test(trimmed)) return null
  if (!CALENDAR_VIEW_WORD.test(trimmed)) return null
  if (CALENDAR_WRITE_PATTERN.test(trimmed)) return null
  return { days: calendarDays(trimmed) }
}

function liveTaskOn(
  tasks: TaskStore,
  threadId: string,
  liveStatuses: readonly string[],
  projectId: string | null = null,
): LiveTask | null {
  const bindings = tasks.listTaskThreads({ threadId, liveOnly: true })
  for (const binding of bindings) {
    const task = tasks.getTask(binding.taskId)
    if (task === null || !liveStatuses.includes(task.status)) continue
    // A task freezes its project at submit (docs/11 §5.3.1). A turn resolved to
    // another project is new work, not a supplement (docs/27 P-09/P-12); an
    // unknown project on either side keeps the old attach behaviour.
    if (projectId !== null && task.projectId !== null && task.projectId !== projectId) continue
    return { id: task.id, status: task.status, intent: task.intent }
  }
  return null
}

export function createOrchestratorForeground(options: OrchestratorForegroundOptions): ForegroundHandler {
  const { tasks, decide } = options
  const liveStatuses = options.liveStatuses ?? DEFAULT_LIVE_STATUSES
  const logger = options.logger ?? null
  const quickAnswer = createQuickAnswer({ tasks, probe: options.probe ?? null, checks: options.checks ?? null })
  const reminders = options.reminders ?? null
  const todos = options.todos ?? null
  const mailTodos = options.mailTodos ?? null
  const calendarView = options.calendarView ?? null
  const clock = options.now ?? (() => new Date())
  const toolsEnabled = options.toolsEnabled === true
  const writeToolsEnabled = options.writeToolsEnabled === true
  const mediaToolsEnabled = options.mediaToolsEnabled === true
  const submitTask = options.submitTask ?? null

  function queue(result: IngestResult, taskId: string): ForegroundOutcome {
    const input = tasks.enqueueInput({ taskId, inboxId: result.inbox.id })
    return { action: 'input-queued', taskId, inputId: input.id, promptVersion: DECISION_PROMPT_STAMP }
  }

  async function degrade(
    input: ForegroundInput,
    threadId: string,
    reason: string,
  ): Promise<ForegroundOutcome> {
    const note = `orchestrator-fallback: ${reason}`
    logger?.warn?.(note)
    if (options.fallback === undefined) {
      // No downgrade path configured: fail loudly instead of dropping the message.
      throw new Error(note)
    }
    const outcome = await options.fallback(input)
    // The rejection came from a decision run, so the version that produced the
    // unusable output stays traceable even though the action is rule-derived.
    return { ...outcome, note, promptVersion: DECISION_PROMPT_STAMP }
  }

  /** Slice BN: 只读提取，直接回话，不建任务、不写邮箱。 */
  async function runMailTodos(threadId: string, hours: number): Promise<ForegroundOutcome> {
    if (mailTodos === null) {
      return { action: 'reply', text: '邮件待办提取暂不可用。', threadId, note: 'mail-todos-unavailable' }
    }
    try {
      const replyText = await mailTodos({ hours })
      if (replyText === null || replyText.trim() === '') {
        return { action: 'reply', text: '没有读取到可提取的邮件。', threadId, note: 'mail-todos-empty' }
      }
      return { action: 'reply', text: replyText, threadId, note: 'mail-todos' }
    } catch (error) {
      logger?.warn?.(`mail todos failed: ${error instanceof Error ? error.message : String(error)}`)
      return { action: 'reply', text: '邮件待办提取失败，请稍后再试。', threadId, note: 'mail-todos-failed' }
    }
  }

  /** Slice BP (J4): 只读日程，直接回话，不建任务、不写日历。 */
  async function runCalendarView(threadId: string, days: number): Promise<ForegroundOutcome> {
    if (calendarView === null) {
      return { action: 'reply', text: '日程读取暂不可用。', threadId, note: 'calendar-unavailable' }
    }
    try {
      const replyText = await calendarView({ days })
      if (replyText === null || replyText.trim() === '') {
        return {
          action: 'reply',
          text: '尚未创建「dsh 日程」日历；请先在飞书中创建并订阅。',
          threadId,
          note: 'calendar-missing',
        }
      }
      return { action: 'reply', text: replyText, threadId, note: 'calendar-view' }
    } catch (error) {
      logger?.warn?.(`calendar view failed: ${error instanceof Error ? error.message : String(error)}`)
      return { action: 'reply', text: '日程读取失败，请稍后再试。', threadId, note: 'calendar-view-failed' }
    }
  }

  /**
   * Slice CA (FR-B13): S1 原子动作。规则命中时不跑模型，只用端口登记/读取；
   * `note` 统一写 `desk:<kind>`，审计能看出这是规则而不是模型决策。
   */
  function runDesk(
    match: DeskMatch,
    result: IngestResult,
    threadId: string,
    todoOwner: string | null,
  ): ForegroundOutcome {
    const note = `desk:${match.kind}`

    if (match.kind === 'reminder-list') {
      if (reminders === null) return { action: 'reply', text: '提醒功能暂不可用。', threadId, note }
      return { action: 'reminder-list', items: reminders.listPending(threadId, 20), threadId, note }
    }

    if (match.kind === 'reminder-cancel') {
      if (reminders === null) return { action: 'reply', text: '提醒功能暂不可用。', threadId, note }
      const pending = reminders.listPending(threadId, 20)
      const target = pending[match.index - 1]
      if (target === undefined) {
        return { action: 'reply', text: `没有第 ${match.index} 条待触发的提醒。`, threadId, note }
      }
      const cancelled = reminders.cancel(target.id)
      if (cancelled === null) {
        return { action: 'reply', text: '这条提醒已不存在或已被取消。', threadId, note }
      }
      return {
        action: 'reminder-cancelled',
        reminderId: cancelled.id,
        text: cancelled.text,
        when: cancelled.when,
        threadId,
        note,
      }
    }

    if (match.kind === 'reminder-create') {
      if (reminders === null) return { action: 'reply', text: '提醒功能暂不可用。', threadId, note }
      try {
        const created = reminders.create({
          threadId,
          text: match.text,
          dueAt: match.at,
          repeat: match.repeat,
          sourceMsgId: result.inbox.msgId,
        })
        return {
          action: 'reminder-created',
          reminderId: created.id,
          text: created.text,
          dueAt: created.dueAt,
          repeat: created.repeat,
          when: created.when,
          repeatLabel: created.repeatLabel,
          threadId,
          note,
        }
      } catch (error) {
        logger?.warn?.(`reminder create failed: ${error instanceof Error ? error.message : String(error)}`)
        return { action: 'reply', text: '设提醒失败，请稍后再试。', threadId, note }
      }
    }

    if (match.kind === 'reminder-need-time') {
      return {
        action: 'reply',
        text: '什么时候提醒？请补充具体时间，例如「明天 9 点」。',
        threadId,
        note,
      }
    }

    if (match.kind === 'todo-add') {
      if (todos === null) return { action: 'reply', text: '待办功能暂不可用。', threadId, note }
      try {
        const created = todos.create({
          ownerId: todoOwner,
          threadId,
          text: match.text,
          sourceMsgId: result.inbox.msgId,
        })
        return {
          action: 'todo-added',
          todoId: created.id,
          text: created.text,
          openCount: todos.countOpen(todoOwner),
          threadId,
          note,
        }
      } catch (error) {
        logger?.warn?.(`todo add failed: ${error instanceof Error ? error.message : String(error)}`)
        return { action: 'reply', text: '记待办失败，请稍后再试。', threadId, note }
      }
    }

    if (match.kind === 'todo-list') {
      if (todos === null) return { action: 'reply', text: '待办功能暂不可用。', threadId, note }
      return { action: 'todo-list', items: todos.listOpen(todoOwner, 20), threadId, note }
    }

    if (todos === null) return { action: 'reply', text: '待办功能暂不可用。', threadId, note }
    const openTodos = todos.listOpen(todoOwner, 20)
    const target = openTodos[match.index - 1]
    if (target === undefined) {
      return { action: 'reply', text: `没有第 ${match.index} 条未完成的待办。`, threadId, note }
    }
    const done = todos.done(target.id)
    if (done === null) {
      return { action: 'reply', text: '这条待办已完成或不存在。', threadId, note }
    }
    return {
      action: 'todo-done',
      todoId: done.id,
      text: done.text,
      openCount: todos.countOpen(todoOwner),
      threadId,
      note,
    }
  }

  return async ({ result, text, history }) => {
    if (result.target.kind !== 'orchestrator') {
      return { action: 'none', reason: `target:${result.target.kind}` }
    }
    if (result.duplicate) return { action: 'none', reason: 'duplicate' }
    const thread = result.thread
    if (thread === null) return { action: 'none', reason: 'no-thread' }

    const trimmed = text === null ? '' : text.trim()
    if (trimmed === '') {
      return { action: 'reply', text: NON_TEXT_REPLY, threadId: thread.id }
    }

    // Deterministic first hand (docs/17 principle 2): a read-only status
    // question is answered by a probe, not by a model and not by a task.
    const quick: QuickAnswer | null = await quickAnswer(trimmed, thread.id)
    if (quick !== null) {
      return {
        action: 'reply',
        text: quick.text,
        threadId: thread.id,
        note: `quick-answer:${quick.kind}`,
      }
    }

    // Slice BP (J4): 「看看日程」是只读视图。规则命中就走端口（缺失时回"暂不可用"），不跑模型。
    const calendarRequest = matchCalendarViewRequest(trimmed)
    if (calendarRequest !== null) return runCalendarView(thread.id, calendarRequest.days)

    // Slice BN: a repeated "提取邮件待办" must hit the port again. Letting the
    // decision model see the previous answer made it reply "刚查过…" instead of
    // re-reading the mailbox (真机复现), so this narrow shape bypasses the model.
    const mailRequest: MailTodoRequest | null = matchMailTodoRequest(trimmed)
    if (mailRequest !== null) return runMailTodos(thread.id, mailRequest.hours)

    // Slice CA (FR-B13): 提醒/待办是 S1 原子动作 —— 规则命中就不跑模型，
    // 端口缺失也到此为止（回"暂不可用"），不落库、不建任务。
    const todoOwner = result.actor?.id ?? null
    const desk = matchDeskAction(trimmed, clock())
    if (desk !== null) return runDesk(desk, result, thread.id, todoOwner)

    const live = liveTaskOn(tasks, thread.id, liveStatuses, result.project?.projectId ?? null)
    // 15 §9.6 allows one live default owner per thread, so a project switch while
    // another project's task is running cannot simply start a second task. Ask
    // the owner to stop it first instead of silently feeding the new project's
    // text into the old task (docs/27 P-09/P-12).
    const otherLive = live === null ? liveTaskOn(tasks, thread.id, liveStatuses) : null
    if (otherLive !== null) {
      const ref = otherLive.id.slice(0, 8)
      return {
        action: 'reply',
        text: `当前线程还有任务 ${ref} 在跑，它属于另一个项目。要换项目请先发「停止 ${ref}」，再重发这条。`,
        threadId: thread.id,
        note: 'project-switch-blocked',
      }
    }
    // Slice CH (O1): `/expert` is a deterministic command for the new-task
    // path only. A live task keeps its expert and receives the text unchanged.
    const directive = parseExpertDirective(trimmed)
    const promptText = live === null ? directive.intent : trimmed
    const taskExpert = live === null ? directive.expert : null
    if (live === null && directive.usage) {
      return { action: 'reply', text: EXPERT_USAGE, threadId: thread.id }
    }
    // ⑤ 拒绝超过上限的新任务 intent。这里先答一句，既省一次决策，也避免规则前台
    // 在 createTask 里抛错后被宿主只记日志、用户收不到任何回执（2026-11-27 实测）。
    const maxIntentChars = options.maxIntentChars ?? DEFAULT_MAX_INTENT_CHARS
    if (live === null && promptText.length > maxIntentChars) {
      return {
        action: 'reply',
        text: `这条消息有 ${promptText.length} 字，超过单个任务的 ${maxIntentChars} 字上限；请压缩后重发，或拆成几条依次发送。`,
        threadId: thread.id,
        note: 'intent-too-long',
      }
    }
    const nowAt = clock()
    // Slice CA: 不再注入提醒/待办列表；这两类请求在 S1 已经答完。
    const prompt = buildDecisionPrompt({
      text: promptText,
      projectName: result.project?.name ?? null,
      liveTask: live,
      ...history === undefined ? {} : { history },
      now: nowAt,
      toolsEnabled,
      writeToolsEnabled,
      mediaToolsEnabled,
      turnId: result.inbox.id,
    })

    let decision: Decision
    try {
      const raw = await decide(prompt, thread.id)
      const parsed = parseDecision(raw, {
        liveTask: live !== null,
        ...options.maxReplyChars === undefined ? {} : { maxReplyChars: options.maxReplyChars },
        ...options.maxIntentChars === undefined ? {} : { maxIntentChars: options.maxIntentChars },
      })
      if (!parsed.ok) return await degrade({ result, text, ...history === undefined ? {} : { history } }, thread.id, parsed.reason)
      decision = parsed.decision
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return await degrade({ result, text, ...history === undefined ? {} : { history } }, thread.id, `decision-failed: ${message}`)
    }

    if (decision.action === 'answer' || decision.action === 'ack' || decision.action === 'ask') {
      return {
        action: 'reply',
        text: decision.text,
        threadId: thread.id,
        ...(decision.evidenceRefs === undefined ? {} : { evidenceRefs: decision.evidenceRefs }),
        note: `decision:${decision.action}`,
        promptVersion: DECISION_PROMPT_STAMP,
      }
    }

    if (decision.action === 'attach') {
      // Validation already required a live task; re-check because the caller
      // may have closed it between the decision and now.
      if (live === null) {
        return await degrade({ result, text, ...history === undefined ? {} : { history } }, thread.id, 'attach-without-task')
      }
      return queue(result, live.id)
    }

    if (decision.action === 'ignore') {
      return {
        action: 'none',
        reason: decision.reason === undefined ? 'ignored' : `ignored:${decision.reason}`,
        note: 'decision:ignore',
        promptVersion: DECISION_PROMPT_STAMP,
      }
    }

    if (decision.action === 'stop') {
      if (live === null) {
        return {
          action: 'reply',
          text: '当前没有进行中的任务，无需停止。',
          threadId: thread.id,
          note: 'decision:stop',
          promptVersion: DECISION_PROMPT_STAMP,
        }
      }
      try {
        tasks.transition(live.id, { to: 'cancelled', summary: 'cancelled by owner' })
      } catch (error) {
        logger?.warn?.(`stop failed: ${error instanceof Error ? error.message : String(error)}`)
        return {
          action: 'reply',
          text: '停止任务失败，请稍后再试。',
          threadId: thread.id,
          note: 'decision:stop',
          promptVersion: DECISION_PROMPT_STAMP,
        }
      }
      const intent = live.intent.length > 60 ? `${live.intent.slice(0, 60)}…` : live.intent
      return {
        action: 'reply',
        text: `已停止任务：「${intent}」。`,
        threadId: thread.id,
        note: 'decision:stop',
        promptVersion: DECISION_PROMPT_STAMP,
      }
    }

    // accept 是唯一的派单动作：行为与旧的 task 一致。
    // A second task on the same thread would fight the live owner slot (#9), so
    // a work request while something is live is delivered as an input instead.
    if (live !== null) {
      // 15 §9.6：等输入的任务不会消费 inbox。模型判 accept（新工作）时把它排进
      // 那个 parked 任务等于静默吞掉（2026-12-11 实测），所以先问一句。
      if (!isSupplementForLiveInput(trimmed, live.status)) {
        const ref = live.id.slice(0, 8)
        return {
          action: 'reply',
          text: `任务 ${ref} 正在等你的补充，这条消息没有并进去。先回答它，或发「停止 ${ref}」再发新任务。`,
          threadId: thread.id,
          note: 'waiting-input-not-supplement',
          promptVersion: DECISION_PROMPT_STAMP,
        }
      }
      return queue(result, live.id)
    }
    // Slice CB (P0-2): the front desk no longer creates tasks itself; the
    // submit port does. Without it the capability does not exist — degrade
    // loudly instead of writing a task through a second path.
    if (submitTask === null) {
      return await degrade({ result, text, ...history === undefined ? {} : { history } }, thread.id, 'task-submit-unavailable')
    }
    try {
      const submitted = submitTask.submit({
        intent: decision.intent,
        sourceText: trimmed,
        risk: decision.risk,
        expert: taskExpert,
        threadId: thread.id,
        originMsgId: result.inbox.msgId,
        correlationId: result.inbox.id,
        projectId: result.project?.projectId ?? null,
      })
      return submitted.note === undefined
        ? { action: 'task-created', taskId: submitted.taskId, promptVersion: DECISION_PROMPT_STAMP }
        : {
            action: 'task-created',
            taskId: submitted.taskId,
            note: submitted.note,
            promptVersion: DECISION_PROMPT_STAMP,
          }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return await degrade(
        { result, text, ...history === undefined ? {} : { history } },
        thread.id,
        `task-submit-failed: ${message}`,
      )
    }
  }
}
