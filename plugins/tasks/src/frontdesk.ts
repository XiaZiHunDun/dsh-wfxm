/**
 * Task-submit port for the front desk (docs/23 §七 P0-2, Slice CB).
 *
 * Slice BV let the decision model create the task through `task_submit` and
 * then adopted the id it echoed. That made the model own task creation — an
 * R0/R1 task was written by a tool the model could forget to call. Slice CB
 * moves creation back into deterministic code: `accept` calls this port, which
 * plans the risk, creates the task, attaches template assertions and binds the
 * thread in one place.
 *
 * The port is deliberately tiny (one method, no reads): the front desk only
 * submits, and a missing port is a visible capability gap (`task-submit-
 * unavailable`), never a silent duplicate.
 */

import type { RiskLevel, TaskPriority } from './model.js'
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
  note?: string
}

export interface TaskSubmitPort {
  submit(input: TaskSubmitInput): TaskSubmitResult
}

/**
 * Equivalent of the old `foreground.createTask`: risk plan → `createTask` →
 * assertions → `bindThread`, in that order (the worker must not see the task
 * before its criteria and owner slot exist).
 */
export function createFrontDeskTaskSubmit(tasks: TaskStore): TaskSubmitPort {
  return {
    submit(input: TaskSubmitInput): TaskSubmitResult {
      // The model never raises risk; this deterministic layer may (17 §7.1),
      // and attaches the template assertion that makes the escalation verifiable.
      const plan = planTaskRiskForTexts(input.intent, input.sourceText, input.risk)
      const task = tasks.createTask({
        intent: input.intent,
        sourceText: input.sourceText,
        expert: input.expert,
        riskLevel: plan.risk,
        priority: input.priority,
        originMsgId: input.originMsgId,
        projectId: input.projectId,
        correlationId: input.correlationId,
      })
      for (const assertion of plan.assertions) tasks.addAssertion(task.id, assertion)
      tasks.bindThread({
        taskId: task.id,
        threadId: input.threadId,
        relation: 'default_owner',
        anchorMsgId: input.originMsgId,
      })
      return plan.reasons.length === 0
        ? { taskId: task.id }
        : { taskId: task.id, note: `risk-escalated:${plan.reasons.join(',')}` }
    },
  }
}
