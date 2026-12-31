/**
 * Task worker (13 §3.3 / §3.4): the only thing that starts a task on its own.
 *
 * A worker claims a leased task from the store, runs an injected executor and
 * settles the outcome. It never reads ⑤'s tables on behalf of others and it
 * never decides product policy: retry grading comes from the port error
 * classification below, and R3 work is refused unless a snapshot was taken.
 */

import { runWithTaskContext } from './context.js'
import { commitWorktreeChanges } from './isolation.js'
import { TaskError } from './model.js'
import type { Task, TaskCheckpoint, ThreadResult } from './model.js'
import type { CheckpointRollbackPort } from './rollback.js'
import { DEFAULT_RESOURCE_TTL_SEC, declaredResources } from './resource-locks.js'
import type { AcquireResourceLocksResult, TaskStore } from './store.js'
import {
  attemptSpanId,
  noteTelemetry,
  taskSpanId,
  type TaskTelemetryPort,
} from './telemetry.js'
import { completeTask, type VerifyContext } from './verify.js'

/** Port error classes (15 §五); the worker maps them to task-level actions. */
export type FailureKind =
  | 'transient'
  | 'permission_denied'
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  /** Slice CC (M8): the attempt crossed the token budget and was killed. */
  | 'budget_exceeded'
  /** Slice AU: the attempt crossed the per-attempt tool-call budget. */
  | 'step_budget_exceeded'
  | 'unknown'

/** Slice AS (A4): a produced file the host should deliver as an attachment. */
export interface ExecAttachment {
  path: string
  name: string
}

/** Slice BK (I5): usage reported by the executor for one attempt. */
export interface ExecUsage {
  inputTokens: number
  outputTokens: number
  /** docs/25 C-1: observation-only cache counters. */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Slice S-BM: null = the model is not in the price catalog (not "free"). */
  costUsd: number | null
  model?: string | null
  priced?: boolean
}

export interface ExecSuccess {
  status: 'succeeded'
  summary: string
  /** T-D9: dsh session id to persist as start_cursor for later attempts. */
  sessionRef?: string | null
  evidenceLocator?: string | null
  /**
   * How many tool calls the attempt made. An executor that cannot count leaves
   * this undefined; the worker only refuses the *proven* zero case (13 §3.1).
   */
  toolCalls?: number
  /** docs/25 E-3: large tool results persisted by dsh spill-policy. */
  spills?: number
  /**
   * docs/16 §12.270: the executor settled but reported the intent was not met.
   * The task becomes terminal `needs_review` instead of `succeeded`.
   */
  needsReview?: boolean
  attachments?: ExecAttachment[]
  usage?: ExecUsage
}

export interface ExecFailure {
  status: 'failed'
  summary: string
  failure: FailureKind
  /** P6-4 structural twin of the executor's specific code (falls back to `failure`). */
  errorCode?: string
  usage?: ExecUsage
  sessionRef?: string | null
  toolCalls?: number
  spills?: number
}

/**
 * Slice AR: the attempt stopped because a key fact was missing. The task is
 * parked in `waiting_input` and the owner is asked; no receipt is written.
 */
export interface ExecNeedsInput {
  status: 'needs_input'
  /** Shown to the owner verbatim (already truncated by the executor). */
  question: string
  summary?: string
  usage?: ExecUsage
  sessionRef?: string | null
  toolCalls?: number
  spills?: number
}

export type ExecOutcome = ExecSuccess | ExecFailure | ExecNeedsInput

export interface ExecHooks {
  /** Extend the lease; false means another worker owns the task now. */
  heartbeat(): boolean
  /** 1-based attempt number of this run. */
  readonly attempt: number
  /** Aborted when the owner stops the task; the executor must kill its child. */
  signal?: AbortSignal
}

/**
 * The claimed row plus context the executor may use but never writes back.
 * Slice AP: `threadContext` carries earlier results from the same thread.
 */
export interface ExecutableTask extends Task {
  threadContext: string | null
}

export type TaskExecutor = (task: ExecutableTask, hooks: ExecHooks) => Promise<ExecOutcome> | ExecOutcome

/** ⑦ 运维域 provides snapshots; a failure refuses execution (13 §3.4). */
export interface SnapshotPort {
  capture(task: Task): Promise<{ snapshotId: string; baselineRef?: string | null }>
}

/**
 * Slice AV: structural twin of ⑦'s `ChangePort` (AR32). ⑤ only reports "this
 * task started / finished"; the ledger itself belongs to `@dsh-wfxm/changes`.
 */
export interface ChangePort {
  begin(input: {
    taskId: string
    kind: 'task'
    target: string
    snapshotId?: string | null
  }): { ok: boolean; code?: string }
  keep(input: { taskId: string; detail?: string }): { ok: boolean; code?: string }
  markFailed(input: { taskId: string; detail?: string }): { ok: boolean; code?: string }
}

export type WorkerSkipReason
  = | 'idle'
    | 'snapshot-refused'
    | 'change-refused'
    | 'stale-lease'
    | 'resource-conflict'
    | 'cancelled'
    | 'paused'
    /** H4: the host's global stop is on; no new task may be claimed. */
    | 'halted'
    /** Slice CC (M8): today's token budget is exhausted; wait for tomorrow. */
    | 'budget'

export interface TaskRunReport {
  taskId: string | null
  /**
   * docs/16 §12.270: `needs-review` means the attempt settled with its work kept
   * but a goal-miss signal says the intent was not met — not a success.
   */
  outcome: 'succeeded' | 'needs-review' | 'failed' | 'retried' | 'skipped' | 'needs-input'
  failure: FailureKind | null
  skipped: WorkerSkipReason | null
  attempt: number | null
  /** Earliest re-claim time for a retried task. */
  wakeAt: string | null
}

export interface TaskWorkerOptions {
  store: TaskStore
  execute: TaskExecutor
  /** Required for R3 tasks; without it every R3 claim is refused. */
  snapshot?: SnapshotPort | null
  /**
   * Slice AV: ⑦'s change ledger. Only R2/R3 tasks are recorded; absent/null
   * keeps the pre-AV behaviour exactly (no rows, no refusals).
   */
  changes?: ChangePort | null
  /**
   * 17 §8.5 verifier context (adapters / cwd). Success is gated on the Verifier:
   * an executor saying "succeeded" is not enough (13 §3.3).
   */
  verify?: VerifyContext
  /**
   * docs/16 §12.273 (F15): ⑦'s pre-image rollback. A failed/interrupted attempt
   * must not keep its half-applied writes in the workspace. Absent means "no
   * claim": the receipt stays silent instead of pretending the workspace is clean.
   */
  rollback?: CheckpointRollbackPort | null
  /** P6-1: structured trace + attempt rows; absent means no telemetry. */
  telemetry?: TaskTelemetryPort | null
  owner?: string
  /** T-D10: cap concurrent `background` tasks; omitted = no cap. */
  maxBackgroundRunning?: number
  leaseMs?: number
  heartbeatMs?: number
  /** Backoff ladder for transient failures; the last value repeats. */
  backoffMs?: readonly number[]
  /**
   * B4-b Phase 3 (Slice Y): acquire `task.plan.resources` before execution and
   * park the task when a key is held. Off by default (`DSH_WFXM_RESOURCE_LOCKS`),
   * so tasks without the flag behave exactly as before.
   */
  resourceLocks?: boolean
  /** Resource lease TTL; refreshed on every worker heartbeat. */
  resourceTtlSec?: number
  /** Delay before a resource-blocked task is retried. */
  resourceRetryMs?: number
  /**
   * Slice CC (M8): tokens (input+output) allowed per local calendar day.
   * `0`/absent disables the gate; blocked tasks stay queued for tomorrow.
   */
  dailyTokenBudget?: number
  /**
   * Slice AS (A4): called with files the attempt produced, after the Verifier
   * accepted the result. A delivery failure never changes the task outcome.
   */
  onArtifacts?: (input: { taskId: string; attachments: readonly ExecAttachment[] }) => void
  now?: () => Date
  onError?: (error: unknown) => void
}

export const DEFAULT_LEASE_MS = 60_000
export const DEFAULT_HEARTBEAT_MS = 15_000
export const DEFAULT_RESOURCE_RETRY_MS = 5_000
/** 13 §3.3 指数退避；attempt 超出表长时取最后一档。 */
export const DEFAULT_BACKOFF_MS: readonly number[] = [1_000, 5_000, 30_000]

/** Slice AP: how many earlier results ride along, and how long each may be. */
export const THREAD_CONTEXT_LIMIT = 2
export const THREAD_CONTEXT_SUMMARY_CHARS = 300

/**
 * Slice AP: render the thread's earlier results as a prompt appendix. The
 * context is a hint, not a transcript — summaries are clipped and whitespace
 * is collapsed so a noisy receipt cannot crowd out the actual intent.
 */
function buildThreadContext(results: readonly ThreadResult[]): string | null {
  if (results.length === 0) return null
  const lines = results.map((result, index) => {
    const summary = result.summary.replace(/\s+/g, ' ').trim()
    const clipped = summary.length <= THREAD_CONTEXT_SUMMARY_CHARS
      ? summary
      : `${summary.slice(0, THREAD_CONTEXT_SUMMARY_CHARS)}…`
    return `${index + 1}. [${result.taskRef ?? result.taskId}] ${result.finishedAt} ${clipped}`
  })
  return [
    '同线程此前已完成的任务（仅供参考，不要重复执行这些工作）：',
    ...lines,
  ].join('\n')
}

/** Non-retryable kinds go straight to a human-visible terminal (13 §3.3). */
export const RETRYABLE_FAILURES: readonly FailureKind[] = ['transient']

function classify(error: unknown): FailureKind {
  const kind = (error as { kind?: unknown } | null)?.kind
  if (
    kind === 'transient'
    || kind === 'permission_denied'
    || kind === 'not_found'
    || kind === 'invalid_input'
    || kind === 'conflict'
    || kind === 'budget_exceeded'
    || kind === 'step_budget_exceeded'
  ) {
    return kind
  }
  return 'unknown'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code !== '' ? code : null
}

/** Slice S-S: owner 看的是中文，失败类型不能只给端口枚举。 */
const FAILURE_KIND_LABELS: Record<string, string> = {
  transient: '临时故障/超时',
  permission_denied: '权限不足',
  not_found: '资源不存在',
  invalid_input: '输入不合法',
  conflict: '资源冲突',
  budget_exceeded: '预算超限',
  step_budget_exceeded: '执行步数超限',
  unknown: '未知错误',
}

const RETRY_ASK_SUMMARY_CHARS = 200
const RETRY_ASK_QUESTION_CHARS = 500

/**
 * Slice S-S（docs/34 §四 `task.retry-ask`）：重试预算耗尽后问 owner 还要不要继续。
 * 文案必须同时给出「继续 / 停止」两条路，并说清「已产生的改动保留、这不算完成」——
 * 一次失败不能看上去像成功。
 */
function retryAskQuestion(task: Task, outcome: ExecFailure): string {
  const flattened = outcome.summary.replace(/\s+/g, ' ').trim()
  // docs/16 §12.276（F16）：限流/额度的报错正文是原始 JSON，贴进群里没人看得懂，
  // 也不该把远端报文当成交付内容。识别出来就换一句人话。
  const summary = /(?:429|rate[_ ]?limit|Token Plan|额度)/i.test(flattened)
    ? '上游模型限流或额度不足（429），这次尝试没有真正跑完'
    : flattened.length <= RETRY_ASK_SUMMARY_CHARS
      ? flattened
      : `${flattened.slice(0, RETRY_ASK_SUMMARY_CHARS)}…`
  const label = FAILURE_KIND_LABELS[outcome.failure] ?? outcome.failure
  const question = `工具调用连续失败（${label}，已尝试 ${task.attempt}/${task.maxAttempts} 次）：${summary}。`
    + '回复「继续」会再试一轮（重置重试预算）；回复「停止」结束任务。'
    + '已产生的改动先保留，这不算完成。'
  return question.slice(0, RETRY_ASK_QUESTION_CHARS)
}

function idle(): TaskRunReport {
  return { taskId: null, outcome: 'skipped', failure: null, skipped: 'idle', attempt: null, wakeAt: null }
}/** Slice CC (M8): the local calendar day the daily budget is scoped to. */
function localDay(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${at.getFullYear()}-${month}-${day}`
}

export interface TaskWorker {
  /** Claim and settle at most one task. */
  runOnce(): Promise<TaskRunReport>
  /** Reclaim expired leases without claiming anything. */
  recover(): { requeued: string[]; failed: string[] }
  /** Abort the active attempt for `taskId`; true when one was running. */
  cancel(taskId: string): boolean
  start(options?: { intervalMs?: number }): void
  stop(): void
  readonly owner: string
}

export function createTaskWorker(options: TaskWorkerOptions): TaskWorker {
  const { store, execute, snapshot = null, changes = null, rollback = null } = options
  const owner = options.owner ?? `worker-${Math.random().toString(36).slice(2, 10)}`
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const now = options.now ?? (() => new Date())
  const dailyTokenBudget = options.dailyTokenBudget !== undefined && options.dailyTokenBudget > 0
    ? options.dailyTokenBudget
    : null

  let timer: ReturnType<typeof setInterval> | null = null
  let running = false
  /** taskId → the attempt currently inside `execute` (owner "停止"). */
  const activeAttempts = new Map<string, AbortController>()

  const backoffFor = (attempt: number): number =>
    backoff[Math.min(Math.max(attempt - 1, 0), backoff.length - 1)]

  /** Slice AV: only attempts that can change host state get a ledger row. */
  const tracksChange = (task: Task): boolean =>
    changes !== null && (task.riskLevel === 'R2' || task.riskLevel === 'R3')

  /**
   * Ledger updates never change the task outcome: `keep` runs after the
   * Verifier accepted, `markFailed` after the row is already terminal. A
   * failure here surfaces through `onError` and leaves the row for startup
   * recovery to finish (AR13 — visible, not silently dropped).
   */
  function noteChange(action: 'keep' | 'markFailed', task: Task, detail?: string): void {
    if (changes === null || !tracksChange(task)) return
    try {
      const result = changes[action]({ taskId: task.id, ...detail === undefined ? {} : { detail } })
      if (!result.ok) options.onError?.(new Error(`change ${action} refused: ${result.code ?? 'unknown'}`))
    } catch (error) {
      options.onError?.(error)
    }
  }

  /**
   * P6-1: attempt-level trace. Outcomes must survive telemetry failures, so
   * every call is best-effort and only reports through `onError`.
   */
  const telemetry = options.telemetry ?? null
  const openAttempts = new Map<string, {
    attempt: number
    startedAt: number
    toolCalls?: number
    spills?: number
  }>()

  function beginAttemptTracking(task: Task): void {
    const startedAt = now()
    openAttempts.set(task.id, { attempt: task.attempt, startedAt: startedAt.getTime() })
    noteTelemetry(telemetry, {
      event: 'task.claimed',
      level: 'info',
      phase: 'task',
      traceId: task.correlationId,
      spanId: taskSpanId(task.id),
      parentSpanId: task.correlationId,
      taskId: task.id,
      taskRef: task.taskRef ?? undefined,
      round: task.round,
      attempt: task.attempt,
      status: 'running',
      attrs: { risk_level: task.riskLevel, isolation: task.isolation },
    }, options.onError)
    noteTelemetry(telemetry, {
      event: 'attempt.started',
      level: 'info',
      phase: 'attempt',
      traceId: task.correlationId,
      spanId: attemptSpanId(task.id, task.attempt),
      parentSpanId: taskSpanId(task.id),
      taskId: task.id,
      taskRef: task.taskRef ?? undefined,
      round: task.round,
      attempt: task.attempt,
      status: 'running',
      ...task.sessionId === null ? {} : { attrs: { session_ref: task.sessionId } },
    }, options.onError)
    try {
      telemetry?.beginAttempt({
        taskId: task.id,
        attempt: task.attempt,
        traceId: task.correlationId,
        traceRef: task.correlationId,
        startedAt,
      })
    } catch (error) {
      options.onError?.(error)
    }
  }

  function finishAttemptTracking(task: Task, input: {
    outcome: 'succeeded' | 'failed' | 'cancelled'
    failureKind?: string
    errorCode?: string
    summary?: string
    usage?: ExecUsage
    /** Terminal task status; omitted for retries and pre-execution skips. */
    terminalStatus?: 'succeeded' | 'needs_review' | 'failed' | 'waiting_input' | 'cancelled' | 'paused'
  }): void {
    const open = openAttempts.get(task.id)
    if (open === undefined) return
    openAttempts.delete(task.id)
    const finishedAt = now()
    const durationMs = Math.max(0, finishedAt.getTime() - open.startedAt)
    try {
      telemetry?.finishAttempt(task.id, open.attempt, {
        outcome: input.outcome,
        ...input.failureKind === undefined ? {} : { failureKind: input.failureKind },
        ...input.errorCode === undefined ? {} : { errorCode: input.errorCode },
        ...input.summary === undefined ? {} : { summary: input.summary },
        finishedAt,
        ...input.usage === undefined ? {} : {
          inputTokens: input.usage.inputTokens,
          outputTokens: input.usage.outputTokens,
          ...input.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: input.usage.cacheReadTokens },
          ...input.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: input.usage.cacheWriteTokens },
          ...input.usage.model === undefined ? {} : { model: input.usage.model },
          ...input.usage.priced === undefined ? {} : { priced: input.usage.priced },
          costUsd: input.usage.costUsd,
        },
        ...open.toolCalls === undefined ? {} : { toolCalls: open.toolCalls },
        ...open.spills === undefined ? {} : { spillCount: open.spills },
      })
    } catch (error) {
      options.onError?.(error)
    }
    noteTelemetry(telemetry, {
      event: 'attempt.finished',
      level: input.outcome === 'failed' ? 'error' : 'info',
      phase: 'attempt',
      traceId: task.correlationId,
      spanId: attemptSpanId(task.id, open.attempt),
      parentSpanId: taskSpanId(task.id),
      taskId: task.id,
      taskRef: task.taskRef ?? undefined,
      round: task.round,
      attempt: open.attempt,
      status: input.outcome,
      durationMs,
      ...input.outcome !== 'failed' ? {} : {
        error: {
          code: input.errorCode ?? input.failureKind ?? 'unknown',
          ...input.failureKind === undefined ? {} : { kind: input.failureKind },
          ...input.summary === undefined ? {} : { message: input.summary },
        },
      },
    }, options.onError)
    if (input.terminalStatus === undefined) return
    noteTelemetry(telemetry, {
      event: 'task.settled',
      level: input.terminalStatus === 'succeeded' ? 'info' : 'warn',
      phase: 'task',
      traceId: task.correlationId,
      spanId: taskSpanId(task.id),
      parentSpanId: task.correlationId,
      taskId: task.id,
      taskRef: task.taskRef ?? undefined,
      round: task.round,
      attempt: open.attempt,
      status: input.terminalStatus,
      durationMs,
      ...input.errorCode === undefined ? {} : { error: { code: input.errorCode } },
    }, options.onError)
  }

  /**
   * docs/16 §12.273 (F15): the checkpoint this attempt opened.
   *
   * The executor opens exactly one per attempt, so the newest `seq` is this
   * attempt's boundary — but only if it was created after the attempt started.
   * A checkpoint left over from an earlier attempt is never ours to undo.
   */
  function attemptCheckpoint(task: Task): TaskCheckpoint | null {
    const startedAt = openAttempts.get(task.id)?.startedAt ?? null
    let latest: TaskCheckpoint | null = null
    for (const checkpoint of store.listCheckpoints(task.id)) {
      if (latest === null || checkpoint.seq > latest.seq) latest = checkpoint
    }
    if (latest === null) return null
    if (startedAt === null) return latest
    const created = Date.parse(latest.createdAt)
    return Number.isFinite(created) && created < startedAt ? null : latest
  }

  /**
   * Undo this attempt's writes and describe the workspace in one line.
   *
   * F15: an interrupted attempt used to leave its half-applied edits behind while
   * the receipt only said "需要补充信息" — the owner could not tell that the
   * repository was left red. `null` means "no rollback port mounted", which must
   * stay silent rather than claim a clean workspace.
   */
  function rollbackAttempt(task: Task): string | null {
    if (rollback === null) return null
    const checkpoint = attemptCheckpoint(task)
    if (checkpoint === null) return '工作区：本次尝试没有捕获到文件写入。'
    try {
      const restored = rollback.rollback({ taskId: task.id, checkpointId: checkpoint.id })
      try {
        store.closeCheckpoint(checkpoint.id, 'aborted')
      } catch (error) {
        options.onError?.(error)
      }
      try {
        store.appendEvent(task.id, 'task.auto_rollback', {
          checkpointId: checkpoint.id,
          attempt: task.attempt,
          restored: restored.length,
        })
      } catch (error) {
        options.onError?.(error)
      }
      return restored.length === 0
        ? '工作区：本次尝试没有改动文件。'
        : `工作区：已回滚本次尝试写入的 ${restored.length} 个文件。`
    } catch (error) {
      return `工作区：回滚失败（${messageOf(error)}），请核对残留改动。`
    }
  }

  /** Append the workspace line to an owner-facing text without inventing one. */
  function withWorkspaceNote(text: string, note: string | null): string {
    if (note === null) return text
    return `${text.trimEnd()}\n${note}`
  }

  /**
   * P6-4: a crashed attempt leaves a `running` row with no error code, which
   * would be the one failure `/diag` cannot explain. Close it in telemetry
   * during the recovery sweep; a telemetry failure still cannot block recovery.
   */
  function recoverExpired(): { requeued: string[]; failed: string[] } {
    const result = store.recoverExpiredLeases({ now: now() })
    if (telemetry === null) return result
    for (const taskId of [...result.requeued, ...result.failed]) {
      try {
        const task = store.getTask(taskId)
        if (task === null) continue
        const terminal = result.failed.includes(taskId)
        telemetry.finishAttempt(taskId, task.attempt, {
          outcome: 'failed',
          failureKind: 'crash',
          errorCode: 'lease-expired',
          summary: 'worker exited before this attempt finished; lease expired',
          finishedAt: now(),
        })
        noteTelemetry(telemetry, {
          event: 'attempt.finished',
          level: terminal ? 'error' : 'warn',
          phase: 'attempt',
          traceId: task.correlationId,
          spanId: attemptSpanId(taskId, task.attempt),
          parentSpanId: taskSpanId(taskId),
          taskId,
          taskRef: task.taskRef ?? undefined,
          attempt: task.attempt,
          status: terminal ? 'failed' : 'recovered',
          error: {
            code: 'lease-expired',
            kind: 'crash',
            message: 'lease expired before the attempt finished',
          },
        }, options.onError)
      } catch (error) {
        options.onError?.(error)
      }
    }
    return result
  }

  async function settle(task: Task, outcome: ExecOutcome, wakeAt: string | null): Promise<TaskRunReport> {
    // docs/25 E-3: tool-call and spill counts ride on the attempt row so
    // usage-report can attribute them per task.
    const open = openAttempts.get(task.id)
    if (open !== undefined) {
      if (outcome.toolCalls !== undefined) open.toolCalls = outcome.toolCalls
      if (outcome.spills !== undefined) open.spills = outcome.spills
    }
    // Slice BK (I5): count usage on every settle path, including retries and
    // needs-input, so cost is not lost when a run ends early.
    if (outcome.usage !== undefined) {
      try {
        store.recordUsage(task.id, outcome.usage, now())
      } catch (error) {
        options.onError?.(error)
      }
    }
    // docs/16 §12.273 (F15): anything short of a clean success must not keep its
    // half-applied writes. The rollback happens before any terminal transition so
    // the receipt and the row describe the workspace we actually left behind.
    const workspaceNote = outcome.status === 'succeeded' ? null : rollbackAttempt(task)
    // Slice AR: the attempt asked a question. Park the row so the host can
    // relay it; a cancelled/already-settled task loses this race harmlessly.
    if (outcome.status === 'needs_input') {
      try {
        store.parkForInput({ taskId: task.id, question: withWorkspaceNote(outcome.question, workspaceNote) })
        finishAttemptTracking(task, {
          outcome: 'cancelled',
          failureKind: 'needs_input',
          summary: withWorkspaceNote(outcome.question, workspaceNote),
          usage: outcome.usage,
          terminalStatus: 'waiting_input',
        })
        return {
          taskId: task.id,
          outcome: 'needs-input',
          failure: null,
          skipped: null,
          attempt: task.attempt,
          wakeAt: null,
        }
      } catch (error) {
        options.onError?.(error)
        finishAttemptTracking(task, {
          outcome: 'cancelled',
          failureKind: 'cancelled',
          summary: messageOf(error),
          usage: outcome.usage,
          terminalStatus: 'cancelled',
        })
        return {
          taskId: task.id,
          outcome: 'skipped',
          failure: null,
          skipped: 'cancelled',
          attempt: task.attempt,
          wakeAt: null,
        }
      }
    }

    // Slice CC (T-D3): a budget kill is not a failure the owner must read.
    // Park the task in `paused`, not `failed`, and tell the owner where it went:
    // a paused row is never claimed again, so without this receipt the task just
    // disappears from the conversation (2026-12-21 复核：预算耗尽无回执、无通知).
    if (outcome.status === 'failed' && outcome.failure === 'budget_exceeded') {
      try {
        store.transition(task.id, { to: 'paused', reason: 'budget_exhausted' })
        // `blocked` is the frozen vocabulary word for "parked, here is how to
        // unblock it" (docs/23 §4.11); it is not a terminal verdict.
        try {
          const ref = task.taskRef ?? task.id.slice(0, 8)
          store.writeReceipt({
            taskId: task.id,
            outcome: 'blocked',
            round: task.round,
            summary: withWorkspaceNote(
              `${outcome.summary}\n预算已用尽，任务已暂停；回复「继续 ${ref}」可续跑（会从头开始）。`,
              workspaceNote,
            ),
            evidenceRefs: ['reason:budget_exhausted'],
          })
        } catch (error) {
          options.onError?.(error)
        }
        finishAttemptTracking(task, {
          outcome: 'cancelled',
          failureKind: 'budget_exceeded',
          summary: outcome.summary,
          usage: outcome.usage,
          terminalStatus: 'paused',
        })
        return {
          taskId: task.id,
          outcome: 'skipped',
          failure: 'budget_exceeded',
          skipped: 'paused',
          attempt: task.attempt,
          wakeAt: null,
        }
      } catch (error) {
        options.onError?.(error)
      }
    }

    if (outcome.status === 'succeeded') {
      // 13 §3.3 / 17 §8.5: the executor's "succeeded" is a claim, not a verdict.
      // Only the Verifier may move a task to `succeeded`; a failure here is a
      // terminal failure (never retried) with the verifier code as the reason.
      try {
        // A worktree task's assertions must see the checkout that actually ran;
        // re-read the row because isolation is written during execution (the
        // claimed task object predates the worktree).
        const latest = store.getTask(task.id) ?? task
        // 11 §14.5 / 17 §8.5：执行器只改工作区、不碰 git；合并闸门要求任务
        // 分支干净，所以进入 `succeeded` 前由 worker 提交一次（干净则不提交）。
        // 失败由下方 catch 统一收敛，错误码 `commit-failed` 会写进失败原因。
        if (latest.isolation === 'worktree') {
          const startedAt = now()
          const span = `isolation.commit:${task.id}:${task.attempt}`
          noteTelemetry(telemetry, {
            event: 'isolation.commit.started',
            level: 'info',
            phase: 'isolation',
            traceId: task.correlationId,
            spanId: span,
            parentSpanId: attemptSpanId(task.id, task.attempt),
            taskId: task.id,
            taskRef: task.taskRef ?? undefined,
            attempt: task.attempt,
            status: 'running',
            attrs: { worktree: latest.worktreePath, isolation: latest.isolation },
          }, options.onError)
          try {
            await commitWorktreeChanges(latest)
            noteTelemetry(telemetry, {
              event: 'isolation.commit.succeeded',
              level: 'info',
              phase: 'isolation',
              traceId: task.correlationId,
              spanId: span,
              parentSpanId: attemptSpanId(task.id, task.attempt),
              taskId: task.id,
              taskRef: task.taskRef ?? undefined,
              attempt: task.attempt,
              status: 'succeeded',
              durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
              attrs: { worktree: latest.worktreePath },
            }, options.onError)
          } catch (error) {
            noteTelemetry(telemetry, {
              event: 'isolation.commit.failed',
              level: 'error',
              phase: 'isolation',
              traceId: task.correlationId,
              spanId: span,
              parentSpanId: attemptSpanId(task.id, task.attempt),
              taskId: task.id,
              taskRef: task.taskRef ?? undefined,
              attempt: task.attempt,
              status: 'failed',
              durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
              error: { code: errorCodeOf(error) ?? 'commit-failed', message: messageOf(error) },
              attrs: { worktree: latest.worktreePath },
            }, options.onError)
            throw error
          }
        }
        // R1 是「默认有副作用」的等级（R0 才是纯只读）。计划层没有声明断言时，
        // 用任务分支的 diff 作为最小可执行证明：什么都没改就不允许 succeeded
        // （2026-11-27 实测：R1 代码任务以 `no-assertions` 通过，只能人工复验）。
        if (
          latest.isolation === 'worktree'
          && latest.riskLevel === 'R1'
          && latest.baseCommit !== null
          && store.listAssertions(latest.id).length === 0
        ) {
          store.addAssertion(latest.id, {
            kind: 'git_diff_matches',
            spec: { ref: latest.baseCommit, expect: 'changed' },
          })
        }
        // 13 §3.1 / 2026-12-11 实测：R1+ 且没有任何判据时，成功必须有执行证据。
        // 执行器报告工具调用次数为 0，说明模型只在答复里「说」做完了（声称写了
        // /tmp 下的文件，实际一次工具都没调，任务照样 succeeded）。执行器不报告
        // 次数（undefined）时不判定，避免把「不做统计的执行器」当成零证据。
        if (
          latest.riskLevel !== 'R0'
          && outcome.toolCalls === 0
          && store.listAssertions(latest.id).length === 0
        ) {
          throw new TaskError(
            'criteria-required',
            'no assertions and the executor reported no tool calls; refusing to call this succeeded',
          )
        }
        const verify = options.verify === undefined
          ? undefined
          : { ...options.verify, cwd: latest.worktreePath ?? options.verify.cwd }
        const verifyStartedAt = now()
        const verifySpan = `verify:${task.id}:${task.attempt}`
        noteTelemetry(telemetry, {
          event: 'verify.started',
          level: 'info',
          phase: 'verify',
          traceId: task.correlationId,
          spanId: verifySpan,
          parentSpanId: attemptSpanId(task.id, task.attempt),
          taskId: task.id,
          taskRef: task.taskRef ?? undefined,
          attempt: task.attempt,
          status: 'running',
        }, options.onError)
        let settledStatus: 'succeeded' | 'needs_review' = 'succeeded'
        try {
          const completed = await completeTask(store, task.id, {
            ...verify ?? {},
            summary: outcome.summary,
            ...outcome.evidenceLocator === undefined ? {} : { evidenceLocator: outcome.evidenceLocator },
            // docs/16 §12.270: a goal-miss signal keeps the work but refuses `succeeded`.
            ...outcome.needsReview === true ? { needsReview: true } : {},
          })
          if (completed.task.status === 'needs_review') settledStatus = 'needs_review'
        } catch (error) {
          noteTelemetry(telemetry, {
            event: 'verify.failed',
            level: 'error',
            phase: 'verify',
            traceId: task.correlationId,
            spanId: verifySpan,
            parentSpanId: attemptSpanId(task.id, task.attempt),
            taskId: task.id,
            taskRef: task.taskRef ?? undefined,
            attempt: task.attempt,
            status: 'failed',
            durationMs: Math.max(0, now().getTime() - verifyStartedAt.getTime()),
            error: {
              code: errorCodeOf(error) ?? 'verification-failed',
              message: messageOf(error),
            },
          }, options.onError)
          throw error
        }
        noteTelemetry(telemetry, {
          event: 'verify.succeeded',
          level: 'info',
          phase: 'verify',
          traceId: task.correlationId,
          spanId: verifySpan,
          parentSpanId: attemptSpanId(task.id, task.attempt),
          taskId: task.id,
          taskRef: task.taskRef ?? undefined,
          attempt: task.attempt,
          status: 'succeeded',
          durationMs: Math.max(0, now().getTime() - verifyStartedAt.getTime()),
          ...settledStatus === 'needs_review' ? { attrs: { needsReview: 'true' } } : {},
        }, options.onError)
        // Slice AS: the Verifier's verdict is what gates delivery, so artifacts
        // are reported only after `completeTask` succeeded.
        if (outcome.attachments !== undefined && outcome.attachments.length > 0) {
          try {
            options.onArtifacts?.({ taskId: task.id, attachments: outcome.attachments })
          } catch (error) {
            options.onError?.(error)
          }
        }
        // Slice AV: the change is accepted (kept), never auto-rolled back.
        // docs/16 §12.270: kept even when the terminal is `needs_review` — the
        // work exists, only the success claim is withheld.
        noteChange('keep', task, outcome.summary.slice(0, 500))
        finishAttemptTracking(task, {
          outcome: 'succeeded',
          summary: outcome.summary,
          usage: outcome.usage,
          terminalStatus: settledStatus,
        })
        return {
          taskId: task.id,
          outcome: settledStatus === 'needs_review' ? 'needs-review' : 'succeeded',
          failure: null,
          skipped: null,
          attempt: task.attempt,
          wakeAt: null,
        }
      } catch (error) {
        try {
          store.transition(task.id, {
            to: 'failed',
            summary: messageOf(error),
            reason: errorCodeOf(error) ?? 'verification-failed',
          })
        } catch (transitionError) {
          options.onError?.(transitionError)
        }
        noteChange('markFailed', task, messageOf(error))
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: 'unknown',
          errorCode: errorCodeOf(error) ?? 'verification-failed',
          summary: messageOf(error),
          usage: outcome.usage,
          terminalStatus: 'failed',
        })
        return {
          taskId: task.id,
          outcome: 'failed',
          failure: 'unknown',
          skipped: null,
          attempt: task.attempt,
          wakeAt: null,
        }
      }
    }

    const retryable = RETRYABLE_FAILURES.includes(outcome.failure)
    if (retryable && task.attempt < task.maxAttempts) {
      const delayMs = backoffFor(task.attempt)
      const requeued = store.requeueTask({
        taskId: task.id,
        owner,
        delayMs,
        reason: `${outcome.failure}: ${withWorkspaceNote(outcome.summary, workspaceNote)}`,
        now: now(),
      })
      finishAttemptTracking(task, {
        outcome: 'failed',
        failureKind: outcome.failure,
        errorCode: outcome.errorCode ?? outcome.failure,
        summary: outcome.summary,
        usage: outcome.usage,
      })
      return {
        taskId: task.id,
        outcome: 'retried',
        failure: outcome.failure,
        skipped: null,
        attempt: requeued.attempt,
        wakeAt: wakeAt ?? new Date(now().getTime() + delayMs).toISOString(),
      }
    }

    // Slice S-S（docs/34 §四 `task.retry-ask`）：可重试失败但预算耗尽，不再直接判死，
    // 而是停在 `waiting_input` 把「继续 / 停止」交给 owner —— 换一次决策，而不是把
    // 一次超时当终态回执；owner 回「继续」由 `steerTask` 重置 attempt 预算。
    // park 失败（任务已取消 / 已被别的 worker 接管）落到下面的 terminal failed 兜底。
    if (retryable) {
      try {
        store.parkForInput({
          taskId: task.id,
          question: withWorkspaceNote(retryAskQuestion(task, outcome), workspaceNote),
        })
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: 'retry_exhausted',
          errorCode: outcome.errorCode ?? outcome.failure,
          summary: outcome.summary,
          usage: outcome.usage,
          terminalStatus: 'waiting_input',
        })
        return {
          taskId: task.id,
          outcome: 'needs-input',
          failure: null,
          skipped: null,
          attempt: task.attempt,
          wakeAt: null,
        }
      } catch (parkError) {
        options.onError?.(parkError)
      }
    }

    store.transition(task.id, {
      to: 'failed',
      summary: withWorkspaceNote(outcome.summary, workspaceNote),
      reason: retryable
        ? `${outcome.failure}: attempts exhausted (${task.attempt}/${task.maxAttempts})`
        // 分类不出来时把真实退出码带上，否则 `unknown` 无法定位（docs/16 §12.264）。
        : outcome.failure === 'unknown'
          && typeof outcome.errorCode === 'string'
          && outcome.errorCode !== ''
          ? `unknown: ${outcome.errorCode}`
          : outcome.failure,
    })
    // Slice AV: terminal failure is the half-application signal; startup
    // recovery decides whether to roll this task's writes back.
    noteChange('markFailed', task, outcome.summary)
    finishAttemptTracking(task, {
      outcome: 'failed',
      failureKind: outcome.failure,
      errorCode: outcome.errorCode ?? outcome.failure,
      summary: outcome.summary,
      usage: outcome.usage,
      terminalStatus: 'failed',
    })
    return {
      taskId: task.id,
      outcome: 'failed',
      failure: outcome.failure,
      skipped: null,
      attempt: task.attempt,
      wakeAt: null,
    }
  }

  async function runOnce(): Promise<TaskRunReport> {
    recoverExpired()
    // Slice CC (M8): the daily gate runs before claiming, so blocked tasks stay
    // queued (and are picked up after midnight) instead of failing.
    if (dailyTokenBudget !== null) {
      const used = store.dailyUsage(localDay(now()))
      if (used.inputTokens + used.outputTokens >= dailyTokenBudget) {
        return {
          taskId: null,
          outcome: 'skipped',
          failure: null,
          skipped: 'budget',
          attempt: null,
          wakeAt: null,
        }
      }
    }
    const task = store.claimTask({
      owner,
      leaseMs,
      now: now(),
      ...options.maxBackgroundRunning === undefined
        ? {}
        : { maxBackgroundRunning: options.maxBackgroundRunning },
    })
    if (task === null) return idle()
    beginAttemptTracking(task)

    const stale = (): TaskRunReport => {
      finishAttemptTracking(task, { outcome: 'cancelled', failureKind: 'stale-lease' })
      return {
        taskId: task.id,
        outcome: 'skipped',
        failure: null,
        skipped: 'stale-lease',
        attempt: task.attempt,
        wakeAt: null,
      }
    }

    // 13 §3.4: R3 must snapshot first; a failure refuses execution, it never
    // means "do it anyway".
    let snapshotId: string | null = null
    if (task.riskLevel === 'R3') {
      if (snapshot === null) {
        store.transition(task.id, {
          to: 'failed',
          summary: 'R3 refused: no snapshot port configured',
          reason: 'snapshot-unavailable',
        })
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: 'snapshot-refused',
          errorCode: 'snapshot-unavailable',
          summary: 'R3 refused: no snapshot port configured',
          terminalStatus: 'failed',
        })
        return {
          taskId: task.id,
          outcome: 'failed',
          failure: 'unknown',
          skipped: 'snapshot-refused',
          attempt: task.attempt,
          wakeAt: null,
        }
      }
      try {
        const captured = await snapshot.capture(task)
        snapshotId = captured.snapshotId
        store.appendEvent(task.id, 'task.snapshot', {
          snapshotId: captured.snapshotId,
          baselineRef: captured.baselineRef ?? null,
        })
      } catch (error) {
        store.transition(task.id, {
          to: 'failed',
          summary: `snapshot failed: ${messageOf(error)}`,
          reason: 'snapshot-failed',
        })
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: 'snapshot-refused',
          errorCode: 'snapshot-failed',
          summary: `snapshot failed: ${messageOf(error)}`,
          terminalStatus: 'failed',
        })
        return {
          taskId: task.id,
          outcome: 'failed',
          failure: 'unknown',
          skipped: 'snapshot-refused',
          attempt: task.attempt,
          wakeAt: null,
        }
      }
    }

    // Slice Y: declared non-file resources are leased around this execution.
    // Contention parks the task without consuming an attempt (15 §10.4).
    const resourceTtlSec = options.resourceTtlSec ?? DEFAULT_RESOURCE_TTL_SEC
    const resourceRetryMs = options.resourceRetryMs ?? DEFAULT_RESOURCE_RETRY_MS
    let resources: string[] = []
    try {
      if (options.resourceLocks === true) resources = declaredResources(task.plan)
    } catch (error) {
      store.transition(task.id, {
        to: 'failed',
        summary: `resource lease failed: ${messageOf(error)}`,
        reason: 'resource-invalid',
      })
      finishAttemptTracking(task, {
        outcome: 'failed',
        failureKind: classify(error),
        errorCode: 'resource-invalid',
        summary: `resource lease failed: ${messageOf(error)}`,
        terminalStatus: 'failed',
      })
      return {
        taskId: task.id,
        outcome: 'failed',
        failure: classify(error),
        skipped: null,
        attempt: task.attempt,
        wakeAt: null,
      }
    }

    let lockIds: string[] = []
    let locksLost = false
    if (resources.length > 0) {
      let grant: AcquireResourceLocksResult
      try {
        grant = store.acquireResourceLocks({
          taskId: task.id,
          keys: resources,
          ttlSec: resourceTtlSec,
          owner,
          now: now(),
        })
      } catch (error) {
        store.transition(task.id, {
          to: 'failed',
          summary: `resource lease failed: ${messageOf(error)}`,
          reason: 'resource-invalid',
        })
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: classify(error),
          errorCode: 'resource-invalid',
          summary: `resource lease failed: ${messageOf(error)}`,
          terminalStatus: 'failed',
        })
        return {
          taskId: task.id,
          outcome: 'failed',
          failure: classify(error),
          skipped: null,
          attempt: task.attempt,
          wakeAt: null,
        }
      }
      if (grant.acquired.length === 0) {
        const deferred = store.deferTask({
          taskId: task.id,
          owner,
          delayMs: resourceRetryMs,
          reason: 'resource-conflict',
          blocking: grant.conflicts,
          now: now(),
        })
        finishAttemptTracking(task, { outcome: 'cancelled', failureKind: 'resource-conflict' })
        return {
          taskId: task.id,
          outcome: 'skipped',
          failure: null,
          skipped: 'resource-conflict',
          attempt: deferred.attempt,
          wakeAt: new Date(now().getTime() + resourceRetryMs).toISOString(),
        }
      }
      lockIds = grant.acquired.map((lock) => lock.id)
    }

    // One keep-alive covers both the task lease and its resource leases: losing
    // either must stop the executor (its heartbeat returns false).
    const keepAlive = (): boolean => {
      try {
        if (!store.renewLease({ taskId: task.id, owner, leaseMs, now: now() })) return false
        if (lockIds.length === 0) return true
        const beatLocks = store.heartbeatResourceLocks({
          lockIds,
          ttlSec: resourceTtlSec,
          now: now(),
        })
        if (beatLocks.extended !== lockIds.length) {
          locksLost = true
          return false
        }
        return true
      } catch (error) {
        // A throw here runs inside a timer: never let it reach the process.
        // "Cannot confirm the lease" is treated as lost, so the executor kills.
        options.onError?.(error)
        return false
      }
    }

    const beat = setInterval(() => {
      keepAlive()
    }, heartbeatMs)
    beat.unref?.()

    let outcome: ExecOutcome
    // Slice AP: a follow-up task only gets its own intent, so hand the executor
    // what the same thread already finished. Reading this is non-essential —
    // a failure here must not block the actual work.
    let threadContext: string | null = null
    try {
      threadContext = buildThreadContext(store.recentThreadResults(task.id, THREAD_CONTEXT_LIMIT))
    } catch (error) {
      options.onError?.(error)
    }

    // Slice AV: record the change before the first write can happen. A refused
    // ledger means "do not execute" — 做了但不记账 is exactly what half-applied
    // recovery cannot see. A retry re-uses the same row (`begin` is idempotent).
    if (changes !== null && (task.riskLevel === 'R2' || task.riskLevel === 'R3')) {
      const begun = changes.begin({
        taskId: task.id,
        kind: 'task',
        target: task.worktreePath ?? task.projectId ?? 'workspace',
        snapshotId,
      })
      if (!begun.ok) {
        try {
          store.transition(task.id, {
            to: 'failed',
            summary: `change ledger refused: ${begun.code ?? 'unknown'}`,
            reason: 'change-record-failed',
          })
        } catch (transitionError) {
          options.onError?.(transitionError)
        }
        try {
          store.releaseTaskResourceLocks(task.id)
        } catch (releaseError) {
          options.onError?.(releaseError)
        }
        finishAttemptTracking(task, {
          outcome: 'failed',
          failureKind: 'change-refused',
          errorCode: begun.code ?? 'change-record-failed',
          summary: `change ledger refused: ${begun.code ?? 'unknown'}`,
          terminalStatus: 'failed',
        })
        return {
          taskId: task.id,
          outcome: 'failed',
          failure: 'unknown',
          skipped: 'change-refused',
          attempt: task.attempt,
          wakeAt: null,
        }
      }
    }

    const controller = new AbortController()
    activeAttempts.set(task.id, controller)
    try {
      // Everything the executor does (including the tool calls it dispatches)
      // inherits this task id, so ④ can stamp pre-images (13 §3.4).
      outcome = await runWithTaskContext(
        { taskId: task.id, projectId: task.projectId, attempt: task.attempt, checkpointId: null },
        () => execute({ ...task, threadContext }, {
          attempt: task.attempt,
          heartbeat: keepAlive,
          signal: controller.signal,
        }),
      )
    } catch (error) {
      outcome = { status: 'failed', summary: messageOf(error), failure: classify(error) }
    } finally {
      clearInterval(beat)
      activeAttempts.delete(task.id)
    }

    // Another worker may have taken over while we ran; never overwrite it.
    // A cancelled/paused row has already had its lease cleared by the
    // transition, so that case is reported below instead of `stale-lease`.
    const latest = store.getTask(task.id)
    if (latest?.leaseOwner !== owner && latest?.status !== 'cancelled' && latest?.status !== 'paused') {
      // Owner steer (Slice AO) moved the row back to `queued` and cleared the
      // lease; the aborted attempt must release what it had leased too.
      try {
        store.releaseTaskResourceLocks(task.id)
      } catch (error) {
        options.onError?.(error)
      }
      return stale()
    }

    // T-D9：把本次 attempt 观察到的 dsh session id 记到 start_cursor，下一次
    // attempt（重试 / waiting_input 补充 / paused 续跑）才能用 `--session-id` 续跑。
    if (
      latest?.status === 'running'
      && latest.leaseOwner === owner
      && typeof outcome.sessionRef === 'string'
      && outcome.sessionRef.trim() !== ''
      && latest.startCursor !== outcome.sessionRef.trim()
    ) {
      try {
        store.recordStartCursor(task.id, outcome.sessionRef.trim(), now())
      } catch (error) {
        options.onError?.(error)
      }
    }

    // Owner "停止" / watchdog pause: the row already left `running`, so settling
    // now would attempt cancelled|paused → succeeded/failed. Release and skip.
    if (latest?.status === 'cancelled' || latest?.status === 'paused') {
      try {
        store.releaseTaskResourceLocks(task.id)
      } catch (error) {
        options.onError?.(error)
      }
      finishAttemptTracking(task, {
        outcome: 'cancelled',
        failureKind: latest.status,
        terminalStatus: latest.status,
      })
      return {
        taskId: task.id,
        outcome: 'skipped',
        failure: null,
        skipped: latest.status,
        attempt: task.attempt,
        wakeAt: null,
      }
    }

    // A lost resource lease means another task may own the port / DB / unit
    // now; the attempt must not be reported as success.
    if (locksLost) {
      outcome = { status: 'failed', summary: 'resource lease lost during execution', failure: 'conflict' }
    }

    // 15 §10.4: resource leases live with execution, not with the task row.
    // Released only after the Verifier has seen the outcome.
    const report = await settle(task, outcome, null)
    try {
      store.releaseTaskResourceLocks(task.id)
    } catch (error) {
      options.onError?.(error)
    }
    return report
  }

  return {
    owner,
    runOnce,
    recover: recoverExpired,
    cancel(taskId) {
      const controller = activeAttempts.get(taskId)
      if (controller === undefined) return false
      controller.abort()
      return true
    },
    start(startOptions) {
      if (timer !== null) return
      const intervalMs = startOptions?.intervalMs ?? 1_000
      timer = setInterval(() => {
        if (running) return
        running = true
        runOnce()
          .catch((error) => options.onError?.(error))
          .finally(() => {
            running = false
          })
      }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
