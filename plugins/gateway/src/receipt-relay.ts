/**
 * Receipt closure: ⑤ writes a `receipt`, ① announces it and settles it.
 *
 * ① never reads ⑤'s tables (AR33): the port below is implemented by the host
 * on top of ⑤'s `pendingReceipts` / `markReceiptDelivered`. The relay turns
 * each undelivered receipt into one outbox row (deduplicated by receipt id),
 * and `settle` is called from the dispatcher's `onSent` hook once the channel
 * returns an `external_msg_id`.
 *
 * L3 recovery: because the row is marked `sent` before `onSent` runs, a crash
 * (or a throwing hook) leaves a delivered row with an unsettled receipt. The
 * next pump sees that `sent` row and settles it with the row's own
 * `external_msg_id` — never by sending again. A row that exhausted its retries
 * (`failed`) is reported as `stuck` instead of being counted as enqueued, so a
 * dead delivery is visible rather than silently retried forever.
 *
 * A receipt without a live thread (e.g. a Web-only task) is skipped instead of
 * being sent nowhere; it stays pending in ⑤ for a later channel (docs/15 §9.6).
 */

import type { OutboxItem } from './model.js'
import type { GatewayStore } from './store.js'
import type { PresentationMeta } from './presentation.js'
import {
  composeOutboundSafe,
  presentationPayload,
  spillExcerpt,
  taskOutcomeLabel,
  taskResultDraft,
  taskStatusLabel,
} from './presentation.js'

export interface TaskReceipt {
  id: string
  taskId: string
  round: number | null
  summary: string
  evidenceLocator: string | null
  /** Slice CD (P1-3): compact locators behind the conclusion. */
  evidenceRefs?: string[] | null
  threadId: string | null
  createdAt: string
  /** L4: joined by ⑤ so the chat copy can name the task instead of a bare body. */
  taskRef?: string | null
  /** L4: terminal status (`succeeded` / `failed` / `cancelled`) for the header. */
  status?: string | null
  /**
   * Slice CC (T-D1): the frozen receipt outcome (`ready` / `failed` /
   * `dropped`, …). When present it wins over `status`, so a cancelled task
   * reads "已取消" even if its terminal status moved on.
   */
  outcome?: string | null
  /** P6-2: structured failure context, joined by the host from telemetry. */
  failurePhase?: string | null
  errorCode?: string | null
  failureKind?: string | null
  attempt?: number | null
  traceId?: string | null
}

/** `TaskReceiptApi` as implemented by ⑤ (`@dsh-wfxm/tasks`). */
export interface TaskReceiptPort {
  pendingReceipts(limit?: number): TaskReceipt[]
  markReceiptDelivered(id: string, externalMsgId: string): unknown
}

/**
 * Slice AS (A4): turns an over-long receipt into a local file the channel can
 * upload. Implemented by the host (redaction + `outbox-files/`); ① only calls.
 */
export interface SpillPort {
  write(input: { name: string; content: string }): { path: string; name: string }
}

export interface ReceiptRelayOptions {
  store: GatewayStore
  receipts: TaskReceiptPort
  /** Outbox topic; defaults to `task.receipt`. */
  topic?: string
  /** Max receipts scanned per `pump`; defaults to 20. */
  limit?: number
  /** Absent/null keeps every receipt as inline text. */
  spill?: SpillPort | null
  /** Receipt bodies longer than this spill to a file; `0` disables spilling. */
  spillThresholdChars?: number
  /**
   * L3: called when an outbox row already went out but the receipt was never
   * settled (crash / throwing hook). Runs before `settle` so a failure here
   * keeps the receipt pending for the next pump instead of losing the anchor.
   */
  onReplayed?: (input: { receipt: TaskReceipt; item: OutboxItem; externalMsgId: string }) => void
  /**
   * Slice BT: compose before `enqueueOutbox` (default on). `false` keeps the
   * pre-BT copy so a rollback needs only a restart.
   */
  presentation?: boolean
  /** Slice BT observability: metadata only, never the body. */
  onPresented?: (meta: PresentationMeta) => void
  /**
   * docs/29 P1-2: called once for a failed receipt before its outbox row is
   * inserted. The host records the incident + evidence bundle here; a throw is
   * swallowed so evidence capture can never block the receipt.
   */
  onReceiptFailed?: (receipt: TaskReceipt) => void
}

/** Chat-side excerpt when the body went to a file. */
export const SPILL_EXCERPT_CHARS = 300

export interface ReceiptRelayReport {
  scanned: number
  /** A deliverable row was ensured: newly inserted, or already `pending`. */
  enqueued: number
  /** The row was already `sent`; the receipt was settled from that message. */
  recovered: number
  /** The row is `failed` (retries exhausted) and needs an operator requeue. */
  stuck: number
  skippedNoThread: number
}

export interface ReceiptRelay {
  pump(limit?: number): ReceiptRelayReport
  settle(receiptId: string, externalMsgId: string): void
  /** Reads the receipt id out of one of this relay's outbox payloads. */
  receiptIdOf(item: { topic: string; payload: unknown }): string | null
}

export const RECEIPT_TOPIC = 'task.receipt'

/** L4: chat-side terminal word; unknown/legacy rows degrade to "已结束". */
function outcomeLabel(outcome: string | null | undefined): string | null {
  switch (outcome) {
    case 'ready': return '已完成'
    // docs/16 §12.270: settled but the intent was not met — never "已完成".
    case 'needs_review': return '待复核'
    case 'failed': return '失败'
    case 'dropped': return '已取消'
    // A parked task is resumable; the header must not claim it ended.
    case 'blocked': return '已暂停'
    // T-D12: non-terminal receipt words (normally not delivered to chat).
    case 'progress': return '进行中'
    case 'waiting_input': return '等待补充'
    case 'waiting_approval': return '等待审批'
    default: return null
  }
}

function statusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'succeeded': return '已完成'
    case 'needs_review': return '待复核'
    case 'failed': return '失败'
    case 'cancelled': return '已取消'
    default: return '已结束'
  }
}

/**
 * L4: a receipt must say *which* task and *how it ended*, and a failure must
 * offer a next step. The raw `summary` is kept untouched for other consumers.
 */
function evidenceRefsOf(receipt: TaskReceipt): string[] {
  const refs = Array.isArray(receipt.evidenceRefs)
    ? receipt.evidenceRefs.filter((ref) => typeof ref === 'string' && ref.trim() !== '')
    : []
  if (refs.length > 0) return refs.slice(0, 5)
  return typeof receipt.evidenceLocator === 'string' && receipt.evidenceLocator !== ''
    ? [receipt.evidenceLocator]
    : []
}

/**
 * Slice CD (P1-3): a `ready` conclusion with no locator is marked instead of
 * pretending it was verified. Failures keep the P6-2 four-line copy.
 */
function evidenceLine(receipt: TaskReceipt): string | null {
  const refs = evidenceRefsOf(receipt)
  if (refs.length > 0) return `证据：${refs.join('；')}`
  return receipt.outcome === 'ready' || receipt.outcome === 'needs_review'
    ? '证据：未提供（结论待复核）'
    : null
}

function receiptHead(receipt: TaskReceipt): string {
  const ref = receipt.taskRef ?? receipt.taskId.slice(0, 8)
  return `任务 ${ref} ${outcomeLabel(receipt.outcome) ?? statusLabel(receipt.status)}。`
}

const PHASE_LABELS: Record<string, string> = {
  ingest: '接入',
  task: '任务',
  attempt: '尝试',
  execute: '执行',
  tool: '工具调用',
  verify: '验证',
  isolation: '隔离',
  merge: '合并',
  deliver: '投递',
}

/** Short chat handle; `/diag` prints the full trace id. */
function shortTrace(traceId: string | null | undefined): string | null {
  if (typeof traceId !== 'string' || traceId === '') return null
  return `tr_${traceId.replace(/-/g, '').slice(0, 8)}`
}

/**
 * P6-2 failure copy: at most four lines — task, phase, code, trace. Legacy
 * receipts without structured fields keep the old summary + retry hint.
 */
function failureText(receipt: TaskReceipt): string {
  const lines = [receiptHead(receipt)]
  if (typeof receipt.failurePhase === 'string' && receipt.failurePhase !== '') {
    lines.push(`阶段：${PHASE_LABELS[receipt.failurePhase] ?? receipt.failurePhase}`)
  }
  if (typeof receipt.errorCode === 'string' && receipt.errorCode !== '') {
    const kind = receipt.failureKind !== null
      && receipt.failureKind !== undefined
      && receipt.failureKind !== receipt.errorCode
      ? `（${receipt.failureKind}）`
      : ''
    lines.push(`原因：${receipt.errorCode}${kind}`)
  }
  const trace = shortTrace(receipt.traceId)
  if (trace !== null) lines.push(`追踪：${trace}`)
  const evidence = typeof receipt.evidenceRefs !== 'undefined'
    && Array.isArray(receipt.evidenceRefs)
    && receipt.evidenceRefs.length > 0
    ? `证据：${receipt.evidenceRefs.slice(0, 5).join('；')}`
    : null
  if (evidence !== null) lines.push(evidence)
  if (lines.length === 1) {
    lines.push(receipt.summary.trim())
  }
  if (lines.length < 4) lines.push('如需重试，请补充要求后重新发送。')
  return lines.slice(0, 4).join('\n')
}

function receiptText(receipt: TaskReceipt): string {
  if (isFailedReceipt(receipt)) {
    return failureText(receipt)
  }
  const lines = [receiptHead(receipt), receipt.summary.trim()]
  const evidence = evidenceLine(receipt)
  if (evidence !== null) lines.push(evidence)
  return lines.join('\n')
}

function isFailedReceipt(receipt: TaskReceipt): boolean {
  return receipt.outcome === 'failed' || (receipt.outcome == null && receipt.status === 'failed')
}

/**
 * docs/29 D2: failed outbox rows carry the same short handle the owner sees, so
 * quoting that message can be traced back without a database lookup by hand.
 */
function incidentRefOf(receipt: TaskReceipt): string {
  return shortTrace(receipt.traceId) ?? receipt.taskRef ?? receipt.taskId.slice(0, 8)
}

function receiptIdFromPayload(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const value = (payload as Record<string, unknown>).receiptId
  return typeof value === 'string' && value !== '' ? value : null
}

export function createReceiptRelay(options: ReceiptRelayOptions): ReceiptRelay {
  const { store, receipts } = options
  const topic = options.topic ?? RECEIPT_TOPIC
  const defaultLimit = options.limit ?? 20
  const spill = options.spill ?? null
  const spillThreshold = options.spillThresholdChars ?? 0

  /**
   * A spill failure must not lose the receipt: falling back to inline text is
   * always deliverable, and the chat copy says the attachment is missing.
   *
   * docs/16 §12.279（F18）：正文被 `factChars` 逐条裁掉时长度很短，但内容已经丢了
   * ——只按「摘要超长」判定会漏掉它，用户既读不到结论也点不开任何东西。所以只要
   * 组合结果报告 `truncated` 且摘要本身还有可读内容，就同样落盘。
   */
  const spillOf = (receipt: TaskReceipt, lossy: boolean): { path: string; name: string } | null => {
    if (spill === null || spillThreshold <= 0) return null
    const tooLong = receipt.summary.length > spillThreshold
    const clipped = lossy && receipt.summary.length > SPILL_EXCERPT_CHARS
    if (!tooLong && !clipped) return null
    try {
      return spill.write({ name: `receipt-${receipt.id}.md`, content: receipt.summary })
    } catch {
      return null
    }
  }

  const settle = (receiptId: string, externalMsgId: string): void => {
    receipts.markReceiptDelivered(receiptId, externalMsgId)
  }

  return {
    pump(limit) {
      const report: ReceiptRelayReport = {
        scanned: 0,
        enqueued: 0,
        recovered: 0,
        stuck: 0,
        skippedNoThread: 0,
      }
      for (const receipt of receipts.pendingReceipts(limit ?? defaultLimit)) {
        report.scanned += 1
        if (receipt.threadId === null || store.getThread(receipt.threadId) === null) {
          report.skippedNoThread += 1
          continue
        }
        const dedupeKey = `task-receipt:${receipt.id}`
        const existing = store.findOutboxByDedupe(dedupeKey)
        if (existing !== null && existing.status === 'sent' && existing.externalMsgId !== null) {
          // C1: the message went out but the receipt was never settled. Rebuild
          // the anchor first (host hook), then settle; a throw here keeps the
          // receipt pending so the next pump retries instead of losing it.
          try {
            options.onReplayed?.({
              receipt,
              item: existing,
              externalMsgId: existing.externalMsgId,
            })
          } catch {
            report.stuck += 1
            continue
          }
          settle(receipt.id, existing.externalMsgId)
          report.recovered += 1
          continue
        }
        if (existing !== null && existing.status === 'failed') {
          // C2: retries are exhausted; only an operator requeue can revive it.
          report.stuck += 1
          continue
        }
        if (existing !== null) {
          // Pending (possibly waiting for a retry): the unique dedupe key
          // already guarantees exactly one row.
          report.enqueued += 1
          continue
        }
        // Slice BT: compose first (deterministic), then enqueue; a retry reuses
        // this payload byte-for-byte. Composition failure falls back to the
        // legacy copy instead of blocking the receipt.
        const presentation = options.presentation === false
          ? null
          : composeOutboundSafe(taskResultDraft(receipt), receiptText(receipt))
        // F18: composition may have dropped content (clipped facts); the spill
        // decision needs that verdict, so it comes after composition.
        const spilled = spillOf(receipt, presentation !== null && presentation.meta.truncated)
        if (isFailedReceipt(receipt)) {
          try {
            options.onReceiptFailed?.(receipt)
          } catch {
            // Evidence capture is best-effort; the receipt must still go out.
          }
        }
        const label = taskOutcomeLabel(receipt.outcome) ?? taskStatusLabel(receipt.status)
        const excerpt = presentation === null
          ? (receipt.summary.length <= SPILL_EXCERPT_CHARS
            ? receipt.summary
            : `${receipt.summary.slice(0, SPILL_EXCERPT_CHARS)}…`)
          : spillExcerpt(receipt.summary, label, SPILL_EXCERPT_CHARS)
        const spillText = excerpt === ''
          ? `${receiptHead(receipt)}\n（完整回执 ${receipt.summary.length} 字，见附件 ${spilled?.name ?? ''}）`
          : `${receiptHead(receipt)}\n${excerpt}\n（完整回执 ${receipt.summary.length} 字，见附件 ${spilled?.name ?? ''}）`
        if (presentation !== null) options.onPresented?.(presentation.meta)
        store.enqueueOutbox({
          topic,
          payload: {
            receiptId: receipt.id,
            taskId: receipt.taskId,
            round: receipt.round,
            outcome: receipt.outcome ?? null,
            summary: receipt.summary,
            evidenceLocator: receipt.evidenceLocator,
            evidenceRefs: evidenceRefsOf(receipt),
            ...isFailedReceipt(receipt) ? { incidentRef: incidentRefOf(receipt) } : {},
            ...(presentation === null
              ? { text: receiptText(receipt) }
              : presentationPayload(presentation)),
            ...spilled === null
              ? {}
              : {
                kind: 'file',
                filePath: spilled.path,
                fileName: spilled.name,
                text: spillText,
                ...(presentation === null ? {} : { presentation: 1 }),
              },
          },
          taskId: receipt.taskId,
          threadId: receipt.threadId,
          dedupeKey,
        })
        report.enqueued += 1
      }
      return report
    },

    settle,

    receiptIdOf(item) {
      return item.topic === topic ? receiptIdFromPayload(item.payload) : null
    },
  }
}
