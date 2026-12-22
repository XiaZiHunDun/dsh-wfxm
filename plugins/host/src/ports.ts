/**
 * Host port bindings (AR33): every cross-module hop goes through a structural
 * port documented by the consuming module (`@dsh-wfxm/gateway`). ⑤ / ③ / ⑥ are
 * only ever touched through their public module API; no table is read here and
 * no protocol name appears (AR32).
 *
 * A missing port is never silently "fine": control throws (① marks the inbox
 * failed), the Grant check denies, and R3 snapshots stay refused by the worker.
 */

import {
  WAKE_ACTION,
  type ApprovalAnswerPort,
  type ApprovalDetailPort,
  type GrantCheckPort,
  type Json,
  type ProjectLookupPort,
  type TaskControlPort,
  type TaskReceiptPort,
  type TaskRelayPort,
  type TaskWakePort,
} from '@dsh-wfxm/gateway'
import type { ApprovalStore, GrantStore } from '@dsh-wfxm/governance'
import {
  rollbackTask,
  type CheckpointRollbackPort,
  type TaskStore,
} from '@dsh-wfxm/tasks'

export interface HostPortDeps {
  tasks: TaskStore
  grants?: GrantStore | null
  project?: ProjectLookupPort | null
  /** ⑦'s `createPreimageRollbackPort(store)`; absent = rollback refuses loudly. */
  rollback?: CheckpointRollbackPort | null
  /** ③'s approval store; absent = approval clicks are reported as unavailable. */
  approvals?: ApprovalStore | null
  /** Abort a live attempt before the task row is moved to `cancelled`. */
  cancelRunning?: (taskId: string) => boolean
  /**
   * AR37: policy version currently in force. When set, a wake re-verification
   * rejects grants issued under another version (and unversioned grants).
   */
  policyVersion?: string | number | null
  /** Shared host clock; defaults to wall time. Tests pin it. */
  now?: () => Date
  /**
   * docs/25 I-5c: best-effort side effect after an approval is answered.
   * It runs even when `record.taskId` is null (capability proposals). A thrown
   * error or rejected promise never changes the answer's success.
   */
  approvalEffect?: (
    record: NonNullable<ReturnType<ApprovalStore['get']>>,
    decision: 'approved' | 'rejected',
    actorId: string,
  ) => void | Promise<void>
}

export interface HostPorts {
  relay: TaskRelayPort
  control: TaskControlPort
  receipts: TaskReceiptPort
  wake: TaskWakePort
  grantCheck: GrantCheckPort
  approvalAnswer: ApprovalAnswerPort
  approvalDetail: ApprovalDetailPort
  project: ProjectLookupPort | null
  rollback: CheckpointRollbackPort | null
}

export const NO_GRANT_REASON = 'no-grant-store'
export const NO_APPROVAL_REASON = 'no-approval-store'
export const ROLLBACK_REASON = 'rollback-unavailable'

/**
 * Undo the writes of the attempt that was just killed, and say what happened.
 *
 * docs/16 §12.273 (F15): a stopped task used to keep its half-applied edits with
 * no mention in the receipt. The attempt's checkpoint is the newest `seq`
 * created at/after it started — anything older belongs to a previous attempt and
 * must not be undone. `null` means "no rollback port": stay silent.
 */
function rollbackAttempt(
  tasks: TaskStore,
  rollback: CheckpointRollbackPort | null,
  taskId: string,
): string | null {
  if (rollback === null) return null
  const task = tasks.getTask(taskId)
  if (task === null) return null
  let latest: { id: string; seq: number; createdAt: string } | null = null
  for (const checkpoint of tasks.listCheckpoints(taskId)) {
    if (latest === null || checkpoint.seq > latest.seq) latest = checkpoint
  }
  const quiet = '工作区：本次尝试没有捕获到文件写入。'
  if (latest === null) return quiet
  const startedAt = Date.parse(task.startedAt ?? '')
  const created = Date.parse(latest.createdAt)
  if (Number.isFinite(startedAt) && Number.isFinite(created) && created < startedAt) return quiet
  try {
    const restored = rollback.rollback({ taskId, checkpointId: latest.id })
    try {
      tasks.appendEvent(taskId, 'task.auto_rollback', {
        checkpointId: latest.id,
        attempt: task.attempt,
        restored: restored.length,
        trigger: 'control:cancel',
      })
    } catch {
      // The audit row is best-effort; the restore already happened.
    }
    return restored.length === 0
      ? '工作区：本次尝试没有改动文件。'
      : `工作区：已回滚本次尝试写入的 ${restored.length} 个文件。`
  } catch (error) {
    return `工作区：回滚失败（${error instanceof Error ? error.message : String(error)}），请核对残留改动。`
  }
}

export function createHostPorts(deps: HostPortDeps): HostPorts {
  const { tasks, grants = null, project = null, rollback = null, approvals = null } = deps
  const { cancelRunning } = deps
  const clock = deps.now ?? (() => new Date())

  const relay: TaskRelayPort = {
    attach(input) {
      return tasks.bindThread({
        taskId: input.taskId,
        threadId: input.threadId,
        relation: 'anchor',
        anchorMsgId: input.anchorMsgId,
      })
    },
    enqueue(input) {
      return tasks.enqueueInput({ taskId: input.taskId, inboxId: input.inboxId })
    },
  }

  const control: TaskControlPort = {
    control(input) {
      if (input.action === 'rollback') {
        // Undo works on finished tasks too; only "can we actually restore"
        // decides success. A missing port must not look like a no-op.
        if (rollback === null) throw new Error(ROLLBACK_REASON)
        rollbackTask({
          store: tasks,
          port: rollback,
          taskId: input.taskId,
          ...input.checkpointId === undefined ? {} : { checkpointId: input.checkpointId },
        })
        return { status: tasks.getTask(input.taskId)?.status ?? 'unknown' }
      }
      // B3 v2: "继续" re-queues a paused task (fresh attempt budget) instead of
      // forcing it to `running`; only the worker may claim it into `running`.
      if (input.action === 'resume') {
        return { status: tasks.resumeTask(input.taskId).status }
      }
      const to = input.action === 'cancel' ? 'cancelled' : 'paused'
      const cancelled = input.action === 'cancel'
      // Real stop: kill the live child before flipping the row. The transition
      // stays for idempotency (a non-running task still gets its receipt).
      if (cancelled) cancelRunning?.(input.taskId)
      // docs/16 §12.273 (F15): 停止 = 撤销这次尝试已经写入的文件。回滚在
      // transition 之前做，回执才能描述真正留下的工作区；没有回滚端口时保持
      // 沉默（`null`），绝不假装工作区是干净的。
      const workspaceNote = cancelled ? rollbackAttempt(tasks, rollback, input.taskId) : null
      const task = tasks.transition(input.taskId, {
        to,
        ...cancelled
          ? {
              summary: workspaceNote === null
                ? '已按你的指令停止'
                : `已按你的指令停止\n${workspaceNote}`,
            }
          : {},
        reason: `control:${input.action}`,
      })
      return { status: task.status }
    },
  }

  const receipts: TaskReceiptPort = {
    pendingReceipts(limit) {
      return tasks.pendingReceipts(limit)
    },
    markReceiptDelivered(id, externalMsgId) {
      return tasks.markReceiptDelivered(id, externalMsgId)
    },
  }

  const wake: TaskWakePort = {
    wake(input) {
      const task = tasks.wakeTask({
        taskId: input.taskId,
        ...input.reason === undefined ? {} : { reason: input.reason },
      })
      return { status: task.status, round: task.round }
    },
  }

  // AR37 / AR13: no Grant store means "cannot re-verify", never "allowed".
  const grantCheck: GrantCheckPort = {
    verify(input) {
      if (grants === null) return { ok: false, reason: NO_GRANT_REASON }
      const required: { actions: string[]; domain?: string } = {
        actions: input.required.actions.length === 0 ? [WAKE_ACTION] : input.required.actions,
      }
      if (input.required.domain !== undefined) required.domain = input.required.domain
      const result = grants.verify({
        actorId: input.actorId,
        required,
        ...deps.policyVersion === undefined || deps.policyVersion === null
          ? {}
          : { policyVersion: deps.policyVersion },
      })
      return { ok: result.ok, reason: result.reason }
    },
  }

  // AR13: no approval store means "cannot decide", reported back to ① loudly.
  const approvalAnswer: ApprovalAnswerPort = {
    answer(input) {
      if (approvals === null) return { ok: false, code: NO_APPROVAL_REASON }
      const result = approvals.answer({
        approvalId: input.approvalId,
        decision: input.decision,
        actorId: input.actorId,
        nonce: input.nonce,
      })
      const report = {
        ok: result.ok,
        code: result.code,
        ...result.status === undefined ? {} : { status: result.status },
        ...result.stage === undefined ? {} : { stage: result.stage },
        ...result.nonce === undefined ? {} : { nonce: result.nonce },
      }
      // A refused click (double click / expired / bad nonce) must not touch the
      // task: ③ is the only judge of whether the decision happened.
      if (!result.ok) return report

      // Slice I: the card is a view, so the task id comes from ③'s record.
      // L2: the record's level is the only thing that may become a grant.
      const record = approvals.get(input.approvalId)
      if (record === null) return report
      // The approval is already recorded; the effect is best-effort and may
      // apply to records with no task (e.g. capability install proposals).
      if (deps.approvalEffect !== undefined) {
        try {
          const pending = deps.approvalEffect(
            record,
            input.decision === 'rejected' ? 'rejected' : 'approved',
            input.actorId,
          )
          if (pending !== undefined) void Promise.resolve(pending).catch(() => {})
        } catch {
          // A failed side effect must not make the recorded decision look failed.
        }
      }
      const taskId = record.taskId
      if (taskId === null) return report

      if (input.decision !== 'rejected') {
        const resumed = tasks.resumeFromApproval({
          taskId,
          approvalId: input.approvalId,
          actorId: input.actorId,
          approvedLevel: record.level,
          now: clock(),
        })
        return {
          ...report,
          taskId,
          ...resumed.task === null ? {} : { taskStatus: resumed.task.status },
        }
      }

      // Rejected: the task stays alive but parked (docs/11 state machine).
      // Losing a race here must not make the decision look failed.
      try {
        const task = tasks.transition(taskId, { to: 'paused', reason: 'approval-rejected' })
        return { ...report, taskId, taskStatus: task.status }
      } catch {
        const task = tasks.getTask(taskId)
        return { ...report, taskId, ...task === null ? {} : { taskStatus: task.status } }
      }
    },
  }

  // Read-only detail view (Slice L): joins ③'s record with ⑤'s task. It never
  // answers, withdraws or consumes a nonce — the "details" button is display only.
  const approvalDetail: ApprovalDetailPort = {
    details(input) {
      if (approvals === null) return { ok: false, code: NO_APPROVAL_REASON }
      const record = approvals.get(input.approvalId)
      if (record === null) return { ok: false, code: 'not-found' }
      const task = record.taskId === null ? null : tasks.getTask(record.taskId)
      const assertions = task === null
        ? []
        : tasks.listAssertions(task.id).map((item) => ({
          kind: item.kind,
          status: item.status,
          spec: item.spec,
        }))
      return {
        ok: true,
        code: 'ok',
        detail: {
          approvalId: record.id,
          level: record.level,
          summary: record.summary,
          status: record.status,
          stage: record.confirmStage,
          requestedAt: record.requestedAt,
          expiresAt: record.expiresAt,
          decidedAt: record.decidedAt,
          decidedBy: record.decidedBy,
          impact: record.impact as unknown as Json,
          task: task === null
            ? null
            : {
              taskId: task.id,
              taskRef: task.taskRef ?? null,
              intent: task.intent,
              riskLevel: task.riskLevel,
              status: task.status,
              plan: task.plan ?? null,
              assertions,
            },
        },
      }
    },
  }

  return { relay, control, receipts, wake, grantCheck, approvalAnswer, approvalDetail, project, rollback }
}
