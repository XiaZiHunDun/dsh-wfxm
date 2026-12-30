/**
 * Task write port for the front desk (docs/23 §七 P0-2 / FR-B4, slices CB + S-D).
 *
 * Slice BV let the decision model create the task through `task_submit` and
 * then adopted the id it echoed. That made the model own task creation — an
 * R0/R1 task was written by a tool the model could forget to call. Slice CB
 * moves creation back into deterministic code: `accept` calls this port, which
 * plans the risk, creates the task, attaches template assertions and binds the
 * thread in one place.
 *
 * Slice S-D closes the two remaining direct write paths (`stop` → `transition`,
 * `attach` → `enqueueInput`): the front desk now writes tasks **only** through
 * this port, so ⑤ keeps sole ownership of the task tables (docs/33 P6).
 *
 * The port is deliberately tiny (three verbs, no reads): the front desk only
 * submits, cancels and queues. A missing port is a visible capability gap
 * (`task-submit-unavailable` / `task-cancel-unavailable` /
 * `task-queue-unavailable`), never a silent duplicate.
 *
 * `cancel` is more than a status write: it aborts the live attempt through the
 * injected `onCancel` hook, so the worker slot is actually freed.
 */

import type { RiskLevel, TaskMode, TaskPriority } from './model.js'
import { planTaskRiskForTexts } from './risk.js'
import type { TaskStore } from './store.js'

export interface TaskSubmitInput {
  intent: string
  /**
   * The owner's own words, before the model rewrote them. The rule layer reads
   * both (17 §7.1): a path or unit that only survives in the original sentence
   * must still escalate (2026-12-11 实测：写入 /etc 被判 R1 直接执行). Slice CI
   * also persists it on the task so the executor can see the same words.
   */
  sourceText?: string | null
  /**
   * Slice S-G: the range baseline the model proposed and the owner accepted
   * (3–5 phrases). Persisted on the task and printed to the executor.
   */
  scope?: readonly string[] | null
  /** Slice S-G: `explore` / `diagnose` = read-only until the owner confirms. */
  mode?: TaskMode
  /** Only R0/R1 reach here (`parseDecision` rejects R2+ from the model). */
  risk: RiskLevel
  /** Slice CH (O1): `/expert <name>`; `null` means route later. */
  expert: string | null
  threadId: string
  originMsgId: string
  correlationId: string
  projectId: string | null
  /** Slice CC (T-D2): owner-initiated work defaults to `human`. */
  priority?: TaskPriority
}

export interface TaskSubmitResult {
  taskId: string
  /** `risk-escalated:<reasons>` when the rule layer raised the level. */
  note?: `risk-escalated:${string}`
}

export interface TaskCancelInput {
  taskId: string
  /** Written to the transition summary / event trail. */
  reason?: string
}

export interface TaskQueueInput {
  taskId: string
  /** The inbox row carrying the supplement. */
  inboxId: string
}

export interface TaskQueueResult {
  inputId: string
}

/** The only write surface the front desk has (submit / cancel / queueInput). */
export interface TaskPort {
  submit(input: TaskSubmitInput): TaskSubmitResult
  cancel(input: TaskCancelInput): void
  queueInput(input: TaskQueueInput): TaskQueueResult
}

export interface FrontDeskTaskPortOptions {
  /**
   * Abort the live attempt **before** the row is flipped to `cancelled`.
   *
   * `transition` alone only rewrites the status: the child keeps running, and
   * with the single resident worker it keeps the only execution slot occupied
   * while the owner has already been told "stopped". The everyday phrasings
   * (停掉 / 停止 / 停下) never get here — ① turns them into control commands
   * that already abort. This hook covers the remaining path: a model `stop`
   * decision reaching the front desk directly, and it makes the port itself
   * safe to call from any future caller.
   */
  onCancel?: (taskId: string) => void
}

/**
 * Equivalent of the old `foreground.createTask`: risk plan → `createTask` →
 * assertions → `bindThread`, in that order (the worker must not see the task
 * before its criteria and owner slot exist).
 */
export function createFrontDeskTaskPort(
  tasks: TaskStore,
  options: FrontDeskTaskPortOptions = {},
): TaskPort {
  return {
    submit(input: TaskSubmitInput): TaskSubmitResult {
      // The model never raises risk; this deterministic layer may (17 §7.1),
      // and attaches the template assertion that makes the escalation verifiable.
      const plan = planTaskRiskForTexts(input.intent, input.sourceText, input.risk)
      // T-D7: task + assertions + owner thread are one transaction, so a
      // concurrent binding conflict cannot leave a half-created task.
      const { task } = tasks.submitTask({
        intent: input.intent,
        sourceText: input.sourceText,
        scope: input.scope ?? null,
        mode: input.mode ?? 'execute',
        expert: input.expert,
        riskLevel: plan.risk,
        priority: input.priority,
        originMsgId: input.originMsgId,
        projectId: input.projectId,
        correlationId: input.correlationId,
        assertions: plan.assertions,
        thread: { threadId: input.threadId, anchorMsgId: input.originMsgId },
      })
      return plan.reasons.length === 0
        ? { taskId: task.id }
        : { taskId: task.id, note: `risk-escalated:${plan.reasons.join(',')}` }
    },
    cancel(input: TaskCancelInput): void {
      // Kill the attempt first: a cancelled row whose child still runs is a
      // stop that only looks like one (and blocks the next task on this worker).
      options.onCancel?.(input.taskId)
      tasks.transition(input.taskId, {
        to: 'cancelled',
        summary: input.reason ?? 'cancelled by owner',
      })
    },
    queueInput(input: TaskQueueInput): TaskQueueResult {
      const queued = tasks.enqueueInput({ taskId: input.taskId, inboxId: input.inboxId })
      return { inputId: queued.id }
    },
  }
}
