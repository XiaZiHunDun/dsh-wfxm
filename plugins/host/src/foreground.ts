/**
 * Deterministic rule foreground (slice C placeholder for the real `orchestrator`).
 *
 * The front stage must never execute anything itself (AR25 / #11): it only
 * decides what this turn *is* and hands work to ⑤. This rule foreground keeps
 * one task per thread so consecutive messages stay in the same conversation
 * (#9), and it creates at most one `queued` task per new thread.
 *
 * Replacing this with the dsh `orchestrator` preset later means swapping the
 * injected `ForegroundHandler`; nothing else in the host changes.
 */

import type { IngestResult } from '@dsh-wfxm/gateway'
import {
  EXPERT_USAGE,
  isSupplementForLiveInput,
  matchProjectControl,
  parseExpertDirective,
  planTaskRisk,
} from '@dsh-wfxm/tasks'
import type { RiskLevel, TaskStore } from '@dsh-wfxm/tasks'

/** 体现前台的提醒视图（与 orchestrator 的结构一致；本包不依赖它）。 */
export interface ForegroundReminder {
  id: string
  text: string
  dueAt: string
  repeat: 'none' | 'daily' | 'weekly' | 'weekday' | 'monthly'
  when: string
  repeatLabel: string
  leads?: readonly { dueAt: string; when: string; label: string }[]
}

/** 体现前台的待办视图（Slice BY，结构同 orchestrator；Slice S-O 补元数据）。 */
export interface ForegroundTodo {
  id: string
  text: string
  createdAt: string
  /** 0 普通 / 1 高 / 2 紧急。 */
  priority?: number
  /** 截止日 `YYYY-MM-DD`。 */
  dueAt?: string | null
  note?: string | null
}

/**
 * docs/25 A-1: the front-desk prompt asset that produced this outcome. The host
 * copies it into `route_decisions.prompt_version`; rule-only outcomes omit it.
 */
export interface PromptDecisionMeta {
  promptVersion?: string
}

export type ForegroundOutcome = (
  | { action: 'task-created'; taskId: string; note?: string }
  | { action: 'input-queued'; taskId: string; inputId: string; note?: string }
  | { action: 'reply'; text: string; threadId: string; evidenceRefs?: string[]; note?: string }
  // Slice AT (J5): 提醒相关的三种结果；宿主据此生成确认文案。
  | {
      action: 'reminder-created'
      reminderId: string
      text: string
      dueAt: string
      repeat: 'none' | 'daily' | 'weekly' | 'weekday' | 'monthly'
      when: string
      repeatLabel: string
      /** 提前量提醒（`reminder.lead`）；没有时省略。 */
      leads?: readonly { when: string; label: string }[]
      /** S-R/S-AJ：条件提醒（日历顺延 / 天气）；没有条件时省略。 */
      condition?:
        | {
            kind: 'calendar-busy'
            fallbackAt: string
            fallbackWhen: string
          }
        | {
            kind: 'weather'
            location: string
            precipitation: 'rain' | 'snow' | 'any'
            date: string
          }
      threadId: string
      note?: string
    }
  | { action: 'reminder-list'; items: ForegroundReminder[]; threadId: string; note?: string }
  | {
      action: 'reminder-cancelled'
      reminderId: string
      text: string
      when: string
      threadId: string
      note?: string
    }
  // Slice S-AA（`reminder.filter`）：按时段批量取消，保留句里那一条。
  | {
      action: 'reminder-cancel-filtered'
      label: string
      keep: string | null
      cancelled: number
      kept: number
      threadId: string
      note?: string
    }
  // Slice S-AM：取消目标命中多条时只列候选，不批量删；`index` 是完整列表的 1 基序号。
  | {
      action: 'reminder-cancel-ambiguous'
      label: string
      source: 'time' | 'text'
      items: (ForegroundReminder & { index: number })[]
      threadId: string
      note?: string
    }
  // Slice BY (J5): 个人待办；宿主据此生成回执。
  // Slice S-O: 优先级 / 截止日随回执展示。
  | {
      action: 'todo-added'
      todoId: string
      text: string
      openCount: number
      threadId: string
      priority?: number
      dueAt?: string | null
      note?: string
    }
  | {
      action: 'todo-list'
      items: ForegroundTodo[]
      threadId: string
      /** S-O：定制标题（例如「超过 30 天未完成」）；没有就用默认标题。 */
      summary?: string
      note?: string
    }
  | { action: 'todo-done'; todoId: string; text: string; openCount: number; threadId: string; note?: string }
  // Slice S-P: 一条消息同时写待办 + 提醒（`plan.compose`）。
  | {
      action: 'plan-composed'
      todoId: string
      todoText: string
      reminderId: string
      reminderText: string
      when: string
      openCount: number
      threadId: string
      note?: string
    }
  | {
      action: 'todo-updated'
      todoId: string
      text: string
      priority: number
      dueAt: string | null
      todoNote?: string | null
      openCount: number
      threadId: string
      note?: string
    }
  // Slice S-Q: 月度预算；超支提醒由宿主巡逻另发，回执只说设置结果。
  | {
      action: 'budget-set'
      budgetId: string
      category: string
      period: string
      limitCents: number
      spentCents: number
      over: boolean
      threadId: string
      note?: string
    }
  // Slice S-V: 前台直接记饮水；回执按 `dayLabel` 生成。
  | {
      action: 'health-logged'
      recordId: string
      cups: number
      occurredAt: string
      /** 「今天」「昨天」「前天」或 `M月D日`。 */
      dayLabel: string
      threadId: string
      note?: string
    }
  // Slice S-X: 邮件规则订阅；登记只落规则，命中后先问，确认才建高优先级待办。
  | {
      action: 'mail-rule-created'
      ruleId: string
      keyword: string
      priority: 'normal' | 'high'
      threadId: string
      note?: string
    }
  | {
      action: 'mail-rule-resolved'
      hitId: string
      decision: 'confirm' | 'ignore'
      subject: string
      /** 只有「确认」会建待办。 */
      todoId?: string
      threadId: string
      note?: string
    }
  | {
      action: 'memory-proposal-resolved'
      proposalId: string
      decision: 'confirm' | 'reject'
      resolved: boolean
      status: string
      factId: string | null
      threadId: string
      note?: string
    }
  | { action: 'none'; reason: string; note?: string }
) & PromptDecisionMeta

export interface ForegroundInput {
  result: IngestResult
  /** Plain text body, already extracted from the channel payload. */
  text: string | null
  /** Recent turns of this thread (旧→新), assembled by the host. */
  history?: readonly { role: 'user' | 'assistant'; text: string }[]
  /** Slice S-B: the previous `ack` the owner has not answered yet, if any. */
  pendingAck?: string | null
}

export type ForegroundHandler = (
  input: ForegroundInput,
) => ForegroundOutcome | Promise<ForegroundOutcome>

/**
 * Statuses that accept more input instead of starting a new task (#9).
 * `paused` is excluded on purpose — a rejected approval parks the task with no
 * resume entry, so treating it as live would block the thread forever.
 */
export const DEFAULT_LIVE_STATUSES: readonly string[] = [
  'queued',
  'running',
  'waiting_input',
  'waiting_approval',
]

export interface RuleForegroundOptions {
  tasks: TaskStore
  defaultRiskLevel?: RiskLevel
  liveStatuses?: readonly string[]
  /** Shown when the channel sends something the rule foreground cannot act on. */
  nonTextReply?: string
}

export const NON_TEXT_REPLY = '暂时只支持文本消息，请直接发文字。'

export function createRuleForeground(options: RuleForegroundOptions): ForegroundHandler {
  const { tasks } = options
  const riskLevel = options.defaultRiskLevel ?? 'R1'
  const liveStatuses = options.liveStatuses ?? DEFAULT_LIVE_STATUSES
  const nonTextReply = options.nonTextReply ?? NON_TEXT_REPLY

  return ({ result, text }) => {
    // ① already handled everything that is not a foreground turn.
    if (result.target.kind !== 'orchestrator') {
      return { action: 'none', reason: `target:${result.target.kind}` }
    }
    if (result.duplicate) return { action: 'none', reason: 'duplicate' }
    const thread = result.thread
    if (thread === null) return { action: 'none', reason: 'no-thread' }

    const trimmed = text === null ? '' : text.trim()
    if (trimmed === '') {
      return { action: 'reply', text: nonTextReply, threadId: thread.id }
    }

    // Continuity: a live task on this thread absorbs the message as input, but
    // only when this turn resolved to the same project (or either side is
    // unknown). A task freezes its project at submit (docs/27 P-09/P-12).
    const turnProjectId = result.project?.projectId ?? null
    const anyLive = tasks.listTaskThreads({ threadId: thread.id, liveOnly: true })
      .map((binding) => tasks.getTask(binding.taskId))
      .find((task) => task !== null && liveStatuses.includes(task.status))
    const live = tasks.listTaskThreads({ threadId: thread.id, liveOnly: true })
      .map((binding) => tasks.getTask(binding.taskId))
      .find((task) => task !== null
        && liveStatuses.includes(task.status)
        && (turnProjectId === null || task.projectId === null || task.projectId === turnProjectId))
    if (anyLive !== undefined && anyLive !== null && (live === undefined || live === null)) {
      const ref = anyLive.id.slice(0, 8)
      return {
        action: 'reply',
        text: `当前线程还有任务 ${ref} 在跑，它属于另一个项目。要换项目请先发「停止 ${ref}」，再重发这条。`,
        threadId: thread.id,
        note: 'project-switch-blocked',
      }
    }
    const projectControl = matchProjectControl(trimmed)
    if (projectControl !== null) {
      const project = result.project ?? null
      if (projectControl.kind === 'project-query') {
        if (project?.projectId !== null && project?.projectId !== undefined) {
          return {
            action: 'reply',
            text: `当前项目是 ${project.name ?? project.projectId}。`,
            threadId: thread.id,
            note: 'project-query',
          }
        }
        return { action: 'reply', text: '当前没有选定项目。', threadId: thread.id, note: 'project-query' }
      }
      if (project?.matchedBy === 'explicit' && project.projectId !== null) {
        return {
          action: 'reply',
          text: `已切换到项目 ${project.name ?? project.projectId}，后续消息默认用它。`,
          threadId: thread.id,
          note: 'project-switch',
        }
      }
      const names = project?.candidates?.map((choice) => choice.name) ?? []
      return {
        action: 'reply',
        text: names.length > 0
          ? `没有找到项目「${projectControl.target}」。可选：${names.join(' / ')}；直接说「在 ${names[0]} 项目里…」也可以。`
          : `没有找到项目「${projectControl.target}」。说「/projects」可以看可选项目。`,
        threadId: thread.id,
        note: 'project-switch-missing',
      }
    }
    if (live !== undefined && live !== null) {
      // 15 §9.6：等输入的任务不会把 inbox 里的输入消费掉，无关的新请求会被
      // 永久吞掉（2026-12-11 实测）。只有读起来像补充的消息才锚定到它。
      if (!isSupplementForLiveInput(trimmed, live.status)) {
        const ref = live.id.slice(0, 8)
        // 排队中的任务还没开始，说「等你补充」会误导；文案按状态分开。
        const queued = live.status === 'queued'
        return {
          action: 'reply',
          text: queued
            ? `任务 ${ref} 还在排队，这条消息没有并进去。先发「停止 ${ref}」再发新任务。`
            : `任务 ${ref} 正在等你的补充，这条消息没有并进去。先回答它，或发「停止 ${ref}」再发新任务。`,
          threadId: thread.id,
          note: queued ? 'queued-not-supplement' : 'waiting-input-not-supplement',
        }
      }
      const input = tasks.enqueueInput({ taskId: live.id, inboxId: result.inbox.id })
      return { action: 'input-queued', taskId: live.id, inputId: input.id }
    }

    // Slice CH (O1): explicit expert only on the new-task path. A live task
    // above keeps its expert; switching mid-run would change the executor.
    const directive = parseExpertDirective(trimmed)
    if (directive.usage) return { action: 'reply', text: EXPERT_USAGE, threadId: thread.id }
    const plan = planTaskRisk(directive.intent, riskLevel)
    const task = tasks.createTask({
      intent: directive.intent,
      sourceText: trimmed,
      expert: directive.expert,
      riskLevel: plan.risk,
      originMsgId: result.inbox.msgId,
      projectId: result.project?.projectId ?? null,
      correlationId: result.inbox.id,
    })
    for (const assertion of plan.assertions) tasks.addAssertion(task.id, assertion)
    tasks.bindThread({
      taskId: task.id,
      threadId: thread.id,
      relation: 'default_owner',
      anchorMsgId: result.inbox.msgId,
    })
    const note = plan.reasons.length === 0 ? undefined : `risk-escalated:${plan.reasons.join(',')}`
    return note === undefined
      ? { action: 'task-created', taskId: task.id }
      : { action: 'task-created', taskId: task.id, note }
  }
}
