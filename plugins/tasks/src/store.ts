/**
 * `tasks` / `task_events` / `task_assertions` / `receipts` store.
 *
 * Single writer is module ⑤ (docs/15 §三 / §四). `outbox` is NOT here: from v2
 * it belongs to module ①, and ⑤ only writes a receipt plus a
 * `task.completed` event (docs/15 §三).
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'
import {
  RECEIPT_OUTCOMES,
  TaskError,
  assertMergeTransition,
  assertTransition,
  eventTypeFor,
  isTerminal,
  uuidv7,
  type AssertionKind,
  type AssertionStatus,
  type IsolationMode,
  type Json,
  type JsonObject,
  type MergeState,
  type PrepareState,
  type Receipt,
  type ReceiptOutcome,
  type RiskLevel,
  type Task,
  type TaskAssertion,
  type TaskCheckpoint,
  type TaskEvent,
  type TaskEventType,
  type TaskInput,
  type TaskMode,
  type TaskInputStatus,
  type TaskPriority,
  type TaskStatus,
  type TaskThread,
  type TaskThreadRelation,
  type ThreadOccupancy,
  type ThreadReleaseReason,
  type ThreadResult,
} from './model.js'
import type { PreparedAssertion } from './assertions.js'
import { MAX_RESOURCE_TTL_SEC, declaredResources, normalizeResourceKeys } from './resource-locks.js'

const MIGRATION_MODULE = 'tasks'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

/**
 * Slice CC (T-D2): after this long, a background task is treated as if it were
 * a person waiting. With the single resident worker this is the anti-starvation
 * guard, not a second scheduling tier.
 */
export const BACKGROUND_STARVATION_MS = 10 * 60_000

/** Slice BK (I5): one attempt's observed usage, accumulated per task. */
export interface TaskUsage {
  inputTokens: number
  outputTokens: number
  /** Slice S-BM: null when the model has no catalog price (not free). */
  costUsd: number | null
}

export interface CreateTaskInput {
  intent: string
  /** Slice CI: the owner's sentence before the model rewrote it (docs/15 §五). */
  sourceText?: string | null
  /** Slice S-G: confirmed range baseline (3–5 phrases); null = not needed. */
  scope?: readonly string[] | null
  /** Slice S-G: `explore` / `diagnose` never write until the owner confirms. */
  mode?: TaskMode
  riskLevel: RiskLevel
  /**
   * Slice CC: claim order. Owner-initiated work (the default) beats background
   * work; a background task older than `BACKGROUND_STARVATION_MS` is promoted so
   * a steady stream of human messages cannot starve it.
   */
  priority?: TaskPriority
  /**
   * Slice BX: create the task parked (`waiting_approval`) until the front desk's
   * host adopts it. Without this the worker can claim a tool-created task
   * before `adoptTask` stamps provenance, which makes adoption fail and creates
   * a duplicate task.
   */
  holdReason?: string
  /** Slice CH (O1): explicit expert from `/expert <name>`; omitted = route later. */
  expert?: string | null
  projectId?: string | null
  conversationId?: string | null
  sessionId?: string | null
  startCursor?: string | null
  originMsgId?: string | null
  plan?: Json
  maxAttempts?: number
  round?: number
  correlationId?: string
  /** P7-3: 采纳的日报建议 id；写进 tasks.suggestion_id。 */
  suggestionId?: string | null
}

/**
 * Slice BV: a task created by the front desk's `task_submit` tool carries the
 * model's intent but not the inbox provenance. The host adopts it after the
 * turn, stamping origin/correlation/project and the deterministic risk plan.
 */
export interface AdoptTaskInput {
  originMsgId: string
  correlationId: string
  projectId?: string | null
  conversationId?: string | null
  riskLevel?: RiskLevel
  round?: number
}

export type SuggestionStatus = 'pending' | 'accepted' | 'ignored'
export interface SuggestionItem {
  action: string
  evidence: string
  risk: 'R1' | 'R2'
}

export interface SuggestionRecord extends SuggestionItem {
  id: string
  digestDay: string
  ordinal: number
  status: SuggestionStatus
  taskId: string | null
  createdAt: string
  decidedAt: string | null
}

export interface RecordSuggestionsInput {
  day: string
  items: readonly SuggestionItem[]
  now?: string
}

export interface ListSuggestionsOptions {
  status?: SuggestionStatus
  limit?: number
}

/** 建议采纳率的统计窗口（按 `created_at` 落在 [from, to)）。 */
export interface SuggestionWindow {
  from: Date
  to: Date
}

export interface SuggestionStats {
  total: number
  accepted: number
  ignored: number
  pending: number
}

export interface TransitionInput {
  to: TaskStatus
  /** Required for terminal transitions: the receipt the owner will see. */
  summary?: string
  evidenceLocator?: string | null
  reason?: string
}

export interface TaskFilter {
  status?: TaskStatus
  projectId?: string
  limit?: number
}

/** A receipt together with the live thread it should be announced in. */
export interface PendingReceipt extends Receipt {
  threadId: string | null
  /** L4: task metadata the chat copy needs (号 + 终态). */
  taskRef: string | null
  status: TaskStatus
}

/** `TaskSubscriptionApi.bind` (15 §9.6). */
export interface BindThreadInput {
  taskId: string
  threadId: string
  relation: TaskThreadRelation
  anchorMsgId?: string | null
}

/** `TaskSubscriptionApi.release` (15 §9.6). */
export interface ReleaseThreadInput {
  taskId: string
  threadId: string
  reason: ThreadReleaseReason
}

/** `TaskInputApi.enqueue` (15 §9.6): `round` is taken from `tasks.round`. */
export interface EnqueueInputInput {
  taskId: string
  inboxId: string
}

/**
 * AR37 wake: re-queue a `succeeded` task that still owns a live thread.
 * The caller must already have re-verified the actor (③), and `task_ref` is
 * never an authorization input — this only enforces the state precondition.
 */
export interface WakeTaskInput {
  taskId: string
  /** Human-readable cause, kept in `task_events`. */
  reason?: string
}

/** Owner supplement already enqueued as a `task_inputs` row. */
export interface SteerTaskInput {
  taskId: string
  inputId: string
  /** Plain text of the supplement, already redacted by ①. */
  text: string
}

/** Slice AR: the executor stopped because a key fact was missing. */
export interface ParkForInputInput {
  taskId: string
  /** The question shown to the owner; stored in `task_events`, never in `tasks`. */
  question: string
}

/**
 * `rerun`: the running attempt was interrupted and the task re-queued;
 * `merged`: the task had not started, so the supplement joined its intent;
 * `recorded`: the task is parked (`waiting_*`), the supplement applies when it
 * resumes.
 */
export interface SteerTaskResult {
  task: Task
  applied: 'rerun' | 'merged' | 'recorded'
}

/** Approval gate (Slice I): park a task before the worker can lease it. */
export interface HoldTaskInput {
  taskId: string
  reason?: string
}

export interface ResumeFromApprovalInput {
  taskId: string
  approvalId: string
  /**
   * L2: the level the approval card was issued for. Only an R2/R3 level equal
   * to the task's own risk becomes a grant; anything else resumes ungranted.
   */
  approvedLevel?: RiskLevel | null
  actorId?: string
  now?: Date
}

/**
 * A second resume is a no-op, not an error: clicking "approve" twice must not
 * look like a failure, and must never re-queue a task that already moved on.
 */
export interface ResumeFromApprovalResult {
  resumed: boolean
  task: Task | null
  reason?: 'not-found' | 'not-waiting'
}

/**
 * Lifecycle audit (L0): the structural invariants that make "no zombie task"
 * checkable instead of assumed. Every finding is read-only evidence.
 */
export type LifecycleFindingKind =
  | 'running-without-lease'
  | 'expired-lease'
  | 'stuck-queued'
  | 'event-seq-gap'
  | 'terminal-without-receipt'

export interface LifecycleFinding {
  kind: LifecycleFindingKind
  taskId: string
  detail: string
}

export interface LifecycleAudit {
  checkedAt: string
  findings: LifecycleFinding[]
  counts: Record<LifecycleFindingKind, number>
}

export interface AgentRagOutboxRow {
  id: string
  taskId: string
  payloadJson: string
  attempts: number
  nextAttemptAt: string
  deliveredAt: string | null
  lastError: string | null
  createdAt: string
}

export interface SubmitTaskInput extends CreateTaskInput {
  /** Template assertions created in the same transaction as the task. */
  assertions?: readonly PreparedAssertion[]
  /** Owner thread binding created in the same transaction as the task. */
  thread: {
    threadId: string
    anchorMsgId?: string | null
  }
}

export interface SubmitTaskResult {
  task: Task
  created: boolean
}

export interface TaskStore {
  createTask(input: CreateTaskInput): Task
  /**
   * T-D7: create task + template assertions + default_owner thread binding in
   * one immediate transaction. Duplicate `originMsgId` returns the existing
   * task without adding assertions or bindings again.
   */
  submitTask(input: SubmitTaskInput): SubmitTaskResult
  /**
   * Slice BV: stamp inbox provenance on a `queued` task created by the front
   * desk's `task_submit` tool. Idempotent; refuses terminal/running tasks.
   */
  adoptTask(taskId: string, input: AdoptTaskInput): Task
  getTask(id: string): Task | null
  listTasks(filter?: TaskFilter): Task[]
  /**
   * P7-3: 把当天的建议落库并返回要展示的条目。
   * 已 accepted/ignored 的同内容建议不再返回（日报不重复刷屏）。
   */
  recordSuggestions(input: RecordSuggestionsInput): SuggestionRecord[]
  /** 按稳定 id / 唯一前缀 / 最新日报的序号（#1）解析建议。 */
  resolveSuggestion(ref: string): SuggestionRecord | null
  acceptSuggestion(id: string, taskId: string): SuggestionRecord | null
  ignoreSuggestion(id: string): SuggestionRecord | null
  listSuggestions(options?: ListSuggestionsOptions): SuggestionRecord[]
  /** §六 第 3 条：窗口内建议的采纳率统计（按 created_at）。 */
  countSuggestions(input: SuggestionWindow): SuggestionStats
  /**
   * Read-only health check for the task lifecycle: no lease-less `running`, no
   * unclaimable `queued`, no event seq gap, no terminal row without a receipt.
   * Never writes; callers decide whether to warn or alert.
   */
  auditLifecycle(input?: { now?: Date; limit?: number }): LifecycleAudit
  /** Slice BK (I5): add one attempt's usage; safe to call on every settle path. */
  recordUsage(taskId: string, usage: TaskUsage, at?: Date): void
  /** Slice CC (M8): tokens/cost accumulated on one local calendar day. */
  dailyUsage(day: string): TaskUsage
  transition(taskId: string, input: TransitionInput): Task
  /** 跨助手记忆上报队列（15 §十七）：终态入队，后台投递 agent-rag。 */
  projectRoot(projectId: string | null): string | null
  pendingAgentRagReports(input?: { now?: Date; limit?: number }): AgentRagOutboxRow[]
  markAgentRagReportDelivered(id: string, at?: Date): void
  retryAgentRagReport(input: { id: string; error: string; nextAttemptAt: string }): void
  addAssertion(taskId: string, assertion: PreparedAssertion): TaskAssertion
  listAssertions(taskId: string): TaskAssertion[]
  setAssertionResult(
    assertionId: string,
    result: { status: AssertionStatus; evidence: Json | null; checkedAt: string },
  ): TaskAssertion
  appendEvent(taskId: string, type: TaskEventType, payload?: Json): TaskEvent
  /** T-D9: persist the executor's dsh session cursor for later attempts. */
  recordStartCursor(taskId: string, cursor: string, at?: Date): Task
  listEvents(taskId: string, limit?: number): TaskEvent[]
  /** Latest event by seq; `null` before the first append (Slice R stall check). */
  latestEvent(taskId: string): TaskEvent | null
  /**
   * T-D11: why the task last entered `paused` — the `reason` on its newest
   * `task.paused` event. `null` when no pause event carries one, so the caller
   * can tell "paused for an operational reason" from "no evidence".
   */
  pauseReason(taskId: string): string | null
  writeReceipt(input: {
    taskId: string
    outcome: ReceiptOutcome
    summary: string
    evidenceLocator?: string | null
    evidenceRefs?: readonly string[]
    round?: number | null
    externalMsgId?: string | null
    /**
     * T-D12: non-terminal receipts already surfaced by another path (approval
     * card / progress notice) set this so the receipt relay does not re-send.
     */
    deliveredAt?: string | null
  }): Receipt
  listReceipts(taskId: string): Receipt[]

  /**
   * Receipt closure with ① (15 §9.6): undelivered receipts plus the thread to
   * announce them in (default owner first, then the latest live anchor).
   */
  pendingReceipts(limit?: number): PendingReceipt[]
  /** ① after a successful send; idempotent on an already delivered receipt. */
  markReceiptDelivered(id: string, externalMsgId: string): Receipt

  /** `TaskSubscriptionApi` — writes `task_threads` (⑤ is the only writer). */
  bindThread(input: BindThreadInput): TaskThread
  releaseThread(input: ReleaseThreadInput): TaskThread[]
  occupancy(threadId: string): ThreadOccupancy
  listTaskThreads(filter?: { taskId?: string; threadId?: string; liveOnly?: boolean }): TaskThread[]

  /**
   * Slice AP: receipts of earlier succeeded tasks on the same thread(s) as
   * `taskId`, newest first. Stays inside ⑤ (no ① tables); the worker turns the
   * rows into the executor's context so follow-up work does not repeat what
   * the thread already completed.
   */
  recentThreadResults(taskId: string, limit?: number): ThreadResult[]

  /** `TaskInputApi` — writes `task_inputs`. */
  enqueueInput(input: EnqueueInputInput): TaskInput
  pendingInputs(taskId: string): TaskInput[]
  markInputDelivered(id: string): TaskInput
  markInputRead(id: string): TaskInput

  /**
   * AR37 wake: `succeeded → queued` with `round + 1`, clearing attempt and the
   * lease. Requires a live thread subscription (otherwise there is nobody to
   * wake into). This is the only out-edge of a terminal status; it is not part
   * of `ALLOWED_TRANSITIONS`.
   */
  wakeTask(input: WakeTaskInput): Task

  /**
   * Approval gate (Slice I): `queued → waiting_approval`, so the worker (which
   * only claims `queued`) cannot start an R2/R3 task before a human decides.
   * Throws `conflict` when the task already left `queued`.
   */
  holdForApproval(input: HoldTaskInput): Task
  /**
   * Slice AR: a running attempt found it needs information the owner has not
   * provided. `running → waiting_input` (lease cleared) plus a
   * `task.input_requested` event carrying the question. The host relays it and
   * the owner's reply steers the task back to `queued`.
   */
  parkForInput(input: ParkForInputInput): Task
  /**
   * Approval granted: `waiting_approval → queued`, lease cleared, so the next
   * worker tick picks it up. A second call is a no-op (`resumed: false`).
   */
  resumeFromApproval(input: ResumeFromApprovalInput): ResumeFromApprovalResult

  /**
   * B3 v2 owner "继续" on a watchdog-paused task: `paused → queued`, lease and
   * wake time cleared, `attempt` reset so the re-run gets a fresh budget.
   * Throws `invalid-transition` unless the row is currently `paused`.
   */
  resumeTask(taskId: string): Task

  /**
   * Slice AO: apply an owner supplement to a live task instead of dropping it
   * into `task_inputs` forever. `running`/`paused` → queued with the supplement
   * appended to the intent and a fresh budget (the caller aborts the child);
   * `queued`/`waiting_*` only rewrite the intent. The input row moves to
   * `delivered`, and `claimTask` later marks it `read`.
   */
  steerTask(input: SteerTaskInput): SteerTaskResult

  /**
   * Worker lease API (13 §3.3). `claimTask` is the only way a task enters
   * `running`: it picks the oldest wakeable `queued` row (or `input.taskId`),
   * takes the lease and increments `attempt` in one transaction. `transition`
   * refuses `running` outright, so no second entry exists.
   */
  claimTask(input: ClaimTaskInput): Task | null
  /** Extends the lease; false when the lease was lost (another worker owns it). */
  renewLease(input: RenewLeaseInput): boolean
  /** Running → queued with a wake-up time; only for transient failures. */
  requeueTask(input: RequeueTaskInput): Task
  /**
   * Running → queued without consuming an attempt (B4-b Phase 3). Used when a
   * declared resource is held by another task: contention must park the task,
   * not burn its retry budget (11 §14.6).
   */
  deferTask(input: DeferTaskInput): Task
  /**
   * Reclaims tasks whose lease expired without a heartbeat, plus legacy
   * `running` rows that carry no lease at all. Attempts left → queued (no
   * backoff: the worker died, it never reported a port error). Out of
   * attempts → failed with a receipt, so it is never silently stuck.
   */
  recoverExpiredLeases(input?: { now?: Date; limit?: number }): {
    requeued: string[]
    failed: string[]
  }

  /** Step boundaries (13 §3.4): one open checkpoint per step, then commit/abort. */
  beginCheckpoint(input: BeginCheckpointInput): TaskCheckpoint
  getCheckpoint(id: string): TaskCheckpoint | null
  listCheckpoints(taskId: string): TaskCheckpoint[]
  /** open → committed / aborted; a second close is a `conflict`. */
  closeCheckpoint(id: string, status: 'committed' | 'aborted'): TaskCheckpoint

  /**
   * B4-b isolation fields (15 §十): only ⑤ writes them. `worktree` requires the
   * path/base/branch triple; a partial patch is rejected instead of guessed.
   */
  setIsolation(taskId: string, patch: IsolationPatch): Task

  /**
   * B4-b Phase 3 resource leases (15 §10.4). Keys are normalised inside the
   * store; the transaction is all-or-nothing and contention returns the live
   * holders instead of throwing (the caller parks the task).
   */
  acquireResourceLocks(input: AcquireResourceLocksInput): AcquireResourceLocksResult
  /** Extends live leases; expired rows are released first and reported as lost. */
  heartbeatResourceLocks(input: HeartbeatResourceLocksInput): HeartbeatResourceLocksResult
  /** Idempotent release of explicit ids; already released ids are ignored. */
  releaseResourceLocks(lockIds: readonly string[], at?: Date): number
  /** Lifecycle tie-in: release every lease still held by a task. */
  releaseTaskResourceLocks(taskId: string, at?: Date): number
  listResourceLocks(filter?: ResourceLockFilter): ResourceLock[]

  close(): void
}

export interface DeferTaskInput {
  taskId: string
  owner: string
  delayMs: number
  reason: string
  /** Live holders that blocked the lease (audit only). */
  blocking?: ResourceLockConflict[]
  now?: Date
}

export interface ResourceLock {
  id: string
  resourceKey: string
  taskId: string
  leaseOwner: string | null
  leaseExpiresAt: string
  createdAt: string
  releasedAt: string | null
}

export interface ResourceLockConflict {
  key: string
  taskId: string
  leaseExpiresAt: string
}

export interface AcquireResourceLocksInput {
  taskId: string
  keys: readonly string[]
  ttlSec: number
  owner?: string | null
  now?: Date
}

export interface AcquireResourceLocksResult {
  acquired: ResourceLock[]
  conflicts: ResourceLockConflict[]
  expiresAt: string
}

export interface HeartbeatResourceLocksInput {
  lockIds: readonly string[]
  ttlSec: number
  now?: Date
}

export interface HeartbeatResourceLocksResult {
  extended: number
  liveIds: string[]
  expiresAt: string
}

export interface ResourceLockFilter {
  taskId?: string
  includeReleased?: boolean
  now?: Date
}

export interface IsolationPatch {
  isolation?: IsolationMode
  worktreePath?: string | null
  baseCommit?: string | null
  branch?: string | null
  mergeState?: MergeState
  prepareState?: PrepareState
  preparedAt?: string | null
}

export interface BeginCheckpointInput {
  taskId: string
  label?: string | null
}

export interface ClaimTaskInput {
  owner: string
  leaseMs: number
  /**
   * Claim exactly this queued row. Absent keeps the batch semantics (oldest
   * wakeable task first). Either way `claimTask` is the only way into `running`.
   */
  taskId?: string
  /**
   * T-D10: when set, a `background` task is not claimed while this many
   * background tasks are already running. Hosts with N workers pass N-1 so one
   * slot stays reserved for owner-initiated (`human`) work.
   */
  maxBackgroundRunning?: number
  now?: Date
}

export interface RenewLeaseInput {
  taskId: string
  owner: string
  leaseMs: number
  now?: Date
}

export interface RequeueTaskInput {
  taskId: string
  owner: string
  delayMs: number
  /** Human-readable cause, kept in `task_events`. */
  reason?: string
  now?: Date
}

interface TaskRow {
  id: string
  project_id: string | null
  conversation_id: string | null
  session_id: string | null
  start_cursor: string | null
  intent: string
  source_text: string | null
  scope_json: string | null
  mode: string | null
  expert: string | null
  risk_level: RiskLevel
  priority: TaskPriority
  approved_level: RiskLevel | null
  status: TaskStatus
  plan_json: string | null
  attempt: number
  max_attempts: number
  lease_owner: string | null
  lease_expires_at: string | null
  correlation_id: string
  round: number
  origin_msg_id: string | null
  task_ref: string | null
  suggestion_id: string | null
  next_attempt_at: string | null
  isolation: IsolationMode
  worktree_path: string | null
  base_commit: string | null
  branch: string | null
  merge_state: MergeState
  prepare_state: PrepareState
  prepared_at: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: number | null
}

interface SuggestionRow {
  id: string
  fingerprint: string
  digest_day: string
  ordinal: number
  action: string
  evidence: string
  risk: 'R1' | 'R2'
  status: SuggestionStatus
  task_id: string | null
  created_at: string
  decided_at: string | null
}

interface EventRow {  id: string
  task_id: string
  seq: number
  type: TaskEventType
  payload_json: string | null
  created_at: string
}

interface AssertionRow {
  id: string
  task_id: string
  kind: AssertionKind
  spec_json: string
  status: AssertionStatus
  evidence_json: string | null
  checked_at: string | null
}

interface ReceiptRow {
  id: string
  task_id: string
  round: number | null
  outcome: ReceiptOutcome
  seq: number
  summary: string
  evidence_locator: string | null
  evidence_refs: string | null
  external_msg_id: string | null
  delivered_at: string | null
  created_at: string
}

interface PendingReceiptRow extends ReceiptRow {
  thread_id: string | null
  /** L4: joined from `tasks`, so ① can say which task and in which terminal state. */
  task_ref: string | null
  status: TaskStatus
}

/** Slice AP: one finished task of the same thread, joined with its receipt. */
interface ThreadResultRow {
  task_id: string
  task_ref: string | null
  finished_at: string
  summary: string
}

interface TaskThreadRow {
  id: string
  task_id: string
  thread_id: string
  relation: TaskThreadRelation
  anchor_msg_id: string | null
  created_at: string
  released_at: string | null
  release_reason: ThreadReleaseReason | null
}

interface TaskInputRow {
  id: string
  task_id: string
  inbox_id: string
  round: number
  status: TaskInputStatus
  delivered_at: string | null
  read_at: string | null
  error_code: string | null
  created_at: string
}

interface OccupancyRow {
  task_id: string
  status: TaskStatus
  relation: TaskThreadRelation
}

interface CheckpointRow {
  id: string
  task_id: string
  seq: number
  label: string | null
  status: 'open' | 'committed' | 'aborted'
  created_at: string
  closed_at: string | null
}

interface ResourceLockRow {
  id: string
  resource_key: string
  task_id: string
  lease_owner: string | null
  lease_expires_at: string
  created_at: string
  released_at: string | null
}

function parseJson(raw: string | null): Json | null {
  return raw === null ? null : JSON.parse(raw) as Json
}

/** Slice CD (P1-3): evidence refs are a JSON string array; bad rows degrade. */
function parseEvidenceRefs(raw: string | null): string[] {
  if (raw === null || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** Slice S-G: `scope_json` is a JSON array of phrases; anything else is null. */
function parseScopeJson(value: string | null): string[] | null {
  if (value === null || value === '') return null
  const parsed = parseJson(value)
  if (!Array.isArray(parsed)) return null
  const items = parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return items.length === 0 ? null : items
}

function normalizeScopeInput(scope: readonly string[] | null | undefined): string[] | null {
  if (scope === null || scope === undefined) return null
  const items = scope.map((item) => item.trim()).filter((item) => item !== '')
  return items.length === 0 ? null : items
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    sessionId: row.session_id,
    startCursor: row.start_cursor,
    intent: row.intent,
    sourceText: row.source_text,
    scope: parseScopeJson(row.scope_json),
    mode: row.mode === 'explore' || row.mode === 'diagnose' ? row.mode : 'execute',
    expert: row.expert,
    riskLevel: row.risk_level,
    priority: row.priority,
    approvedLevel: row.approved_level,
    status: row.status,
    plan: parseJson(row.plan_json),
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    correlationId: row.correlation_id,
    round: row.round,
    originMsgId: row.origin_msg_id,
    taskRef: row.task_ref,
    suggestionId: row.suggestion_id,
    isolation: row.isolation,
    worktreePath: row.worktree_path,
    baseCommit: row.base_commit,
    branch: row.branch,
    mergeState: row.merge_state,
    prepareState: row.prepare_state,
    preparedAt: row.prepared_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
  }
}

function toSuggestion(row: SuggestionRow): SuggestionRecord {
  return {
    id: row.id,
    digestDay: row.digest_day,
    ordinal: row.ordinal,
    action: row.action,
    evidence: row.evidence,
    risk: row.risk,
    status: row.status,
    taskId: row.task_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  }
}

function toEvent(row: EventRow): TaskEvent {
  return {
    id: row.id,
    taskId: row.task_id,
    seq: row.seq,
    type: row.type,
    payload: parseJson(row.payload_json),
    createdAt: row.created_at,
  }
}

function toAssertion(row: AssertionRow): TaskAssertion {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    spec: JSON.parse(row.spec_json) as JsonObject,
    status: row.status,
    evidence: parseJson(row.evidence_json),
    checkedAt: row.checked_at,
  }
}

function toReceipt(row: ReceiptRow): Receipt {
  return {
    id: row.id,
    taskId: row.task_id,
    round: row.round,
    outcome: row.outcome,
    seq: row.seq,
    summary: row.summary,
    evidenceLocator: row.evidence_locator,
    evidenceRefs: parseEvidenceRefs(row.evidence_refs),
    externalMsgId: row.external_msg_id,
    deliveredAt: row.delivered_at,
    createdAt: row.created_at,
  }
}

function toTaskThread(row: TaskThreadRow): TaskThread {
  return {
    id: row.id,
    taskId: row.task_id,
    threadId: row.thread_id,
    relation: row.relation,
    anchorMsgId: row.anchor_msg_id,
    createdAt: row.created_at,
    releasedAt: row.released_at,
    releaseReason: row.release_reason,
  }
}

function toCheckpoint(row: CheckpointRow): TaskCheckpoint {
  return {
    id: row.id,
    taskId: row.task_id,
    seq: row.seq,
    label: row.label,
    status: row.status,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  }
}

function toTaskInput(row: TaskInputRow): TaskInput {
  return {
    id: row.id,
    taskId: row.task_id,
    inboxId: row.inbox_id,
    round: row.round,
    status: row.status,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    errorCode: row.error_code,
    createdAt: row.created_at,
  }
}

function toResourceLock(row: ResourceLockRow): ResourceLock {
  return {
    id: row.id,
    resourceKey: row.resource_key,
    taskId: row.task_id,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    releasedAt: row.released_at,
  }
}

/** Slice CC (M8): local calendar day used by the daily usage rollup. */
function localDay(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${at.getFullYear()}-${month}-${day}`
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/.test(error.message)
}

function isOriginMsgIdUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: (?:tasks\.)?origin_msg_id/.test(error.message)
}

function migrate(db: Database): void {
  runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
}

function optionalText(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new TaskError('invalid-task', `${field} must be a string`)
  return value
}

function requiredText(value: string | null | undefined, field: string): string {
  const text = optionalText(value, field)
  if (text === null) throw new TaskError('invalid-input', `${field} must not be empty`)
  return text
}

function checkLockTtl(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_RESOURCE_TTL_SEC) {
    throw new TaskError('invalid-input', `ttlSec must be an integer within 1..${MAX_RESOURCE_TTL_SEC}`)
  }
  return value
}

function checkLockIds(ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new TaskError('invalid-input', 'lockIds must not be empty')
  }
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') {
      throw new TaskError('invalid-input', 'lockIds must be non-empty strings')
    }
  }
  return [...ids]
}

/** Short, unguessable routing hint (15 §9.2); no 0/1/i/l/o to avoid misreads. */
const TASK_REF_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'

function generateTaskRef(): string {
  const bytes = randomBytes(10)
  let ref = ''
  for (const byte of bytes) ref += TASK_REF_ALPHABET[byte % TASK_REF_ALPHABET.length]
  return ref
}

export interface TaskStoreOptions {
  /** Queue a terminal task for the cross-assistant report (15 §十七). */
  agentRagReport?: boolean
}

/**
 * Slice CC (T-D4): the readable half of a crash-recovery note. The event keeps
 * the structured facts; this sentence goes into the receipt so the owner is
 * never told "failed" with no explanation of where it stopped.
 */
/** Slice CD (P1-3): one conclusion may cite at most five compact locators. */
const MAX_EVIDENCE_REFS = 5

/** Turn a passing assertion's evidence into a short locator. */
function assertionEvidenceRef(row: AssertionRow): string {
  const evidence = parseJson(row.evidence_json)
  const record = typeof evidence === 'object' && evidence !== null && !Array.isArray(evidence)
    ? evidence as Record<string, unknown>
    : {}
  if (typeof record.path === 'string' && record.path !== '') return `file:${record.path}`
  if (typeof record.host === 'string' && record.host !== ''
    && typeof record.port === 'number' && Number.isFinite(record.port)) {
    return `http:${record.host}:${record.port}`
  }
  if (typeof record.unit === 'string' && record.unit !== '') return `unit:${record.unit}`
  return `assertion:${row.kind}`
}

function dedupeEvidenceRefs(refs: readonly string[]): string[] {
  const out: string[] = []
  for (const ref of refs) {
    const value = ref.trim()
    if (value === '' || value.length > 200 || out.includes(value)) continue
    out.push(value)
    if (out.length === MAX_EVIDENCE_REFS) break
  }
  return out
}

function recoveryNote(attempt: number, sideEffects: 'possible' | 'none'): string {
  const head = `恢复说明：上次执行在尝试 ${attempt} 中断（租约过期）`
  return head + (sideEffects === 'possible'
    ? '，检测到未提交的中间步骤，可能已有副作用；已达尝试上限，不再重跑，请核对现场。'
    : '，已达尝试上限，不再重跑。')
}

export function createTaskStore(dbPath: string, options: TaskStoreOptions = {}): TaskStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  migrate(db)

  const insertTask = db.prepare(`
    INSERT INTO tasks(
      id, project_id, conversation_id, session_id, start_cursor, intent, source_text, scope_json, mode,
      expert, risk_level,
      priority, status, plan_json, attempt, max_attempts, lease_owner, lease_expires_at,
      correlation_id, round, origin_msg_id, task_ref, suggestion_id, created_at, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `)
  const selectTask = db.prepare('SELECT * FROM tasks WHERE id = ?')
  const selectTaskByOriginMsgId = db.prepare(
    'SELECT * FROM tasks WHERE origin_msg_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1',
  )
  // Slice BX: a front-desk draft is created `waiting_approval` with
  // `plan.frontDeskDraft`; adopting it is the only way it becomes queueable.
  const adoptTaskStmt = db.prepare(`
    UPDATE tasks
    SET origin_msg_id = ?, correlation_id = ?, project_id = ?, conversation_id = ?,
        risk_level = ?, round = ?, status = 'queued',
        plan_json = CASE WHEN plan_json IS NULL THEN NULL
                         ELSE json_remove(plan_json, '$.frontDeskDraft') END
    WHERE id = ? AND origin_msg_id IS NULL
      AND (status = 'queued'
           OR (status = 'waiting_approval' AND json_extract(plan_json, '$.frontDeskDraft') = 1))
  `)
  const listTasksAll = db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, rowid ASC')
  const listTasksByStatus = db.prepare(
    'SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC, rowid ASC',
  )
  const listTasksByProject = db.prepare(
    'SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
  )
  // P7-3: 日报建议台账；id 由内容指纹派生，跨天保持稳定。
  const selectSuggestionById = db.prepare('SELECT * FROM suggestions WHERE id = ?')
  const selectSuggestionByFingerprint = db.prepare('SELECT * FROM suggestions WHERE fingerprint = ?')
  const selectLatestSuggestionDay = db.prepare('SELECT MAX(digest_day) AS day FROM suggestions')
  const selectSuggestionByOrdinal = db.prepare(
    'SELECT * FROM suggestions WHERE digest_day = ? AND ordinal = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  )
  const selectSuggestionPrefix = db.prepare(
    'SELECT * FROM suggestions WHERE id LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT 3',
  )
  const listSuggestionsAll = db.prepare(
    'SELECT * FROM suggestions ORDER BY created_at DESC, rowid DESC LIMIT ?',
  )
  const listSuggestionsByStatus = db.prepare(
    'SELECT * FROM suggestions WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
  )
  const countSuggestionsWindow = db.prepare(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END), 0) AS accepted,
      COALESCE(SUM(CASE WHEN status = 'ignored' THEN 1 ELSE 0 END), 0) AS ignored,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
      FROM suggestions
     WHERE created_at >= ? AND created_at < ?
  `)
  const clearSuggestionOrdinals = db.prepare('UPDATE suggestions SET ordinal = 0 WHERE digest_day = ?')
  const updateSuggestionOrdinal = db.prepare('UPDATE suggestions SET digest_day = ?, ordinal = ? WHERE id = ?')
  const insertSuggestion = db.prepare(`
    INSERT INTO suggestions(
      id, fingerprint, digest_day, ordinal, action, evidence, risk,
      status, task_id, created_at, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
  `)
  const acceptSuggestionStmt = db.prepare(`
    UPDATE suggestions SET status = 'accepted', task_id = ?, decided_at = ?
     WHERE id = ? AND status = 'pending'
  `)
  const ignoreSuggestionStmt = db.prepare(`
    UPDATE suggestions SET status = 'ignored', decided_at = ?
     WHERE id = ? AND status = 'pending'
  `)
  // Slice BK (I5): accumulate across retries; NULL is treated as zero.
  const addTaskUsage = db.prepare(`
    UPDATE tasks
       SET input_tokens  = COALESCE(input_tokens, 0) + ?,
           output_tokens = COALESCE(output_tokens, 0) + ?,
           cost_usd      = COALESCE(cost_usd, 0) + ?
     WHERE id = ?
  `)
  // Slice CC (M8): the day rollup behind the daily budget gate.
  const addDailyUsage = db.prepare(`
    INSERT INTO task_usage_daily(day, input_tokens, output_tokens, cost_usd, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET
      input_tokens  = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cost_usd      = cost_usd + excluded.cost_usd,
      updated_at    = excluded.updated_at
  `)
  const selectDailyUsage = db.prepare(
    'SELECT input_tokens, output_tokens, cost_usd FROM task_usage_daily WHERE day = ?',
  )
  const updateTransition = db.prepare(`
    UPDATE tasks
       SET status = ?, attempt = ?, started_at = ?, finished_at = ?,
           lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ?
  `)
  const updateIsolation = db.prepare(`
    UPDATE tasks
       SET isolation = ?, worktree_path = ?, base_commit = ?, branch = ?,
           merge_state = ?, prepare_state = ?, prepared_at = ?
     WHERE id = ?
  `)
  const selectWakeable = db.prepare(`
    SELECT id, attempt, max_attempts, priority FROM tasks
     WHERE status = 'queued'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     ORDER BY CASE WHEN priority = 'human' OR created_at <= ? THEN 0 ELSE 1 END,
              next_attempt_at ASC, created_at ASC, rowid ASC
     LIMIT 1
  `)
  const selectWakeableById = db.prepare(`
    SELECT id, attempt, max_attempts, priority FROM tasks
     WHERE status = 'queued'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       AND id = ?
  `)
  const countRunningBackground = db.prepare(`
    SELECT COUNT(*) AS count FROM tasks
     WHERE status = 'running' AND priority = 'background'
  `)
  const claimTaskRow = db.prepare(`
    UPDATE tasks
       SET status = 'running', attempt = attempt + 1, lease_owner = ?,
           lease_expires_at = ?, started_at = COALESCE(started_at, ?),
           finished_at = NULL, next_attempt_at = NULL
     WHERE id = ? AND status = 'queued' AND attempt < max_attempts
  `)
  const renewLeaseRow = db.prepare(`
    UPDATE tasks SET lease_expires_at = ?
     WHERE id = ? AND status = 'running' AND lease_owner = ?
  `)
  const requeueTaskRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           next_attempt_at = ?
     WHERE id = ? AND status = 'running' AND lease_owner = ?
  `)
  const deferTaskRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           next_attempt_at = ?,
           attempt = CASE WHEN attempt > 0 THEN attempt - 1 ELSE 0 END
     WHERE id = ? AND status = 'running' AND lease_owner = ?
  `)
  // A `running` row without a lease can only come from a pre-L0 writer (every
  // `claimTask` stamps one). It is just as orphaned as an expired lease, so the
  // recovery sweep must not skip it.
  const listExpiredLeases = db.prepare(`
    SELECT id, attempt, max_attempts, lease_expires_at FROM tasks
     WHERE status = 'running'
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
     ORDER BY lease_expires_at ASC
     LIMIT ?
  `)
  const recoverExpiredRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ? AND status = 'running'
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
  `)

  const auditRunningWithoutLease = db.prepare(`
    SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at IS NULL LIMIT ?
  `)
  const auditExpiredLease = db.prepare(`
    SELECT id, lease_expires_at FROM tasks
     WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
     LIMIT ?
  `)
  const auditStuckQueued = db.prepare(`
    SELECT id, attempt, max_attempts FROM tasks
     WHERE status = 'queued' AND attempt >= max_attempts
     LIMIT ?
  `)
  const auditEventSeqGap = db.prepare(`
    SELECT task_id, MAX(seq) AS max_seq, COUNT(*) AS n FROM task_events
     GROUP BY task_id HAVING MAX(seq) <> COUNT(*)
     LIMIT ?
  `)
  const auditTerminalWithoutReceipt = db.prepare(`
    SELECT t.id, t.status FROM tasks t
     WHERE t.status IN ('succeeded','needs_review','failed','cancelled')
       AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.task_id = t.id)
     LIMIT ?
  `)

  const releaseExpiredLocks = db.prepare(`
    UPDATE resource_locks SET released_at = ?
     WHERE released_at IS NULL AND lease_expires_at <= ?
  `)
  const selectLiveLock = db.prepare(
    'SELECT * FROM resource_locks WHERE resource_key = ? AND released_at IS NULL',
  )
  const selectLock = db.prepare('SELECT * FROM resource_locks WHERE id = ?')
  const insertLock = db.prepare(`
    INSERT INTO resource_locks(
      id, resource_key, task_id, lease_owner, lease_expires_at, created_at, released_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL)
  `)
  const extendLock = db.prepare(
    'UPDATE resource_locks SET lease_expires_at = ? WHERE id = ? AND released_at IS NULL',
  )
  const releaseLock = db.prepare(
    'UPDATE resource_locks SET released_at = ? WHERE id = ? AND released_at IS NULL',
  )
  const releaseTaskLocks = db.prepare(
    'UPDATE resource_locks SET released_at = ? WHERE task_id = ? AND released_at IS NULL',
  )
  const listLocksAll = db.prepare(
    'SELECT * FROM resource_locks ORDER BY created_at ASC, rowid ASC',
  )
  const listLocksLive = db.prepare(`
    SELECT * FROM resource_locks
     WHERE released_at IS NULL AND lease_expires_at > ?
     ORDER BY created_at ASC, rowid ASC
  `)
  const listTaskLocksAll = db.prepare(
    'SELECT * FROM resource_locks WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
  )
  const listTaskLocksLive = db.prepare(`
    SELECT * FROM resource_locks
     WHERE task_id = ? AND released_at IS NULL AND lease_expires_at > ?
     ORDER BY created_at ASC, rowid ASC
  `)

  const insertEvent = db.prepare(`
    INSERT INTO task_events(id, task_id, seq, type, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const nextSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM task_events WHERE task_id = ?',
  )
  const listEventsStmt = db.prepare(
    'SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC',
  )
  const latestEventStmt = db.prepare(
    'SELECT * FROM task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 1',
  )
  const latestPauseStmt = db.prepare(
    `SELECT payload_json FROM task_events
     WHERE task_id = ? AND type = 'task.paused'
     ORDER BY seq DESC LIMIT 1`,
  )

  const insertAssertion = db.prepare(`
    INSERT INTO task_assertions(id, task_id, kind, spec_json, status, evidence_json, checked_at)
    VALUES (?, ?, ?, ?, 'pending', NULL, NULL)
  `)
  const selectAssertion = db.prepare('SELECT * FROM task_assertions WHERE id = ?')
  const listAssertionsStmt = db.prepare(
    'SELECT * FROM task_assertions WHERE task_id = ? ORDER BY rowid ASC',
  )
  const setResult = db.prepare(
    'UPDATE task_assertions SET status = ?, evidence_json = ?, checked_at = ? WHERE id = ?',
  )

  const enqueueAgentRagReport = db.prepare(`
    INSERT OR IGNORE INTO agent_rag_outbox(
      id, task_id, payload_json, attempts, next_attempt_at, delivered_at, last_error, created_at
    ) VALUES (?, ?, ?, 0, ?, NULL, NULL, ?)
  `)
  const listAgentRagReports = db.prepare(`
    SELECT * FROM agent_rag_outbox
     WHERE delivered_at IS NULL AND next_attempt_at <= ?
     ORDER BY next_attempt_at ASC, rowid ASC
     LIMIT ?
  `)
  const markAgentRagReportDone = db.prepare(`
    UPDATE agent_rag_outbox SET delivered_at = ?, last_error = NULL
     WHERE id = ? AND delivered_at IS NULL
  `)
  const retryAgentRagReportRow = db.prepare(`
    UPDATE agent_rag_outbox
       SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
     WHERE id = ? AND delivered_at IS NULL
  `)

  const insertReceipt = db.prepare(`
    INSERT INTO receipts(
      id, task_id, round, outcome, seq, summary, evidence_locator, evidence_refs,
      external_msg_id, delivered_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const nextReceiptSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM receipts WHERE task_id = ?',
  )
  const listReceiptsStmt = db.prepare(
    'SELECT * FROM receipts WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
  )
  const listPendingReceiptsStmt = db.prepare(`
    SELECT r.*, t.task_ref AS task_ref, t.status AS status, (
      SELECT tt.thread_id FROM task_threads tt
       WHERE tt.task_id = r.task_id AND tt.released_at IS NULL
       ORDER BY CASE tt.relation WHEN 'default_owner' THEN 0 ELSE 1 END,
                tt.created_at DESC, tt.rowid DESC
       LIMIT 1
    ) AS thread_id
      FROM receipts r
      LEFT JOIN tasks t ON t.id = r.task_id
     WHERE r.delivered_at IS NULL
     ORDER BY CASE WHEN thread_id IS NULL THEN 1 ELSE 0 END,
              r.created_at ASC, r.task_id ASC, r.seq ASC, r.rowid ASC
     LIMIT ?
  `)
  const selectReceipt = db.prepare('SELECT * FROM receipts WHERE id = ?')
  const markReceiptDeliveredStmt = db.prepare(`
    UPDATE receipts SET delivered_at = ?, external_msg_id = ?
     WHERE id = ? AND delivered_at IS NULL
  `)

  const insertThread = db.prepare(`
    INSERT INTO task_threads(
      id, task_id, thread_id, relation, anchor_msg_id, created_at, released_at, release_reason
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
  `)
  const selectThread = db.prepare('SELECT * FROM task_threads WHERE id = ?')
  const selectLiveThreadKey = db.prepare(`
    SELECT * FROM task_threads
     WHERE task_id = ? AND thread_id = ? AND relation = ?
       AND COALESCE(anchor_msg_id, '') = ?
       AND released_at IS NULL
  `)
  const selectLiveByPair = db.prepare(`
    SELECT * FROM task_threads
     WHERE task_id = ? AND thread_id = ? AND released_at IS NULL
     ORDER BY created_at ASC, rowid ASC
  `)
  const releaseThreadsByPair = db.prepare(`
    UPDATE task_threads
       SET released_at = ?, release_reason = ?
     WHERE task_id = ? AND thread_id = ? AND released_at IS NULL
  `)
  const selectLiveDefaultOwner = db.prepare(`
    SELECT tt.*, tk.status
      FROM task_threads tt
      JOIN tasks tk ON tk.id = tt.task_id
     WHERE tt.thread_id = ? AND tt.relation = 'default_owner' AND tt.released_at IS NULL
     ORDER BY tt.created_at ASC, tt.rowid ASC
  `)
  const selectOccupancy = db.prepare(`
    SELECT tt.task_id, tt.relation, tk.status
      FROM task_threads tt
      JOIN tasks tk ON tk.id = tt.task_id
     WHERE tt.thread_id = ? AND tt.released_at IS NULL
     ORDER BY tt.created_at ASC, tt.rowid ASC
  `)
  const listThreadsAll = db.prepare(
    'SELECT * FROM task_threads ORDER BY created_at ASC, rowid ASC',
  )
  const listThreadsByTask = db.prepare(
    'SELECT * FROM task_threads WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
  )
  const listThreadsByThread = db.prepare(
    'SELECT * FROM task_threads WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC',
  )

  const insertInput = db.prepare(`
    INSERT INTO task_inputs(
      id, task_id, inbox_id, round, status, delivered_at, read_at, error_code, created_at
    ) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?)
  `)
  const selectInput = db.prepare('SELECT * FROM task_inputs WHERE id = ?')
  const selectInputByDedup = db.prepare(
    'SELECT * FROM task_inputs WHERE task_id = ? AND inbox_id = ?',
  )
  const listPendingInputs = db.prepare(`
    SELECT * FROM task_inputs
     WHERE task_id = ? AND status = 'pending'
     ORDER BY round ASC, created_at ASC, rowid ASC
  `)
  const markDeliveredStmt = db.prepare(`
    UPDATE task_inputs SET status = 'delivered', delivered_at = ?
     WHERE id = ? AND status = 'pending'
  `)
  const markReadStmt = db.prepare(`
    UPDATE task_inputs SET status = 'read', read_at = ?
     WHERE id = ? AND status = 'delivered'
  `)

  const insertCheckpoint = db.prepare(`
    INSERT INTO task_checkpoints(id, task_id, seq, label, status, created_at, closed_at)
    VALUES (?, ?, ?, ?, 'open', ?, NULL)
  `)
  const selectCheckpoint = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?')
  const listCheckpointsStmt = db.prepare(
    'SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY seq ASC',
  )
  const nextCheckpointSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM task_checkpoints WHERE task_id = ?',
  )
  const closeCheckpointStmt = db.prepare(`
    UPDATE task_checkpoints SET status = ?, closed_at = ?
     WHERE id = ? AND status = 'open'
  `)
  const abortOpenCheckpointsStmt = db.prepare(`
    UPDATE task_checkpoints SET status = 'aborted', closed_at = ?
     WHERE task_id = ? AND status = 'open'
  `)
  const countOpenCheckpoints = db.prepare(
    "SELECT COUNT(*) AS n FROM task_checkpoints WHERE task_id = ? AND status = 'open'",
  )

  const wakeTaskRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', round = round + 1, attempt = 0,
           approved_level = NULL, start_cursor = NULL,
           lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
           started_at = NULL, finished_at = NULL
     WHERE id = ? AND status = 'succeeded'
  `)
  const updateStartCursorRow = db.prepare(
    'UPDATE tasks SET start_cursor = ? WHERE id = ?',
  )
  const countLiveThreads = db.prepare(
    'SELECT COUNT(*) AS n FROM task_threads WHERE task_id = ? AND released_at IS NULL',
  )

  // Approval gate (Slice I): both moves are conditional on the exact status, so
  // a racing writer loses instead of silently re-queueing the wrong state.
  const holdTaskRow = db.prepare(`
    UPDATE tasks SET status = 'waiting_approval', approved_level = NULL
     WHERE id = ? AND status = 'queued'
  `)
  const resumeFromApprovalRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           next_attempt_at = ?, finished_at = NULL, approved_level = ?
     WHERE id = ? AND status = 'waiting_approval'
  `)
  // B3 v2 owner resume. `started_at` is cleared too: `claimTask` keeps the old
  // value via COALESCE, which would make the progress watchdog measure the new
  // run against the previous start and pause it almost immediately.
  const resumeTaskRow = db.prepare(`
    UPDATE tasks
       SET status = 'queued', attempt = 0, lease_owner = NULL,
           lease_expires_at = NULL, next_attempt_at = NULL,
           started_at = NULL, finished_at = NULL
     WHERE id = ? AND status = 'paused'
  `)
  // Slice AO: steering a running attempt is a new start, not a retry — the
  // attempt budget resets so a supplement cannot be starved by prior failures.
  const steerRunningRow = db.prepare(`
    UPDATE tasks
       SET intent = ?, status = 'queued', attempt = 0, approved_level = NULL,
           lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
           started_at = NULL, finished_at = NULL
     WHERE id = ? AND status = 'running'
  `)
  // Slice AR: the owner answered a question. Same fresh-start semantics as a
  // running steer — the parked attempt never produced a result.
  const steerWaitingInputRow = db.prepare(`
    UPDATE tasks
       SET intent = ?, status = 'queued', attempt = 0, approved_level = NULL,
           lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
           started_at = NULL, finished_at = NULL
     WHERE id = ? AND status = 'waiting_input'
  `)
  const rewriteIntentRow = db.prepare(
    'UPDATE tasks SET intent = ?, approved_level = NULL WHERE id = ?',
  )
  const markInputsReadForTask = db.prepare(`
    UPDATE task_inputs SET status = 'read', read_at = ?
     WHERE task_id = ? AND status = 'delivered'
  `)

  const getTask = (id: string): Task | null => {
    const row = selectTask.get(id) as TaskRow | undefined
    return row === undefined ? null : toTask(row)
  }

  /**
   * Slice BK (I5): record one attempt's usage. Invalid/negative values are
   * clamped rather than thrown — usage bookkeeping must never fail a task.
   */
  const recordUsage = (taskId: string, usage: TaskUsage, at?: Date): void => {
    const clean = (value: number): number =>
      Number.isFinite(value) && value > 0 ? value : 0
    const input = Math.floor(clean(usage.inputTokens))
    const output = Math.floor(clean(usage.outputTokens))
    // Slice S-BM: an unpriced model is NULL, not 0 — a fake zero reads as free.
    const cost = usage.costUsd === null || !Number.isFinite(usage.costUsd) ? null : Math.max(0, usage.costUsd)
    addTaskUsage.run(input, output, cost, taskId)
    // Slice CC (M8): the same attempt feeds the day rollup (local calendar day).
    // The day table keeps `cost_usd NOT NULL` (013) because it backs the budget
    // view, not billing: an unpriced model contributes 0 here while the task row
    // keeps NULL. Passing NULL used to abort the insert (task_usage_daily.cost_usd
    // NOT NULL), so the whole day row — tokens included — was lost.
    const when = at ?? new Date()
    addDailyUsage.run(localDay(when), input, output, cost ?? 0, when.toISOString())
  }

  const dailyUsage = (day: string): TaskUsage => {
    const row = selectDailyUsage.get(day) as
      | { input_tokens: number; output_tokens: number; cost_usd: number | null }
      | undefined
    return row === undefined
      ? { inputTokens: 0, outputTokens: 0, costUsd: 0 }
      : { inputTokens: row.input_tokens, outputTokens: row.output_tokens, costUsd: row.cost_usd }
  }

  function appendEvent(taskId: string, type: TaskEventType, payload?: Json): TaskEvent {
    const seqRow = nextSeq.get(taskId) as { seq: number }
    const event: TaskEvent = {
      id: uuidv7(),
      taskId,
      seq: seqRow.seq,
      type,
      payload: payload ?? null,
      createdAt: new Date().toISOString(),
    }
    insertEvent.run(
      event.id,
      event.taskId,
      event.seq,
      event.type,
      event.payload === null ? null : JSON.stringify(event.payload),
      event.createdAt,
    )
    return event
  }

  function writeReceipt(input: {
    taskId: string
    outcome: ReceiptOutcome
    summary: string
    evidenceLocator?: string | null
    evidenceRefs?: readonly string[]
    round?: number | null
    externalMsgId?: string | null
    deliveredAt?: string | null
  }): Receipt {
    if (typeof input.summary !== 'string' || input.summary.trim() === '') {
      throw new TaskError('invalid-task', 'receipt summary must not be empty')
    }
    if (!RECEIPT_OUTCOMES.includes(input.outcome)) {
      throw new TaskError('invalid-task', `unknown receipt outcome ${JSON.stringify(input.outcome)}`)
    }
    return runInTransaction(() => {
      const seqRow = nextReceiptSeq.get(input.taskId) as { seq: number }
      const createdAt = new Date().toISOString()
      const receipt: Receipt = {
        id: uuidv7(),
        taskId: input.taskId,
        round: input.round ?? null,
        outcome: input.outcome,
        seq: seqRow.seq,
        summary: input.summary,
        evidenceLocator: input.evidenceLocator ?? null,
        evidenceRefs: [...(input.evidenceRefs ?? [])],
        externalMsgId: input.externalMsgId ?? null,
        deliveredAt: input.deliveredAt ?? null,
        createdAt,
      }
      insertReceipt.run(
        receipt.id,
        receipt.taskId,
        receipt.round,
        receipt.outcome,
        receipt.seq,
        receipt.summary,
        receipt.evidenceLocator,
        receipt.evidenceRefs.length === 0 ? null : JSON.stringify(receipt.evidenceRefs),
        receipt.externalMsgId,
        receipt.deliveredAt,
        receipt.createdAt,
      )
      return receipt
    })
  }

  function beginCheckpoint(input: BeginCheckpointInput): TaskCheckpoint {
    if (getTask(input.taskId) === null) {
      throw new TaskError('invalid-task', `task ${input.taskId} not found`)
    }
    return db.transaction(() => {
      const seqRow = nextCheckpointSeq.get(input.taskId) as { seq: number }
      const checkpoint: TaskCheckpoint = {
        id: uuidv7(),
        taskId: input.taskId,
        seq: seqRow.seq,
        label: input.label ?? null,
        status: 'open',
        createdAt: new Date().toISOString(),
        closedAt: null,
      }
      insertCheckpoint.run(
        checkpoint.id,
        checkpoint.taskId,
        checkpoint.seq,
        checkpoint.label,
        checkpoint.createdAt,
      )
      appendEvent(checkpoint.taskId, 'task.checkpoint', {
        phase: 'opened',
        checkpointId: checkpoint.id,
        seq: checkpoint.seq,
        label: checkpoint.label,
      })
      return checkpoint
    }).immediate()
  }

  function closeCheckpoint(id: string, status: 'committed' | 'aborted'): TaskCheckpoint {
    const row = selectCheckpoint.get(id) as CheckpointRow | undefined
    if (row === undefined) throw new TaskError('not-found', `checkpoint ${id} not found`)
    if (row.status !== 'open') {
      throw new TaskError('conflict', `checkpoint ${id} is already ${row.status}`)
    }
    const at = new Date().toISOString()
    closeCheckpointStmt.run(status, at, id)
    appendEvent(row.task_id, 'task.checkpoint', {
      phase: status,
      checkpointId: id,
      seq: row.seq,
    })
    return toCheckpoint(selectCheckpoint.get(id) as CheckpointRow)
  }

  /**
   * AR37: the owner replied into a thread whose task already finished. The
   * caller (③) re-verified first; here we only enforce that the task is still
   * `succeeded` and still owns a live subscription, then start a new round.
   */
  function wakeTask(input: WakeTaskInput): Task {
    const task = getTask(input.taskId)
    if (task === null) throw new TaskError('not-found', `task ${input.taskId} not found`)
    if (task.status !== 'succeeded') {
      throw new TaskError(
        'conflict',
        `only a succeeded task can be woken; ${task.id} is ${task.status}`,
      )
    }
    return db.transaction(() => {
      const live = countLiveThreads.get(task.id) as { n: number }
      if (live.n === 0) {
        throw new TaskError('conflict', `task ${task.id} has no live thread to wake into (AR37)`)
      }
      const changed = wakeTaskRow.run(task.id)
      if (changed.changes !== 1) {
        throw new TaskError('conflict', `task ${task.id} is no longer succeeded`)
      }
      appendEvent(task.id, 'task.woken', {
        from: task.status,
        previousRound: task.round,
        round: task.round + 1,
        ...input.reason === undefined ? {} : { reason: input.reason },
      })
      return getTask(task.id) as Task
    }).immediate()
  }

  /**
   * Slice I: park a R2/R3 task before the worker can lease it. The worker only
   * claims `queued`, so this is the gate — not a flag the executor has to trust.
   */
  function holdForApproval(input: HoldTaskInput): Task {
    const task = getTask(input.taskId)
    if (task === null) throw new TaskError('not-found', `task ${input.taskId} not found`)
    if (task.status !== 'queued') {
      throw new TaskError('conflict', `only a queued task can be held; ${task.id} is ${task.status}`)
    }
    return db.transaction(() => {
      const changed = holdTaskRow.run(task.id)
      if (changed.changes !== 1) {
        throw new TaskError('conflict', `task ${task.id} left queued before it could be held`)
      }
      appendEvent(task.id, 'task.waiting_approval', {
        from: 'queued',
        to: 'waiting_approval',
        ...input.reason === undefined ? {} : { reason: input.reason },
      })
      // T-D12: persist the waiting_approval receipt; the approval card is the
      // user-facing message, so mark it delivered to keep the receipt relay
      // from sending a duplicate.
      const at = new Date().toISOString()
      const receipt = writeReceipt({
        taskId: task.id,
        outcome: 'waiting_approval',
        round: task.round,
        summary: `等待审批：${task.intent}`,
        evidenceRefs: [`risk:${task.riskLevel}`],
        deliveredAt: at,
      })
      appendEvent(task.id, 'task.receipt', {
        receiptId: receipt.id,
        round: receipt.round,
        outcome: receipt.outcome,
      })
      return getTask(task.id) as Task
    }).immediate()
  }

  /**
   * Slice AR: the attempt asked a question instead of finishing. The row is
   * parked in `waiting_input`; the question lives in the event so the host can
   * relay it without changing the `tasks` schema.
   */
  function parkForInput(input: ParkForInputInput): Task {
    const task = getTask(input.taskId)
    if (task === null) throw new TaskError('not-found', `task ${input.taskId} not found`)
    if (task.status !== 'running') {
      throw new TaskError('conflict', `only a running task can ask for input; ${task.id} is ${task.status}`)
    }
    const question = input.question.trim()
    return db.transaction(() => {
      const changed = updateTransition.run('waiting_input', task.attempt, task.startedAt, null, task.id)
      if (changed.changes !== 1) {
        throw new TaskError('conflict', `task ${task.id} left running before it could be parked`)
      }
      appendEvent(task.id, 'task.waiting_input', {
        from: 'running',
        to: 'waiting_input',
        reason: 'needs-input',
      })
      appendEvent(task.id, 'task.input_requested', {
        from: 'running',
        question: question === '' ? '请补充继续执行所需的信息。' : question,
      })
      return getTask(task.id) as Task
    }).immediate()
  }

  /**
   * Slice I: an approved task goes back to `queued` (not straight to `running`) —
   * only `claimTask` may enter `running`, and it must take the lease.
   */
  function resumeFromApproval(input: ResumeFromApprovalInput): ResumeFromApprovalResult {
    const task = getTask(input.taskId)
    if (task === null) return { resumed: false, task: null, reason: 'not-found' }
    if (task.status !== 'waiting_approval') {
      return { resumed: false, task, reason: 'not-waiting' }
    }
    const nowIso = (input.now ?? new Date()).toISOString()
    // L2: a grant exists only when a human approval names this task's exact
    // risk level. A mismatch still resumes (the decision was "go"), but the
    // child gets no tool-level exemption and must ask again per tool.
    const granted =
      (input.approvedLevel === 'R2' || input.approvedLevel === 'R3') &&
      input.approvedLevel === task.riskLevel
        ? input.approvedLevel
        : null
    const resumed = db.transaction(() => {
      const changed = resumeFromApprovalRow.run(nowIso, granted, task.id)
      if (changed.changes !== 1) return false
      appendEvent(task.id, 'task.resumed', {
        from: 'waiting_approval',
        to: 'queued',
        approvalId: input.approvalId,
        ...granted === null ? {} : { approvedLevel: granted },
        ...input.actorId === undefined ? {} : { actorId: input.actorId },
      })
      return true
    }).immediate()
    const after = getTask(task.id) as Task
    return resumed
      ? { resumed: true, task: after }
      : { resumed: false, task: after, reason: 'not-waiting' }
  }

  /**
   * B3 v2: the owner replied `继续 <ref>` to a watchdog pause. Unlike
   * `transition`, this resets the attempt counter — the resume is the owner's
   * explicit grant of a fresh retry budget, so a task that exhausted its
   * attempts while stalled can run again from the top.
   */
  function resumeTask(taskId: string): Task {
    const task = getTask(taskId)
    if (task === null) throw new TaskError('invalid-task', `task ${taskId} not found`)
    if (task.status !== 'paused') {
      throw new TaskError(
        'invalid-transition',
        `only a paused task can be resumed; ${task.id} is ${task.status}`,
      )
    }
    return db.transaction(() => {
      const changed = resumeTaskRow.run(task.id)
      if (changed.changes !== 1) {
        throw new TaskError('invalid-transition', `task ${task.id} is no longer paused`)
      }
      appendEvent(task.id, 'task.resumed', { from: 'paused', to: 'queued', reason: 'control:resume' })
      return getTask(task.id) as Task
    }).immediate()
  }

  function steerTask(input: SteerTaskInput): SteerTaskResult {
    const task = getTask(input.taskId)
    if (task === null) throw new TaskError('invalid-task', `task ${input.taskId} not found`)
    const supplement = input.text.trim()
    if (supplement === '') throw new TaskError('invalid-input', 'supplement text is empty')
    const row = selectInput.get(input.inputId) as TaskInputRow | undefined
    if (row === undefined || row.task_id !== task.id) {
      throw new TaskError('not-found', `task input ${input.inputId} does not belong to ${task.id}`)
    }
    const intent = `${task.intent}\n\n补充指令：${supplement}`
    return db.transaction(() => {
      let applied: SteerTaskResult['applied']
      if (task.status === 'running') {
        if (steerRunningRow.run(intent, task.id).changes !== 1) {
          throw new TaskError('conflict', `task ${task.id} is no longer running`)
        }
        applied = 'rerun'
      } else if (task.status === 'paused') {
        rewriteIntentRow.run(intent, task.id)
        if (resumeTaskRow.run(task.id).changes !== 1) {
          throw new TaskError('conflict', `task ${task.id} is no longer paused`)
        }
        applied = 'rerun'
      } else if (task.status === 'queued') {
        rewriteIntentRow.run(intent, task.id)
        applied = 'merged'
      } else if (task.status === 'waiting_input') {
        // Slice AR: the answer unblocks the task, so it re-queues with a fresh
        // budget instead of sitting parked forever.
        if (steerWaitingInputRow.run(intent, task.id).changes !== 1) {
          throw new TaskError('conflict', `task ${task.id} is no longer waiting_input`)
        }
        applied = 'rerun'
      } else if (task.status === 'waiting_approval') {
        rewriteIntentRow.run(intent, task.id)
        applied = 'recorded'
      } else {
        throw new TaskError('conflict', `cannot steer a ${task.status} task`)
      }
      markDeliveredStmt.run(new Date().toISOString(), input.inputId)
      appendEvent(task.id, 'task.steered', {
        applied,
        inputId: input.inputId,
        ...applied === 'rerun' ? { to: 'queued', reason: 'owner:supplement' } : {},
      })
      return { task: getTask(task.id) as Task, applied }
    }).immediate()
  }

  function recordStartCursor(taskId: string, cursor: string, at = new Date()): Task {
    const task = getTask(taskId)
    if (task === null) throw new TaskError('not-found', `task ${taskId} not found`)
    const value = optionalText(cursor, 'startCursor')
    if (value === null) throw new TaskError('invalid-input', 'startCursor must not be empty')
    if (value.length > 200) throw new TaskError('invalid-input', 'startCursor exceeds 200 characters')
    if (task.startCursor === value) return task
    return db.transaction(() => {
      updateStartCursorRow.run(value, task.id)
      appendEvent(task.id, 'task.cursor', { cursor: value, at: at.toISOString() })
      return getTask(task.id) as Task
    }).immediate()
  }

  /** Shared by `transition` and lease recovery (recovery must also write a receipt). */
  function doTransition(taskId: string, input: TransitionInput): Task {
    const task = getTask(taskId)
    if (task === null) throw new TaskError('invalid-task', `task ${taskId} not found`)
    // L0: `claimTask` is the only way in — a generic transition would leave the
    // row without a lease, and a lease-less `running` task is invisible to the
    // expiry sweep (nobody owns it, nobody reclaims it).
    if (input.to === 'running') {
      throw new TaskError('invalid-transition', 'running is entered only through claimTask')
    }
    assertTransition(task.status, input.to)

    const at = new Date().toISOString()
    const terminal = isTerminal(input.to)
    if (terminal && (input.summary === undefined || input.summary.trim() === '')) {
      throw new TaskError('invalid-task', 'terminal transitions require a receipt summary')
    }
    // `running` is refused above, so a transition never starts an attempt:
    // `claimTask` already owns attempt+1 and the first `started_at`.
    const attempt = task.attempt
    const startedAt = task.startedAt
    const finishedAt = terminal ? at : null

    db.transaction(() => {
      // Every transition out of `running` ends that attempt (the child is done
      // or being killed). Any checkpoint it left open is orphaned: close it as
      // aborted so a later rollback/analytics does not see a phantom open step
      // (2026-11-27：失败路径只置 failed，checkpoint 永久 open).
      if (task.status === 'running' && input.to !== 'running') {
        abortOpenCheckpointsStmt.run(at, taskId)
      }
      updateTransition.run(input.to, attempt, startedAt, finishedAt, taskId)
      appendEvent(taskId, eventTypeFor(task.status, input.to), {
        from: task.status,
        to: input.to,
        ...input.reason === undefined ? {} : { reason: input.reason },
      })
      if (terminal) {
        const outcome: ReceiptOutcome = input.to === 'succeeded'
          ? 'ready'
          : input.to === 'needs_review'
            ? 'needs_review'
            : input.to === 'cancelled' ? 'dropped' : 'failed'
        // Slice CD (P1-3): the receipt carries the locators the verdict rests on.
        // Passing assertions and the executor's locator are evidence; failure and
        // cancellation add the reason code so a replay can explain the outcome.
        const refs: string[] = []
        if (typeof input.evidenceLocator === 'string' && input.evidenceLocator.trim() !== '') {
          refs.push(input.evidenceLocator)
        }
        for (const row of listAssertionsStmt.all(taskId) as AssertionRow[]) {
          if (row.status === 'pass') refs.push(assertionEvidenceRef(row))
        }
        if (outcome === 'failed') refs.push(`error:${input.reason ?? 'failed'}`)
        if (outcome === 'dropped') refs.push(`reason:${input.reason ?? 'cancelled'}`)
        const receipt = writeReceipt({
          taskId,
          round: task.round,
          // Slice CC (T-D1): terminal states map onto the frozen vocabulary;
          // `tasks.status` is unchanged.
          outcome,
          summary: input.summary ?? input.to,
          evidenceLocator: input.evidenceLocator ?? null,
          evidenceRefs: dedupeEvidenceRefs(refs),
        })
        appendEvent(taskId, 'task.receipt', { receiptId: receipt.id, round: receipt.round })
        // Deterministic, not model-driven: every terminal transition (worker,
        // cancel, lease recovery) lands here, so the report cannot be skipped.
        if (options.agentRagReport === true) {
          const assertions = (listAssertionsStmt.all(taskId) as AssertionRow[])
            .map((row) => toAssertion(row))
            .map((assertion) => ({ kind: assertion.kind, status: assertion.status }))
          enqueueAgentRagReport.run(
            `task:${taskId}:${task.round}`,
            taskId,
            JSON.stringify({
              taskId,
              intent: task.intent,
              status: input.to,
              summary: receipt.summary,
              riskLevel: task.riskLevel,
              projectId: task.projectId,
              branch: task.branch,
              baseCommit: task.baseCommit,
              worktreePath: task.worktreePath,
              finishedAt: at,
              assertions,
            }),
            at,
            at,
          )
        }
      }
    }).immediate()

    return getTask(taskId) as Task
  }

  function recordSuggestions(input: RecordSuggestionsInput): SuggestionRecord[] {
    const now = input.now ?? new Date().toISOString()
    const shown: SuggestionRecord[] = []
    db.transaction(() => {
      clearSuggestionOrdinals.run(input.day)
      const seen = new Set<string>()
      for (const item of input.items) {
        const fingerprint = createHash('sha256')
          .update(`${item.action}\u0000${item.evidence}`)
          .digest('hex')
        if (seen.has(fingerprint)) continue
        seen.add(fingerprint)
        const existing = selectSuggestionByFingerprint.get(fingerprint) as SuggestionRow | undefined
        // 已采纳/已忽略的同一建议不再出现在日报里。
        if (existing !== undefined && existing.status !== 'pending') continue
        const ordinal = shown.length + 1
        if (existing !== undefined) {
          updateSuggestionOrdinal.run(input.day, ordinal, existing.id)
          shown.push(toSuggestion({ ...existing, digest_day: input.day, ordinal }))
        } else {
          const id = `sug_${fingerprint.slice(0, 10)}`
          insertSuggestion.run(id, fingerprint, input.day, ordinal, item.action, item.evidence, item.risk, now)
          const row = selectSuggestionById.get(id) as SuggestionRow
          shown.push(toSuggestion(row))
        }
      }
    }).immediate()
    return shown
  }

  function resolveSuggestion(ref: string): SuggestionRecord | null {
    const clean = ref.trim().replace(/^#/, '')
    if (clean === '') return null
    if (/^\d+$/.test(clean)) {
      const latest = selectLatestSuggestionDay.get() as { day: string | null }
      if (latest.day === null) return null
      const row = selectSuggestionByOrdinal.get(latest.day, Number(clean)) as SuggestionRow | undefined
      return row === undefined ? null : toSuggestion(row)
    }
    const id = clean.startsWith('sug_') ? clean : `sug_${clean}`
    const exact = selectSuggestionById.get(id) as SuggestionRow | undefined
    if (exact !== undefined) return toSuggestion(exact)
    const rows = selectSuggestionPrefix.all(`${id}%`) as SuggestionRow[]
    return rows.length === 1 ? toSuggestion(rows[0]) : null
  }

  function acceptSuggestion(id: string, taskId: string): SuggestionRecord | null {
    acceptSuggestionStmt.run(taskId, new Date().toISOString(), id)
    const row = selectSuggestionById.get(id) as SuggestionRow | undefined
    return row === undefined ? null : toSuggestion(row)
  }

  function ignoreSuggestion(id: string): SuggestionRecord | null {
    ignoreSuggestionStmt.run(new Date().toISOString(), id)
    const row = selectSuggestionById.get(id) as SuggestionRow | undefined
    return row === undefined ? null : toSuggestion(row)
  }

  function listSuggestions(options?: ListSuggestionsOptions): SuggestionRecord[] {
    const limit = options?.limit ?? 10
    const rows = options?.status === undefined
      ? listSuggestionsAll.all(limit)
      : listSuggestionsByStatus.all(options.status, limit)
    return (rows as SuggestionRow[]).map(toSuggestion)
  }

  function countSuggestions(input: SuggestionWindow): SuggestionStats {
    const row = countSuggestionsWindow.get(
      input.from.toISOString(),
      input.to.toISOString(),
    ) as { total: number; accepted: number; ignored: number; pending: number }
    return {
      total: Number(row.total),
      accepted: Number(row.accepted),
      ignored: Number(row.ignored),
      pending: Number(row.pending),
    }
  }

  /** Run in the current transaction when nested; otherwise open an immediate one. */
  const runInTransaction = <T>(fn: () => T): T => (
    db.inTransaction ? fn() : db.transaction(fn).immediate()
  )

  const store: TaskStore = {
    submitTask(input) {
      const { assertions = [], thread, ...createInput } = input
      return runInTransaction(() => {
        const origin = typeof createInput.originMsgId === 'string' ? createInput.originMsgId.trim() : ''
        if (origin !== '') {
          const existing = selectTaskByOriginMsgId.get(origin) as TaskRow | undefined
          if (existing !== undefined) return { task: toTask(existing), created: false }
        }
        const task = store.createTask(createInput)
        for (const assertion of assertions) store.addAssertion(task.id, assertion)
        store.bindThread({
          taskId: task.id,
          threadId: thread.threadId,
          relation: 'default_owner',
          anchorMsgId: thread.anchorMsgId ?? null,
        })
        return { task, created: true }
      })
    },

    createTask(input) {
      if (typeof input.intent !== 'string' || input.intent.trim() === '') {
        throw new TaskError('invalid-task', 'intent must not be empty')
      }
      if (input.intent.length > 500) {
        throw new TaskError('invalid-task', 'intent exceeds 500 characters')
      }
      if (!['R0', 'R1', 'R2', 'R3'].includes(input.riskLevel)) {
        throw new TaskError('invalid-task', `unknown risk level ${JSON.stringify(input.riskLevel)}`)
      }
      const priority = input.priority ?? 'human'
      if (priority !== 'human' && priority !== 'background') {
        throw new TaskError('invalid-task', `unknown priority ${JSON.stringify(priority)}`)
      }
      const maxAttempts = input.maxAttempts ?? 2
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
        throw new TaskError('invalid-task', 'maxAttempts must be an integer in 1..10')
      }
      const round = input.round ?? 1
      if (!Number.isInteger(round) || round < 1) {
        throw new TaskError('invalid-task', 'round must be a positive integer')
      }
      // Slice Y: a plan may declare non-file resources. Validate at creation so
      // a typo fails fast instead of parking the task forever at execution.
      if (input.plan !== undefined && input.plan !== null) {
        try {
          declaredResources(input.plan)
        } catch (error) {
          throw new TaskError(
            'invalid-task',
            `invalid plan.resources: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      const hold = typeof input.holdReason === 'string' && input.holdReason.trim() !== ''
      const basePlan = typeof input.plan === 'object' && input.plan !== null && !Array.isArray(input.plan)
        ? input.plan as Record<string, Json>
        : {}
      const plan: Json = hold
        ? { ...basePlan, frontDeskDraft: true }
        : input.plan ?? null
      const task: Task = {
        id: uuidv7(),
        projectId: optionalText(input.projectId, 'projectId'),
        conversationId: optionalText(input.conversationId, 'conversationId'),
        sessionId: optionalText(input.sessionId, 'sessionId'),
        startCursor: optionalText(input.startCursor, 'startCursor'),
        intent: input.intent.trim(),
        sourceText: optionalText(input.sourceText?.trim(), 'sourceText'),
        scope: normalizeScopeInput(input.scope),
        mode: input.mode === 'explore' || input.mode === 'diagnose' ? input.mode : 'execute',
        expert: optionalText(input.expert, 'expert'),
        riskLevel: input.riskLevel,
        priority,
        status: hold ? 'waiting_approval' : 'queued',
        plan,
        attempt: 0,
        maxAttempts,
        leaseOwner: null,
        leaseExpiresAt: null,
        correlationId: input.correlationId ?? uuidv7(),
        round,
        originMsgId: optionalText(input.originMsgId, 'originMsgId'),
        taskRef: null,
        suggestionId: optionalText(input.suggestionId, 'suggestionId'),
        isolation: 'serial',
        worktreePath: null,
        baseCommit: null,
        branch: null,
        mergeState: 'none',
        prepareState: 'none',
        preparedAt: null,
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      }

      // task_ref collision retries ≥3 times, then creation fails (15 §9.2).
      let inserted = false
      for (let attempt = 0; attempt < 4 && !inserted; attempt += 1) {
        task.taskRef = generateTaskRef()
        try {
          runInTransaction(() => {
            insertTask.run(
              task.id,
              task.projectId,
              task.conversationId,
              task.sessionId,
              task.startCursor,
              task.intent,
              task.sourceText ?? null,
              task.scope === null || task.scope === undefined ? null : JSON.stringify(task.scope),
              task.mode ?? 'execute',
              task.expert ?? null,
              task.riskLevel,
              task.priority,
              task.status,
              task.plan === null ? null : JSON.stringify(task.plan),
              task.maxAttempts,
              task.correlationId,
              task.round,
              task.originMsgId,
              task.taskRef,
              task.suggestionId ?? null,
              task.createdAt,
            )
            appendEvent(task.id, 'task.created', {
              riskLevel: task.riskLevel,
              round: task.round,
              intent: task.intent,
            })
            if (hold) {
              // Same shape `holdTask` uses, plus the reason so an operator can
              // tell a front-desk draft from an approval hold.
              appendEvent(task.id, 'task.waiting_approval', {
                from: 'queued',
                to: 'waiting_approval',
                reason: input.holdReason ?? 'front-desk-draft',
              })
            }
          })
          inserted = true
        } catch (error) {
          if (isOriginMsgIdUniqueViolation(error) && task.originMsgId !== null) {
            const existing = selectTaskByOriginMsgId.get(task.originMsgId) as TaskRow | undefined
            if (existing !== undefined) return toTask(existing)
          }
          if (!isUniqueViolation(error) || attempt === 3) throw error
        }
      }
      return task
    },

    adoptTask(taskId, input) {
      const current = getTask(taskId)
      if (current === null) throw new TaskError('not-found', `task ${taskId} not found`)
      // Slice BX: a front-desk draft parks in `waiting_approval` so the worker
      // cannot claim it before provenance is stamped. Only that marker is
      // adoptable from a non-queued state; real approval holds stay untouched.
      const draft = current.status === 'waiting_approval'
        && typeof current.plan === 'object'
        && current.plan !== null
        && !Array.isArray(current.plan)
        && (current.plan as Record<string, Json>).frontDeskDraft === true
      if (current.status !== 'queued' && !draft) {
        throw new TaskError(
          'invalid-transition',
          `adopt requires queued; ${taskId} is ${current.status}`,
        )
      }
      if (current.originMsgId !== null) return current
      const projectId = input.projectId === undefined ? current.projectId : optionalText(input.projectId, 'projectId')
      const conversationId = input.conversationId === undefined
        ? current.conversationId
        : optionalText(input.conversationId, 'conversationId')
      const riskLevel = input.riskLevel ?? current.riskLevel
      const round = input.round ?? current.round
      const result = adoptTaskStmt.run(
        input.originMsgId,
        input.correlationId,
        projectId,
        conversationId,
        riskLevel,
        round,
        taskId,
      )
      if (result.changes > 0) {
        appendEvent(taskId, 'task.adopted', {
          originMsgId: input.originMsgId,
          correlationId: input.correlationId,
          riskLevel,
        })
      }
      return getTask(taskId) as Task
    },

    getTask,

    recordSuggestions,

    resolveSuggestion,

    acceptSuggestion,

    ignoreSuggestion,

    listSuggestions,

    countSuggestions,

    recordUsage,

    dailyUsage,

    listTasks(filter) {
      const limit = filter?.limit === undefined ? undefined : Math.max(1, Math.floor(filter.limit))
      let rows: TaskRow[]
      if (filter?.status !== undefined) {
        rows = listTasksByStatus.all(filter.status) as TaskRow[]
      } else if (filter?.projectId !== undefined) {
        rows = listTasksByProject.all(filter.projectId) as TaskRow[]
      } else {
        rows = listTasksAll.all() as TaskRow[]
      }
      const tasks = rows.map(toTask)
      const filtered = filter?.status !== undefined && filter?.projectId !== undefined
        ? tasks.filter((task) => task.projectId === filter.projectId)
        : tasks
      return limit === undefined ? filtered : filtered.slice(0, limit)
    },

    claimTask(input) {
      const owner = requiredText(input.owner, 'owner')
      if (!Number.isInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw new TaskError('invalid-input', 'leaseMs must be a positive integer')
      }
      const maxBackgroundRunning = input.maxBackgroundRunning
      if (
        maxBackgroundRunning !== undefined
        && (!Number.isInteger(maxBackgroundRunning) || maxBackgroundRunning < 0)
      ) {
        throw new TaskError('invalid-input', 'maxBackgroundRunning must be a non-negative integer')
      }
      const now = input.now ?? new Date()
      const nowIso = now.toISOString()
      const starvationCutoff = new Date(now.getTime() - BACKGROUND_STARVATION_MS).toISOString()
      const leaseUntil = new Date(now.getTime() + input.leaseMs).toISOString()
      return db.transaction(() => {
        const candidate = (input.taskId === undefined
          ? selectWakeable.get(nowIso, starvationCutoff)
          : selectWakeableById.get(nowIso, input.taskId)) as
            { id: string; priority: string } | undefined
        if (candidate === undefined) return null
        if (candidate.priority === 'background' && maxBackgroundRunning !== undefined) {
          const running = (countRunningBackground.get() as { count: number }).count
          if (running >= maxBackgroundRunning) return null
        }
        const claimed = claimTaskRow.run(owner, leaseUntil, nowIso, candidate.id)
        if (claimed.changes !== 1) return null
        const task = getTask(candidate.id) as Task
        appendEvent(task.id, 'task.started', {
          owner,
          leaseExpiresAt: leaseUntil,
          attempt: task.attempt,
        })
        // A steered supplement was delivered into the intent; the claim is the
        // moment it is actually consumed.
        markInputsReadForTask.run(nowIso, candidate.id)
        return task
      }).immediate()
    },

    renewLease(input) {
      if (!Number.isInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw new TaskError('invalid-input', 'leaseMs must be a positive integer')
      }
      const now = input.now ?? new Date()
      const leaseUntil = new Date(now.getTime() + input.leaseMs).toISOString()
      return renewLeaseRow.run(leaseUntil, input.taskId, input.owner).changes === 1
    },

    requeueTask(input) {
      const task = getTask(input.taskId)
      if (task === null) throw new TaskError('invalid-task', `task ${input.taskId} not found`)
      assertTransition(task.status, 'queued')
      if (task.leaseOwner !== input.owner) {
        throw new TaskError('conflict', `task ${input.taskId} is leased by another worker`)
      }
      const now = input.now ?? new Date()
      const wakeAt = new Date(now.getTime() + Math.max(0, input.delayMs)).toISOString()
      db.transaction(() => {
        abortOpenCheckpointsStmt.run(now.toISOString(), input.taskId)
        const changed = requeueTaskRow.run(wakeAt, input.taskId, input.owner)
        if (changed.changes !== 1) {
          throw new TaskError('conflict', `task ${input.taskId} lost its lease`)
        }
        appendEvent(input.taskId, 'task.retried', {
          wakeAt,
          attempt: task.attempt,
          maxAttempts: task.maxAttempts,
          ...input.reason === undefined ? {} : { reason: input.reason },
        })
      }).immediate()
      return getTask(input.taskId) as Task
    },

    deferTask(input) {
      const task = getTask(input.taskId)
      if (task === null) throw new TaskError('invalid-task', `task ${input.taskId} not found`)
      assertTransition(task.status, 'queued')
      if (task.leaseOwner !== input.owner) {
        throw new TaskError('conflict', `task ${input.taskId} is leased by another worker`)
      }
      const now = input.now ?? new Date()
      const wakeAt = new Date(now.getTime() + Math.max(0, input.delayMs)).toISOString()
      db.transaction(() => {
        const changed = deferTaskRow.run(wakeAt, input.taskId, input.owner)
        if (changed.changes !== 1) {
          throw new TaskError('conflict', `task ${input.taskId} lost its lease`)
        }
        appendEvent(input.taskId, 'task.deferred', {
          wakeAt,
          reason: input.reason,
          ...input.blocking === undefined ? {} : { blocking: input.blocking as unknown as Json },
        })
      }).immediate()
      return getTask(input.taskId) as Task
    },

    recoverExpiredLeases(input) {
      const now = (input?.now ?? new Date()).toISOString()
      const limit = Math.max(1, Math.floor(input?.limit ?? 50))
      const requeued: string[] = []
      const failed: string[] = []
      const expired = listExpiredLeases.all(now, limit) as Array<{
        id: string
        attempt: number
        max_attempts: number
        lease_expires_at: string | null
      }>
      for (const row of expired) {
        // Slice CC (T-D4): say what the interrupted attempt may have done
        // before closing it. Open checkpoints mean an unfinished step — they
        // are an approximation of "side effects may exist", never a promise.
        const open = countOpenCheckpoints.get(row.id) as { n: number }
        const sideEffects: 'possible' | 'none' = Number(open.n) > 0 ? 'possible' : 'none'
        // The attempt that owned this lease is gone. Its open step boundaries
        // must be closed as aborted, otherwise a retry leaves an orphan `open`
        // checkpoint forever and a later rollback has no clear edge
        // (2026-11-27 实测：重启后 attempt 1 的 checkpoint 一直 open).
        abortOpenCheckpointsStmt.run(now, row.id)
        if (row.attempt < row.max_attempts) {
          const changed = recoverExpiredRow.run(row.id, now)
          if (changed.changes === 1) {
            appendEvent(row.id, 'task.recovered', {
              phase: 'lease-expired',
              attempt: row.attempt,
              action: 'requeued',
              sideEffects,
            })
            appendEvent(row.id, 'task.retried', {
              reason: row.lease_expires_at === null ? 'lease-missing' : 'lease-expired',
              attempt: row.attempt,
            })
            requeued.push(row.id)
          }
          continue
        }
        appendEvent(row.id, 'task.recovered', {
          phase: 'lease-expired',
          attempt: row.attempt,
          action: 'failed',
          sideEffects,
        })
        // Out of attempts: terminal, with a receipt — never silently stuck.
        doTransition(row.id, {
          to: 'failed',
          summary: `lease expired after ${row.attempt} attempt(s)\n` +
            recoveryNote(row.attempt, sideEffects),
          reason: 'lease-expired',
        })
        failed.push(row.id)
      }
      return { requeued, failed }
    },

    auditLifecycle(input) {
      const checkedAt = (input?.now ?? new Date()).toISOString()
      const limit = Math.max(1, Math.floor(input?.limit ?? 200))
      const findings: LifecycleFinding[] = []

      for (const row of auditRunningWithoutLease.all(limit) as Array<{ id: string }>) {
        findings.push({
          kind: 'running-without-lease',
          taskId: row.id,
          detail: 'running row has no lease; nobody owns or reclaims it',
        })
      }
      for (const row of auditExpiredLease.all(checkedAt, limit) as Array<{ id: string; lease_expires_at: string }>) {
        findings.push({
          kind: 'expired-lease',
          taskId: row.id,
          detail: `lease expired at ${row.lease_expires_at}; recovery has not run yet`,
        })
      }
      for (const row of auditStuckQueued.all(limit) as Array<{
        id: string
        attempt: number
        max_attempts: number
      }>) {
        findings.push({
          kind: 'stuck-queued',
          taskId: row.id,
          detail: `attempt ${row.attempt}/${row.max_attempts}; claimTask can never pick this row`,
        })
      }
      for (const row of auditEventSeqGap.all(limit) as Array<{
        task_id: string
        max_seq: number
        n: number
      }>) {
        findings.push({
          kind: 'event-seq-gap',
          taskId: row.task_id,
          detail: `max(seq)=${row.max_seq} but ${row.n} event row(s); the trail has a gap`,
        })
      }
      for (const row of auditTerminalWithoutReceipt.all(limit) as Array<{ id: string; status: string }>) {
        findings.push({
          kind: 'terminal-without-receipt',
          taskId: row.id,
          detail: `terminal ${row.status} row has no receipt`,
        })
      }

      const counts: Record<LifecycleFindingKind, number> = {
        'running-without-lease': 0,
        'expired-lease': 0,
        'stuck-queued': 0,
        'event-seq-gap': 0,
        'terminal-without-receipt': 0,
      }
      for (const finding of findings) counts[finding.kind] += 1

      return { checkedAt, findings, counts }
    },

    transition(taskId, input) {
      return doTransition(taskId, input)
    },

    projectRoot(projectId) {
      if (projectId === null) return null
      try {
        const row = db.prepare('SELECT root_path FROM projects WHERE id = ?').get(projectId) as
          | { root_path: string }
          | undefined
        return row?.root_path ?? null
      } catch {
        // Standalone task stores (tests, tools) may not carry the projects table.
        return null
      }
    },

    pendingAgentRagReports(input) {
      const at = (input?.now ?? new Date()).toISOString()
      const limit = Math.max(1, Math.min(100, Math.floor(input?.limit ?? 20)))
      return (listAgentRagReports.all(at, limit) as Array<{
        id: string
        task_id: string
        payload_json: string
        attempts: number
        next_attempt_at: string
        delivered_at: string | null
        last_error: string | null
        created_at: string
      }>).map((row) => ({
        id: row.id,
        taskId: row.task_id,
        payloadJson: row.payload_json,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        deliveredAt: row.delivered_at,
        lastError: row.last_error,
        createdAt: row.created_at,
      }))
    },

    markAgentRagReportDelivered(id, at = new Date()) {
      markAgentRagReportDone.run(at.toISOString(), id)
    },

    retryAgentRagReport(input) {
      retryAgentRagReportRow.run(input.nextAttemptAt, input.error.slice(0, 500), input.id)
    },

    addAssertion(taskId, assertion) {
      if (getTask(taskId) === null) {
        throw new TaskError('invalid-task', `task ${taskId} not found`)
      }
      const id = uuidv7()
      insertAssertion.run(id, taskId, assertion.kind, JSON.stringify(assertion.spec))
      return toAssertion(selectAssertion.get(id) as AssertionRow)
    },

    listAssertions(taskId) {
      return (listAssertionsStmt.all(taskId) as AssertionRow[]).map(toAssertion)
    },

    setAssertionResult(assertionId, result) {
      const changes = setResult.run(
        result.status,
        result.evidence === null ? null : JSON.stringify(result.evidence),
        result.checkedAt,
        assertionId,
      ).changes
      if (changes === 0) throw new TaskError('invalid-assertion', `assertion ${assertionId} not found`)
      return toAssertion(selectAssertion.get(assertionId) as AssertionRow)
    },

    recordStartCursor,

    appendEvent(taskId, type, payload) {
      if (getTask(taskId) === null) {
        throw new TaskError('invalid-task', `task ${taskId} not found`)
      }
      return appendEvent(taskId, type, payload)
    },

    listEvents(taskId, limit) {
      const events = (listEventsStmt.all(taskId) as EventRow[]).map(toEvent)
      if (limit === undefined) return events
      return events.slice(0, Math.max(1, Math.floor(limit)))
    },

    latestEvent(taskId) {
      const row = latestEventStmt.get(taskId) as EventRow | undefined
      return row === undefined ? null : toEvent(row)
    },

    pauseReason(taskId) {
      const row = latestPauseStmt.get(taskId) as { payload_json: string | null } | undefined
      if (row === undefined) return null
      const payload = parseJson(row.payload_json)
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
      const reason = (payload as JsonObject).reason
      return typeof reason === 'string' && reason !== '' ? reason : null
    },

    writeReceipt,

    listReceipts(taskId) {
      return (listReceiptsStmt.all(taskId) as ReceiptRow[]).map(toReceipt)
    },

    pendingReceipts(limit) {
      const capped = limit === undefined ? 50 : Math.max(1, Math.floor(limit))
      return (listPendingReceiptsStmt.all(capped) as PendingReceiptRow[]).map((row) => ({
        ...toReceipt(row),
        threadId: row.thread_id,
        taskRef: row.task_ref,
        status: row.status,
      }))
    },

    markReceiptDelivered(id, externalMsgId) {
      if (typeof externalMsgId !== 'string' || externalMsgId.trim() === '') {
        throw new TaskError('invalid-input', 'externalMsgId must not be empty')
      }
      const row = selectReceipt.get(id) as ReceiptRow | undefined
      if (row === undefined) throw new TaskError('not-found', `receipt ${id} not found`)
      if (row.delivered_at === null) {
        markReceiptDeliveredStmt.run(new Date().toISOString(), externalMsgId.trim(), id)
      }
      return toReceipt(selectReceipt.get(id) as ReceiptRow)
    },

    bindThread(input) {
      if (input.relation !== 'default_owner' && input.relation !== 'anchor') {
        throw new TaskError('invalid-input', `unknown relation ${JSON.stringify(input.relation)}`)
      }
      if (typeof input.threadId !== 'string' || input.threadId.trim() === '') {
        throw new TaskError('invalid-input', 'threadId must not be empty')
      }
      const anchorMsgId = optionalText(input.anchorMsgId, 'anchorMsgId')
      if (input.relation === 'anchor' && anchorMsgId === null) {
        throw new TaskError('invalid-input', 'anchor subscriptions require anchorMsgId')
      }
      if (getTask(input.taskId) === null) {
        throw new TaskError('not-found', `task ${input.taskId} not found`)
      }

      // Idempotent on the same live key (15 §9.7).
      const existing = selectLiveThreadKey.get(
        input.taskId,
        input.threadId,
        input.relation,
        anchorMsgId ?? '',
      ) as TaskThreadRow | undefined
      if (existing !== undefined) return toTaskThread(existing)

      // A finished task still holds its default_owner so AR37 wake and rollback
      // keep a live subscription; but it must not block the chat's next task.
      // A `paused` owner (approval rejected, and with no resume entry yet) is in
      // the same position: release it when the chat starts something new instead
      // of at pause time, so an explicit resume still finds its binding.
      if (input.relation === 'default_owner') {
        const live = selectLiveDefaultOwner.all(input.threadId) as Array<
          TaskThreadRow & { status: TaskStatus }
        >
        for (const owner of live) {
          if (owner.task_id === input.taskId) continue
          if (!isTerminal(owner.status) && owner.status !== 'paused') continue
          releaseThreadsByPair.run(
            new Date().toISOString(),
            'superseded',
            owner.task_id,
            input.threadId,
          )
        }
      }

      const row: TaskThreadRow = {
        id: uuidv7(),
        task_id: input.taskId,
        thread_id: input.threadId,
        relation: input.relation,
        anchor_msg_id: anchorMsgId,
        created_at: new Date().toISOString(),
        released_at: null,
        release_reason: null,
      }
      try {
        insertThread.run(
          row.id,
          row.task_id,
          row.thread_id,
          row.relation,
          row.anchor_msg_id,
          row.created_at,
        )
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        const raced = selectLiveThreadKey.get(
          input.taskId,
          input.threadId,
          input.relation,
          anchorMsgId ?? '',
        ) as TaskThreadRow | undefined
        if (raced !== undefined) return toTaskThread(raced)
        // A second live default_owner on the same thread is never preempted.
        throw new TaskError(
          'conflict',
          `thread ${input.threadId} already has a live default owner (15 §9.6)`,
        )
      }
      return toTaskThread(selectThread.get(row.id) as TaskThreadRow)
    },

    releaseThread(input) {
      const reasons: readonly ThreadReleaseReason[] = ['handback', 'stopped', 'superseded', 'failed']
      if (!reasons.includes(input.reason)) {
        throw new TaskError('invalid-input', `unknown release reason ${JSON.stringify(input.reason)}`)
      }
      const at = new Date().toISOString()
      const released = db.transaction(() => {
        const live = selectLiveByPair.all(input.taskId, input.threadId) as TaskThreadRow[]
        if (live.length === 0) return []
        releaseThreadsByPair.run(at, input.reason, input.taskId, input.threadId)
        return live.map((row) => toTaskThread({
          ...row,
          released_at: at,
          release_reason: input.reason,
        }))
      }).immediate()
      return released
    },

    occupancy(threadId) {
      const live: string[] = []
      const wakeable: string[] = []
      let defaultOwnerTaskId: string | null = null
      for (const row of selectOccupancy.all(threadId) as OccupancyRow[]) {
        if (row.relation === 'default_owner' && defaultOwnerTaskId === null) {
          defaultOwnerTaskId = row.task_id
        }
        if (isTerminal(row.status)) {
          if (row.status === 'succeeded' && !wakeable.includes(row.task_id)) wakeable.push(row.task_id)
        } else if (!live.includes(row.task_id)) {
          live.push(row.task_id)
        }
      }
      return { defaultOwnerTaskId, live, wakeable }
    },

    listTaskThreads(filter) {
      const rows = filter?.taskId !== undefined
        ? listThreadsByTask.all(filter.taskId) as TaskThreadRow[]
        : filter?.threadId !== undefined
          ? listThreadsByThread.all(filter.threadId) as TaskThreadRow[]
          : listThreadsAll.all() as TaskThreadRow[]
      const threads = rows.map(toTaskThread)
      return filter?.liveOnly === true
        ? threads.filter((thread) => thread.releasedAt === null)
        : threads
    },

    recentThreadResults(taskId, limit = 2) {
      const capped = Math.min(Math.max(Math.trunc(limit), 0), 10)
      if (capped === 0) return []
      const threadIds = (listThreadsByTask.all(taskId) as TaskThreadRow[])
        .map((row) => row.thread_id)
        .filter((id, index, all) => all.indexOf(id) === index)
      if (threadIds.length === 0) return []
      // Only terminal receipts are written, one per round, so the join cannot
      // duplicate a task. `round = t.round` keeps a re-run's older summary out
      // of the context.
      const marks = threadIds.map(() => '?').join(', ')
      const rows = db.prepare(`
        SELECT t.id AS task_id, t.task_ref, t.finished_at, r.summary
          FROM tasks t
          JOIN receipts r ON r.task_id = t.id AND r.round = t.round
         WHERE t.status = 'succeeded'
           AND t.id <> ?
           AND t.finished_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM task_threads tt
              WHERE tt.task_id = t.id AND tt.thread_id IN (${marks})
           )
         ORDER BY t.finished_at DESC, t.created_at DESC
         LIMIT ?
      `).all(taskId, ...threadIds, capped) as ThreadResultRow[]
      return rows.map((row) => ({
        taskId: row.task_id,
        taskRef: row.task_ref,
        finishedAt: row.finished_at,
        summary: row.summary,
      }))
    },

    enqueueInput(input) {
      if (typeof input.inboxId !== 'string' || input.inboxId.trim() === '') {
        throw new TaskError('invalid-input', 'inboxId must not be empty')
      }
      const task = getTask(input.taskId)
      if (task === null) throw new TaskError('not-found', `task ${input.taskId} not found`)

      const existing = selectInputByDedup.get(input.taskId, input.inboxId) as TaskInputRow | undefined
      if (existing !== undefined) return toTaskInput(existing)

      const id = uuidv7()
      try {
        // round always comes from the task, never from the caller (15 §9.1).
        insertInput.run(id, input.taskId, input.inboxId, task.round, new Date().toISOString())
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        const raced = selectInputByDedup.get(input.taskId, input.inboxId) as TaskInputRow | undefined
        if (raced === undefined) throw error
        return toTaskInput(raced)
      }
      return toTaskInput(selectInput.get(id) as TaskInputRow)
    },

    pendingInputs(taskId) {
      return (listPendingInputs.all(taskId) as TaskInputRow[]).map(toTaskInput)
    },

    markInputDelivered(id) {
      const row = selectInput.get(id) as TaskInputRow | undefined
      if (row === undefined) throw new TaskError('not-found', `task input ${id} not found`)
      if (row.status === 'delivered' || row.status === 'read') return toTaskInput(row)
      if (row.status !== 'pending') {
        throw new TaskError('conflict', `cannot deliver a ${row.status} task input`)
      }
      markDeliveredStmt.run(new Date().toISOString(), id)
      return toTaskInput(selectInput.get(id) as TaskInputRow)
    },

    markInputRead(id) {
      const row = selectInput.get(id) as TaskInputRow | undefined
      if (row === undefined) throw new TaskError('not-found', `task input ${id} not found`)
      if (row.status === 'read') return toTaskInput(row)
      if (row.status !== 'delivered') {
        throw new TaskError('conflict', `cannot read a ${row.status} task input`)
      }
      markReadStmt.run(new Date().toISOString(), id)
      return toTaskInput(selectInput.get(id) as TaskInputRow)
    },

    wakeTask,

    holdForApproval,
    parkForInput,

    resumeFromApproval,

    resumeTask,

    steerTask,

    beginCheckpoint,

    getCheckpoint(id) {
      const row = selectCheckpoint.get(id) as CheckpointRow | undefined
      return row === undefined ? null : toCheckpoint(row)
    },

    listCheckpoints(taskId) {
      return (listCheckpointsStmt.all(taskId) as CheckpointRow[]).map(toCheckpoint)
    },

    closeCheckpoint,

    setIsolation(taskId, patch) {
      const current = selectTask.get(taskId) as TaskRow | undefined
      if (current === undefined) throw new TaskError('not-found', `task ${taskId} not found`)
      const next = {
        isolation: patch.isolation ?? current.isolation,
        worktreePath: patch.worktreePath === undefined ? current.worktree_path : patch.worktreePath,
        baseCommit: patch.baseCommit === undefined ? current.base_commit : patch.baseCommit,
        branch: patch.branch === undefined ? current.branch : patch.branch,
        mergeState: patch.mergeState ?? current.merge_state,
        prepareState: patch.prepareState ?? current.prepare_state,
        preparedAt: patch.preparedAt === undefined ? current.prepared_at : patch.preparedAt,
      }
      // SQLite cannot express "worktree ⇒ path/base/branch" across ALTER'd
      // columns, so the module API refuses the partial state instead of guessing.
      if (next.isolation === 'worktree' && (next.worktreePath === null || next.baseCommit === null || next.branch === null)) {
        throw new TaskError('invalid-task', 'worktree isolation needs worktreePath, baseCommit and branch')
      }
      if (next.prepareState !== 'none' && next.isolation !== 'worktree') {
        throw new TaskError('invalid-task', 'prepare state is only meaningful for worktree isolation')
      }
      // 15 §10.5: merge progress is a separate post-terminal dimension with its
      // own allowlist; `none → merged` (skipping `pending`) is not a legal edge.
      if (next.mergeState !== current.merge_state) {
        assertMergeTransition(current.merge_state, next.mergeState)
      }
      if (next.mergeState !== 'none' && next.isolation !== 'worktree') {
        throw new TaskError('invalid-task', 'merge state is only meaningful for worktree isolation')
      }
      updateIsolation.run(
        next.isolation,
        next.worktreePath,
        next.baseCommit,
        next.branch,
        next.mergeState,
        next.prepareState,
        next.preparedAt,
        taskId,
      )
      return toTask(selectTask.get(taskId) as TaskRow)
    },

    acquireResourceLocks(input) {
      const task = selectTask.get(input.taskId) as TaskRow | undefined
      if (task === undefined) throw new TaskError('not-found', `task ${input.taskId} not found`)
      const ttlSec = checkLockTtl(input.ttlSec)
      const keys = normalizeResourceKeys(input.keys)
      const at = input.now ?? new Date()
      const nowIso = at.toISOString()
      const expiresAt = new Date(at.getTime() + ttlSec * 1_000).toISOString()

      const run = db.transaction((): AcquireResourceLocksResult => {
        // 15 §10.4: 失租即释放。Sweep before reading so an expired row never
        // blocks a new holder, even if nobody called release on it.
        releaseExpiredLocks.run(nowIso, nowIso)
        const conflicts: ResourceLockConflict[] = []
        for (const key of keys) {
          const row = selectLiveLock.get(key) as ResourceLockRow | undefined
          // Same task re-acquiring is idempotent: a resumed attempt (or a new
          // worker that took over the lease) must not conflict with itself.
          if (row !== undefined && row.task_id !== input.taskId) {
            conflicts.push({ key, taskId: row.task_id, leaseExpiresAt: row.lease_expires_at })
          }
        }
        if (conflicts.length > 0) return { acquired: [], conflicts, expiresAt }

        const acquired: ResourceLock[] = []
        for (const key of keys) {
          const row = selectLiveLock.get(key) as ResourceLockRow | undefined
          if (row !== undefined) {
            extendLock.run(expiresAt, row.id)
            acquired.push(toResourceLock(selectLock.get(row.id) as ResourceLockRow))
            continue
          }
          const id = uuidv7()
          insertLock.run(id, key, input.taskId, input.owner ?? null, expiresAt, nowIso)
          acquired.push(toResourceLock(selectLock.get(id) as ResourceLockRow))
        }
        return { acquired, conflicts: [], expiresAt }
      })
      return run.immediate()
    },

    heartbeatResourceLocks(input) {
      const ttlSec = checkLockTtl(input.ttlSec)
      const ids = checkLockIds(input.lockIds)
      const at = input.now ?? new Date()
      const nowIso = at.toISOString()
      const expiresAt = new Date(at.getTime() + ttlSec * 1_000).toISOString()

      const run = db.transaction((): HeartbeatResourceLocksResult => {
        releaseExpiredLocks.run(nowIso, nowIso)
        const liveIds: string[] = []
        for (const id of ids) {
          const row = selectLock.get(id) as ResourceLockRow | undefined
          if (row === undefined || row.released_at !== null) continue
          extendLock.run(expiresAt, id)
          liveIds.push(id)
        }
        return { extended: liveIds.length, liveIds, expiresAt }
      })
      return run.immediate()
    },

    releaseResourceLocks(lockIds, at) {
      if (!Array.isArray(lockIds) || lockIds.length === 0) return 0
      const stamp = (at ?? new Date()).toISOString()
      let released = 0
      const run = db.transaction(() => {
        for (const id of lockIds) released += releaseLock.run(stamp, id).changes
      })
      run.immediate()
      return released
    },

    releaseTaskResourceLocks(taskId, at) {
      return releaseTaskLocks.run((at ?? new Date()).toISOString(), taskId).changes
    },

    listResourceLocks(filter) {
      const nowIso = (filter?.now ?? new Date()).toISOString()
      const rows = filter?.includeReleased === true
        ? filter.taskId === undefined
          ? listLocksAll.all()
          : listTaskLocksAll.all(filter.taskId)
        : filter?.taskId === undefined
          ? listLocksLive.all(nowIso)
          : listTaskLocksLive.all(filter.taskId, nowIso)
      return (rows as ResourceLockRow[]).map(toResourceLock)
    },

    close() {
      db.close()
    },
  }
  return store
}
