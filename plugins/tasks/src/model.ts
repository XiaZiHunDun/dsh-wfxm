/**
 * Task model (module ⑤, docs/15 §三 · docs/17 §八).
 *
 * Pure constants and validation helpers. The store owns persistence, the
 * machine owns transitions; both import from here so status names and the
 * allowed edges exist in exactly one place.
 */

import { randomBytes } from 'node:crypto'

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'paused'
  | 'succeeded'
  // F8（docs/16 §12.270）：进程正常退出但执行器自述“没做成”。它不是失败（可能部分完成，
  // 也不该重试），更不能算成功，所以单列一个终态等 owner 复核。
  | 'needs_review'
  | 'failed'
  | 'cancelled'

export type RiskLevel = 'R0' | 'R1' | 'R2' | 'R3'

/**
 * Slice CC (docs/23 §4.13 T-D2): owner-initiated work outranks background work.
 * There is no `urgent` level in v1 — only "a person is waiting" vs "nobody is".
 */
export type TaskPriority = 'human' | 'background'

/**
 * Slice CC (docs/23 §4.11 T-D1): the frozen receipt vocabulary. Only the
 * terminal subset (`ready` / `failed` / `dropped`) is written today; the
 * waiting/progress/blocked values are reserved for later slices.
 */
export type ReceiptOutcome =
  | 'progress'
  | 'waiting_input'
  | 'waiting_approval'
  | 'ready'
  /**
   * Slice (docs/16 §12.270): the attempt finished but a goal-miss signal says
   * the intent was not met. The task is terminal, yet this is NOT success.
   */
  | 'needs_review'
  | 'blocked'
  | 'failed'
  | 'dropped'

/** JSON value, matching the shape the host's tool schema inference produces. */
export type Json = string | number | boolean | null | Json[] | JsonObject

export interface JsonObject {
  [key: string]: Json
}

export type AssertionKind =
  | 'exit_code'
  | 'file_exists'
  | 'port_listening'
  | 'service_active'
  | 'unit_restarted'
  | 'http_status'
  | 'git_diff_matches'
  | 'page_contains'
  | 'mail_archived'
  | 'mail_sent'
  | 'mail_drafted'
  | 'calendar_event'
  | 'im_sent'

export type AssertionStatus = 'pending' | 'pass' | 'fail' | 'skipped'

/** Thread subscription relation (docs/15 §9.1, AR35–AR37). */
export type TaskThreadRelation = 'default_owner' | 'anchor'

/**
 * Slice S-G (docs/33 §4.8): how far a task may go on its own.
 * `explore` produces a plan; `diagnose` (Slice S-BE, G10) produces a root-cause
 * diagnosis. Neither may write until the owner confirms (executor gate, not a
 * prompt request).
 */
export type TaskMode = 'execute' | 'explore' | 'diagnose'

export type ThreadReleaseReason = 'handback' | 'stopped' | 'superseded' | 'failed'

export type TaskInputStatus = 'pending' | 'delivered' | 'read' | 'returned'

/** Event types written by ⑤. `task.completed` is the success terminal (15 §三). */
export type TaskEventType =
  | 'task.created'
  | 'task.adopted'
  | 'task.started'
  | 'task.resumed'
  | 'task.waiting_approval'
  | 'task.waiting_input'
  | 'task.input_requested'
  | 'task.paused'
  | 'task.retried'
  | 'task.deferred'
  | 'task.snapshot'
  | 'task.checkpoint'
  | 'task.rollback'
  /** docs/16 §12.273 (F15): a failed/stopped attempt undid its own writes. */
  | 'task.auto_rollback'
  | 'task.woken'
  | 'task.steered'
  /** T-D9: executor observed a dsh session id and stored it in `start_cursor`. */
  | 'task.cursor'
  | 'task.verified'
  | 'task.recovered'
  | 'task.merge'
  | 'task.receipt'
  | 'task.completed'
  /** docs/16 §12.270: settled with the work kept, but not a success. */
  | 'task.needs_review'
  | 'task.failed'
  | 'task.cancelled'

/** B4-b isolation unit. Decided when the task is created/claimed, never by the model. */
export type IsolationMode = 'serial' | 'worktree'
export type MergeState = 'none' | 'pending' | 'merged' | 'conflict' | 'abandoned'
export type PrepareState = 'none' | 'running' | 'done' | 'failed'

export interface Task {
  id: string
  projectId: string | null
  conversationId: string | null
  sessionId: string | null
  startCursor: string | null
  intent: string
  /**
   * The owner's own words before the front desk rewrote them. Persisted so the
   * executor can read paths/units that the rewrite dropped (`read_image`, write
   * assertions); null for tasks created without a source sentence.
   */
  sourceText?: string | null
  /**
   * Slice S-G: the range the owner confirmed with the front desk (3–5 phrases).
   * The executor prints it as a 【范围基线】 block so progress and receipts can
   * be checked against it; null = the request was specific enough.
   */
  scope?: string[] | null
  /** Slice S-G: `execute` (default) or `explore` (plan / read-only). */
  mode?: TaskMode
  /** Slice CH (O1): expert adapter chosen for this task; null = route at execution time. */
  expert?: string | null
  riskLevel: RiskLevel
  /** Slice CC: claim order — `human` before `background`. */
  priority: TaskPriority
  /**
   * L2: the level a human approved for this task; null/undefined means no
   * tool-level exemption. Written only by `resumeFromApproval` and cleared by
   * any intent change or new round.
   */
  approvedLevel?: RiskLevel | null
  status: TaskStatus
  plan: Json | null
  attempt: number
  maxAttempts: number
  leaseOwner: string | null
  leaseExpiresAt: string | null
  correlationId: string
  round: number
  /** Message that started the task; anchor fallback in `v_task_anchors`. */
  originMsgId: string | null
  /** Short unguessable routing hint (15 §9.2); never an authorization input. */
  taskRef: string | null
  /** P7-3: 由「做 #n」采纳的日报建议；普通对话任务为 null。 */
  suggestionId?: string | null
  /** B4-b: `serial` (workspace root) or `worktree` (one git worktree per task). */
  isolation: IsolationMode
  worktreePath: string | null
  baseCommit: string | null
  branch: string | null
  mergeState: MergeState
  prepareState: PrepareState
  preparedAt: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  /** Slice BK (I5): cumulative model usage across attempts; null = unrecorded. */
  inputTokens?: number | null
  outputTokens?: number | null
  costUsd?: number | null
}

export interface TaskEvent {
  id: string
  taskId: string
  seq: number
  type: TaskEventType
  payload: Json | null
  createdAt: string
}

export interface TaskAssertion {
  id: string
  taskId: string
  kind: AssertionKind
  /** Parameters only; `kind` lives in its own column. */
  spec: JsonObject
  status: AssertionStatus
  evidence: Json | null
  checkedAt: string | null
}

export interface Receipt {
  id: string
  taskId: string
  round: number | null
  /** Slice CC: frozen report semantics (ready / failed / dropped today). */
  outcome: ReceiptOutcome
  /** Slice CC: 1-based per-task delivery order (FR-T84). */
  seq: number
  summary: string
  evidenceLocator: string | null
  /** Slice CD (P1-3): compact locators behind this conclusion (max 5). */
  evidenceRefs: string[]
  externalMsgId: string | null
  deliveredAt: string | null
  createdAt: string
}

/**
 * Slice AP: a result already produced on the same thread. Only the fields the
 * executor needs to build context — which task, when, and what it reported.
 */
export interface ThreadResult {
  taskId: string
  taskRef: string | null
  finishedAt: string
  summary: string
}

/** One live or released subscription of a task to a thread (15 §9.1). */
export interface TaskThread {
  id: string
  taskId: string
  threadId: string
  relation: TaskThreadRelation
  anchorMsgId: string | null
  createdAt: string
  releasedAt: string | null
  releaseReason: ThreadReleaseReason | null
}

/** One inbound message queued for a task; the body is never copied (AR2). */
export interface TaskInput {
  id: string
  taskId: string
  inboxId: string
  round: number
  status: TaskInputStatus
  deliveredAt: string | null
  readAt: string | null
  errorCode: string | null
  createdAt: string
}

/**
 * One step boundary of a task (13 §3.4). Writes made while a checkpoint is open
 * carry its id in `file_preimages.checkpoint_id`, so a failed step can be undone
 * without rewinding the steps that already succeeded.
 */
export interface TaskCheckpoint {
  id: string
  taskId: string
  /** 1-based order inside the task. */
  seq: number
  label: string | null
  status: 'open' | 'committed' | 'aborted'
  createdAt: string
  closedAt: string | null
}

export interface ThreadOccupancy {
  defaultOwnerTaskId: string | null
  live: string[]
  wakeable: string[]
}

export type TaskErrorCode =
  | 'invalid-task'
  | 'invalid-transition'
  | 'invalid-assertion'
  | 'invalid-input'
  | 'not-found'
  | 'conflict'
  | 'criteria-required'
  | 'risk-not-allowed'
  | 'rollback-failed'
  | 'verification-failed'
  | 'verification-incomplete'
  | 'transient'
  | 'unknown'

export class TaskError extends Error {
  constructor(readonly code: TaskErrorCode, message: string) {
    super(message)
    this.name = 'TaskError'
  }
}

export const TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_input',
  'paused',
  'succeeded',
  'needs_review',
  'failed',
  'cancelled',
]

export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  'succeeded',
  'needs_review',
  'failed',
  'cancelled',
]

export const RISK_LEVELS: readonly RiskLevel[] = ['R0', 'R1', 'R2', 'R3']

export const TASK_PRIORITIES: readonly TaskPriority[] = ['human', 'background']

export const RECEIPT_OUTCOMES: readonly ReceiptOutcome[] = [
  'progress',
  'waiting_input',
  'waiting_approval',
  'ready',
  'needs_review',
  'blocked',
  'failed',
  'dropped',
]

export const ASSERTION_KINDS: readonly AssertionKind[] = [
  'exit_code',
  'file_exists',
  'port_listening',
  'service_active',
  'unit_restarted',
  'http_status',
  'git_diff_matches',
  'page_contains',
  'mail_archived',
  'mail_sent',
  'mail_drafted',
  'calendar_event',
  'im_sent',
]

/**
 * Allowed edges. Anything not listed is refused — the state machine is a
 * whitelist, not a blacklist (terminal states have no outgoing edge).
 *
 * `succeeded` still has no generic out-edge. The single controlled exception is
 * `wakeTask` (AR37): it re-queues a succeeded task (`round + 1`) only when the
 * task still holds a live thread subscription and the caller was re-verified.
 *
 * `waiting_approval → queued` is likewise a controlled out-edge, owned by
 * `resumeFromApproval` (Slice I): the worker only claims `queued`, so an
 * approval re-queues the task instead of forcing it into `running`.
 */
export const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ['running', 'cancelled'],
  // `running → queued` is the retry edge (13 §3.3): only transient port errors
  // may re-queue, and only while `attempt < max_attempts`.
  running: ['queued', 'waiting_approval', 'waiting_input', 'paused', 'succeeded', 'needs_review', 'failed', 'cancelled'],
  waiting_approval: ['running', 'paused', 'failed', 'cancelled'],
  // `waiting_input → queued` is the owner's answer edge (Slice AR): only
  // `steerTask` may take it, so the worker can re-claim after a supplement.
  waiting_input: ['running', 'queued', 'paused', 'failed', 'cancelled'],
  // `paused → queued` is the owner resume edge (B3 v2): `resumeTask` re-queues
  // a watchdog-paused task so the worker can claim it from the top.
  paused: ['running', 'queued', 'failed', 'cancelled'],
  succeeded: [],
  needs_review: [],
  failed: [],
  cancelled: [],
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/** R2+ needs executable success criteria (13 §3.1, 17 §8.7). */
export function requiresCriteria(riskLevel: RiskLevel): boolean {
  return riskLevel === 'R2' || riskLevel === 'R3'
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!TASK_STATUSES.includes(to)) {
    throw new TaskError('invalid-transition', `unknown status ${JSON.stringify(to)}`)
  }
  if (isTerminal(from)) {
    throw new TaskError('invalid-transition', `${from} is terminal; no transition to ${to}`)
  }
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new TaskError(
      'invalid-transition',
      `cannot move from ${from} to ${to}; allowed: ${ALLOWED_TRANSITIONS[from].join(' / ') || 'none'}`,
    )
  }
}

/**
 * `merge_state` edges (15 §10.5). Unlike task status this is a separate,
 * post-terminal dimension: a succeeded task is only "branch ready", and a
 * failed merge must not silently overwrite or disappear.
 */
export const ALLOWED_MERGE_TRANSITIONS: Record<MergeState, readonly MergeState[]> = {
  none: ['pending', 'abandoned'],
  // `pending → none` is not progress: it reverts an attempt that git refused to
  // start (dirty index, unrelated histories, missing identity, …). Without it
  // the failure path made an illegal transition and hid the git error.
  pending: ['merged', 'conflict', 'abandoned', 'none'],
  conflict: ['pending', 'abandoned'],
  merged: [],
  abandoned: [],
}

export function assertMergeTransition(from: MergeState, to: MergeState): void {
  if (from === to) return
  if (!ALLOWED_MERGE_TRANSITIONS[from].includes(to)) {
    throw new TaskError(
      'invalid-task',
      `cannot move merge_state from ${from} to ${to}; allowed: ${ALLOWED_MERGE_TRANSITIONS[from].join(' / ') || 'none'}`,
    )
  }
}

export function eventTypeFor(from: TaskStatus, to: TaskStatus): TaskEventType {
  if (to === 'running') return from === 'queued' ? 'task.started' : 'task.resumed'
  if (to === 'queued') return 'task.retried'
  if (to === 'succeeded') return 'task.completed'
  if (to === 'needs_review') return 'task.needs_review'
  if (to === 'failed') return 'task.failed'
  if (to === 'cancelled') return 'task.cancelled'
  if (to === 'waiting_approval') return 'task.waiting_approval'
  if (to === 'waiting_input') return 'task.waiting_input'
  return 'task.paused'
}

/** UUIDv7 (time-ordered) without pulling another dependency. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16)
  const ts = BigInt(now)
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
