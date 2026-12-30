/**
 * Outbound presentation layer (Slice BT).
 *
 * Producers no longer hand ① a free-form string: they describe *what* happened
 * (`OutboundDraft`) and this module decides *how it reads* — redaction first,
 * then extraction, then a per-kind length budget. It never changes a fact, never
 * calls a model, and is a pure function of its input, so a retried outbox row
 * reuses byte-identical text (BT4).
 *
 * Cards are described, not rendered: `Presentation.card` only carries
 * `{ type, data, fallbackText }`, and the channel adapter (Feishu) owns the
 * JSON shape (AR32). Every message keeps a plain-text fallback.
 *
 * Vocabulary is protocol neutral; product names never appear here.
 */

import type { Json, JsonObject } from './model.js'
import { redactedText } from './text.js'

export type OutboundKind =
  | 'task_ack'
  | 'task_progress'
  | 'task_result'
  | 'approval_request'
  | 'approval_result'
  | 'alert'
  | 'digest'
  | 'answer'

export type OutboundUrgency = 'action' | 'attention' | 'info'

export interface OutboundAction {
  id: string
  label: string
}

/** A type-tagged message before composition. `raw` is for audit, never rendered. */
export interface OutboundDraft {
  kind: OutboundKind
  urgency: OutboundUrgency
  /** One-sentence conclusion; redacted and flattened by `composeOutbound`. */
  title: string
  /** At most a few lines; each is clipped to the kind's fact budget. */
  facts?: string[]
  /** File / detail card / log locator for the full body. */
  detailRef?: string
  actions?: OutboundAction[]
  /** Alert only: `fail` / `warn` / any stable severity word. */
  severity?: string
  raw?: unknown
}

export type PresentationCardType =
  | 'task_result'
  | 'alert'
  | 'digest'
  | 'approval_card'
  | 'approval_result'

export interface PresentationCard {
  type: PresentationCardType
  data: Record<string, Json>
  fallbackText: string
}

export interface PresentationMeta {
  kind: OutboundKind
  chars: number
  truncated: boolean
  card: boolean
  /** True when composition threw and the caller's raw text was used instead. */
  fallback?: boolean
}

export interface Presentation {
  /** Deliverable on every channel. */
  text: string
  /** Strength-reduced card, or `null` for text-only messages. */
  card: PresentationCard | null
  meta: PresentationMeta
}

export interface OutboundBudget {
  /** Character cap for the whole text. */
  chars: number
  /** Max fact lines kept. */
  maxFacts: number
  /** Per-fact character cap. */
  factChars: number
  /** Max lines including the title. */
  maxLines: number
}

/** BT2 budget table: one row per kind, all caps in characters / lines. */
export const OUTBOUND_BUDGETS: Readonly<Record<OutboundKind, OutboundBudget>> = {
  task_ack: { chars: 60, maxFacts: 0, factChars: 0, maxLines: 1 },
  task_progress: { chars: 120, maxFacts: 2, factChars: 60, maxLines: 3 },
  // docs/16 §12.283：单条事实预算放宽到 160 字并按语义边界裁剪，避免中英混排路径+结论在 80 字处硬断。
  task_result: { chars: 400, maxFacts: 3, factChars: 160, maxLines: 4 },
  approval_request: { chars: 400, maxFacts: 0, factChars: 0, maxLines: 1 },
  approval_result: { chars: 80, maxFacts: 1, factChars: 40, maxLines: 2 },
  alert: { chars: 200, maxFacts: 3, factChars: 80, maxLines: 4 },
  digest: { chars: 800, maxFacts: 19, factChars: 200, maxLines: 20 },
  answer: { chars: 300, maxFacts: 3, factChars: 80, maxLines: 4 },
}

const FALLBACK_TITLES: Readonly<Record<OutboundKind, string>> = {
  task_ack: '任务已收到。',
  task_progress: '任务仍在运行。',
  task_result: '任务已结束。',
  approval_request: '需要确认。',
  approval_result: '审批已处理。',
  alert: '需要注意。',
  digest: '摘要',
  answer: '回复',
}

/** `0 / false / off / no` (any case) turns presentation off; empty keeps the default. */
export function presentationEnabled(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true
  const raw = value.trim()
  if (raw === '') return true
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase())
}

/** Redact, drop Markdown markers and collapse line breaks; used for title/facts. */
function plainText(value: string): string {
  return redactedText(value)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** ASCII 句末/子句标点只在后跟空白或文本结尾时生效，避免切开 salience.ts、v24.11.0 或 1,000。 */
function isAsciiBoundary(value: string, index: number): boolean {
  return index + 1 >= value.length || /\s/.test(value[index + 1]!)
}

function lastBoundary(
  value: string,
  headLen: number,
  minIndex: number,
  predicate: (ch: string, index: number) => boolean,
): number {
  for (let i = headLen - 1; i >= minIndex; i -= 1) {
    if (predicate(value[i]!, i)) return i
  }
  return -1
}

/**
 * 按语义边界分层裁剪（句末 → 子句 → 空白 → 兜底硬切），省略号计入上限：
 * 1) 句末（`。！？` 或后跟空白的 `.!?`）优先级最高，保留完整句子；
 * 2) 子句（`；，、：` 或后跟空白的 `;,`）次之，去掉尾随连接标点后再加省略号；
 * 3) 空白再次之；均无命中才硬切。
 */
function clip(value: string, limit: number): string {
  if (limit <= 0) return ''
  if (value.length <= limit) return value
  const headLen = Math.max(1, limit - 1)
  const head = value.slice(0, headLen)

  const sentenceEnd = lastBoundary(
    value,
    headLen,
    Math.floor(limit / 3),
    (ch, i) => '。！？'.includes(ch) || ('.!?'.includes(ch) && isAsciiBoundary(value, i)),
  )
  if (sentenceEnd >= 0) {
    return `${head.slice(0, sentenceEnd + 1).trimEnd()}…`
  }

  const clauseEnd = lastBoundary(
    value,
    headLen,
    Math.floor(limit / 2),
    (ch, i) => '；，、：'.includes(ch) || (';,'.includes(ch) && isAsciiBoundary(value, i)),
  )
  if (clauseEnd >= 0) {
    const trimmed = head.slice(0, clauseEnd).trimEnd()
    if (trimmed !== '') return `${trimmed}…`
  }

  const spaceEnd = lastBoundary(value, headLen, Math.floor(limit / 2), (ch) => ch === ' ')
  if (spaceEnd >= 0) {
    const trimmed = head.slice(0, spaceEnd).trimEnd()
    if (trimmed !== '') return `${trimmed}…`
  }

  return `${head.trimEnd()}…`
}

/** Truncates a raw multi-line fallback at a line boundary, keeping its layout. */
function clipBlock(value: string, limit: number): { text: string; truncated: boolean } {
  const redacted = redactedText(value).trim()
  if (redacted.length <= limit) return { text: redacted, truncated: false }
  const head = redacted.slice(0, limit)
  const boundary = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(' '))
  const cut = boundary >= Math.floor(limit / 2) ? head.slice(0, boundary) : head
  return { text: `${cut.trimEnd()}…`, truncated: true }
}

/**
 * docs/16 §12.279（F18）、§12.283：单条事实被裁剪或超出 `maxFacts` 被丢弃都属于内容损失，
 * 必须回报 `clipped`，宿主才能决定是否落盘附件。
 */
function normalizeFacts(
  facts: readonly string[] | undefined,
  budget: OutboundBudget,
  title: string,
): { facts: string[]; clipped: boolean } {
  if (facts === undefined || budget.maxFacts <= 0 || budget.factChars <= 0) {
    return { facts: [], clipped: false }
  }
  const seen = new Set<string>()
  const kept: string[] = []
  let clipped = false
  for (const fact of facts) {
    const flat = plainText(fact)
    if (flat === '' || flat === title || seen.has(flat)) continue
    seen.add(flat)
    if (kept.length >= budget.maxFacts) {
      clipped = true
      break
    }
    const shown = clip(flat, budget.factChars)
    if (shown !== flat) clipped = true
    kept.push(shown)
  }
  return { facts: kept, clipped }
}

const MIN_TAIL_FACT_CHARS = 24

function joinedLength(lines: readonly string[]): number {
  return lines.reduce((total, line, index) => total + line.length + (index === 0 ? 0 : 1), 0)
}

function cardFor(
  draft: OutboundDraft,
  title: string,
  facts: readonly string[],
  text: string,
): PresentationCard | null {
  if (draft.kind === 'task_result' && draft.urgency === 'action') {
    const data: Record<string, Json> = {
      status: 'failed',
      title,
      facts: [...facts],
      actions: (draft.actions ?? []).map((action) => ({ id: action.id, label: action.label })),
    }
    if (draft.detailRef !== undefined && draft.detailRef !== '') data.detailRef = draft.detailRef
    return { type: 'task_result', data, fallbackText: text }
  }
  if (draft.kind === 'alert' && draft.urgency === 'attention') {
    const data: Record<string, Json> = {
      title,
      facts: [...facts],
      severity: draft.severity ?? 'warn',
    }
    if (draft.detailRef !== undefined && draft.detailRef !== '') data.detailRef = draft.detailRef
    return { type: 'alert', data, fallbackText: text }
  }
  return null
}

/**
 * Deterministic composition: same draft in, same text/card out. Order is
 * redact → extract → truncate (BT2), so a truncation cut never exposes a
 * half-masked secret.
 */
export function composeOutbound(draft: OutboundDraft): Presentation {
  const budget = OUTBOUND_BUDGETS[draft.kind] ?? OUTBOUND_BUDGETS.answer
  const title = plainText(draft.title) || FALLBACK_TITLES[draft.kind] || FALLBACK_TITLES.answer
  const normalized = normalizeFacts(draft.facts, budget, title)
  const facts = normalized.facts
  const detail = draft.detailRef === undefined ? '' : plainText(draft.detailRef)
  const lines: string[] = [title, ...facts]

  // F18: 事实被裁剪也是内容损失，必须让调用方看到 `truncated`。
  let truncated = normalized.clipped
  if (detail !== '' && joinedLength([...lines, `详情：${detail}`]) <= budget.chars) {
    lines.push(`详情：${detail}`)
  }
  if (lines.length > budget.maxLines) {
    lines.length = budget.maxLines
    truncated = true
  }
  while (lines.length > 1 && joinedLength(lines) > budget.chars) {
    const last = lines.pop()!
    truncated = true
    const remaining = budget.chars - joinedLength(lines) - 1
    if (remaining >= MIN_TAIL_FACT_CHARS) {
      const fitted = clip(last, remaining)
      if (fitted !== '') {
        lines.push(fitted)
        break
      }
    }
  }
  if (lines.length === 1 && lines[0].length > budget.chars) {
    lines[0] = clip(lines[0], budget.chars)
    truncated = true
  }
  if (truncated && detail !== '') {
    const note = `完整内容见详情：${detail}`
    if (joinedLength([...lines, note]) <= budget.chars) lines.push(note)
  }

  const text = lines.join('\n')
  const card = cardFor(draft, title, facts, text)
  return {
    text,
    card,
    meta: { kind: draft.kind, chars: text.length, truncated, card: card !== null },
  }
}

/**
 * Composition must never block delivery (BT6). On a throw the caller's raw text
 * is redacted and clipped to the kind budget; `meta.fallback` records why.
 */
export function composeOutboundSafe(
  draft: OutboundDraft,
  fallbackText: string,
  onError?: (error: unknown) => void,
): Presentation {
  try {
    return composeOutbound(draft)
  } catch (error) {
    onError?.(error)
    const budget = OUTBOUND_BUDGETS[draft.kind] ?? OUTBOUND_BUDGETS.answer
    const fallback = clipBlock(fallbackText === '' ? draft.title : fallbackText, budget.chars)
    return {
      text: fallback.text,
      card: null,
      meta: {
        kind: draft.kind,
        chars: fallback.text.length,
        truncated: fallback.truncated,
        card: false,
        fallback: true,
      },
    }
  }
}

/** Outbox payload fragment: text + optional card + the `presentation: 1` marker. */
export function presentationPayload(presentation: Presentation): JsonObject {
  const payload: JsonObject = { text: presentation.text, presentation: 1 }
  if (presentation.card !== null) {
    payload.card = {
      type: presentation.card.type,
      data: presentation.card.data,
      fallbackText: presentation.card.fallbackText,
    }
  }
  return payload
}

// -- task result ---------------------------------------------------------------------------

export interface TaskResultInput {
  taskId: string
  taskRef?: string | null
  status?: string | null
  /** Slice CC (T-D1): frozen receipt outcome; wins over `status` when known. */
  outcome?: string | null
  /** Slice CD (P1-3): compact locators behind the conclusion. */
  evidenceRefs?: string[] | null
  summary: string
  evidenceLocator?: string | null
  failurePhase?: string | null
  errorCode?: string | null
  failureKind?: string | null
  traceId?: string | null
  attempt?: number | null
}

const PHASE_LABELS: Readonly<Record<string, string>> = {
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

export function taskStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'succeeded': return '已完成'
    // docs/16 §12.270: settled, but the intent was not met — never "已完成".
    case 'needs_review': return '待复核'
    case 'failed': return '失败'
    case 'cancelled': return '已取消'
    default: return '已结束'
  }
}

/**
 * Slice CC (T-D1): the receipt outcome is the authoritative terminal word.
 * `null` means the row predates the outcome column; callers fall back to
 * `taskStatusLabel`.
 */
export function taskOutcomeLabel(outcome: string | null | undefined): string | null {
  switch (outcome) {
    case 'ready': return '已完成'
    // docs/16 §12.270: the work is kept but the goal was missed; the owner
    // must look before this can be called done.
    case 'needs_review': return '待复核'
    case 'failed': return '失败'
    case 'dropped': return '已取消'
    // docs/23 §4.11: a parked task is not over — "blocked" must not read as
    // "已结束", or a budget pause looks like a terminal outcome.
    case 'blocked': return '已暂停'
    // T-D12: non-terminal receipt words (normally not delivered to chat).
    case 'progress': return '进行中'
    case 'waiting_input': return '等待补充'
    case 'waiting_approval': return '等待审批'
    default: return null
  }
}

/** docs/29: failure copy tells the owner how to report without leaving chat. */
export const INCIDENT_REPORT_HINT = '回复这条消息说「有问题」即可上报。'

/** Short chat handle; `/diag` prints the full trace id. */
export function shortTrace(traceId: string | null | undefined): string | null {
  if (typeof traceId !== 'string' || traceId === '') return null
  return `tr_${traceId.replace(/-/g, '').slice(0, 8)}`
}

/**
 * docs/16 §12.279（F17）：summary 首句常常又把终态说一遍（「已完成：」），直接拼到
 * 标题后面就成了「任务 X 已完成。已完成：」。摘掉重复的状态词，剩下的内容仍进标题；
 * 摘空了就只用标题本身。只在状态词后紧跟标点、空白或结尾时摘除，避免拆坏「已完成接入」这类词。
 */
function stripRedundantStatus(sentence: string, label: string): string {
  if (sentence === '' || !sentence.startsWith(label)) return sentence
  const after = sentence.slice(label.length)
  if (after !== '' && !/^[\s：:，,、。.；;\-—]/.test(after)) return sentence
  return after.replace(/^[\s：:，,、。.；;\-—]+/, '').trim()
}

/**
 * docs/16 §12.285（F20）：长回执走 `spill` 附件出口时，聊天摘录必须同样走
 * 脱敏 + 去 Markdown + 标题去重 + 语义边界裁剪，不能裸切 `summary.slice(0, 300)`。
 */
export function spillExcerpt(summary: string, label: string, maxChars: number): string {
  const flat = stripRedundantStatus(plainText(summary), label)
  if (flat === '') return ''
  return clip(flat, maxChars)
}

function firstSentence(text: string): string {
  const trimmed = text.trim()
  // ASCII terminators only end a sentence before whitespace/end-of-text, so a
  // dotted version (`v24.11.0`) stays intact; CJK punctuation has no spacing.
  const cjk = /^[^。！？\n]*[。！？]/.exec(trimmed)
  const ascii = /^.*?[.!?](?=\s|$)/.exec(trimmed)
  const match = cjk ?? ascii
  return match === null ? trimmed : match[0]
}

/** Title = first sentence; remaining sentences/lines become candidate facts. */
function summaryParts(summary: string): { first: string; rest: string[] } {
  const lines = summary.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return { first: '', rest: [] }
  const first = firstSentence(lines[0]!)
  const rest: string[] = []
  const leftover = lines[0]!.slice(first.length).trim()
  if (leftover !== '') rest.push(leftover)
  rest.push(...lines.slice(1))
  if (rest.length === 0) {
    const sentences = lines[0]!
      .split(/(?<=[。！？])\s*|(?<=[.!?])(?=\s|$)\s*/)
      .map((part) => part.trim())
      .filter(Boolean)
    rest.push(...sentences.slice(1))
  }
  return { first, rest }
}

/**
 * BT5: replaces the receipt copy. Success keeps the summary's first sentence as
 * the conclusion and up to three extracted facts; failure keeps the P6-2
 * four-line structure and gets the retry/details actions.
 */
/** Slice CD (P1-3): compact evidence list, falling back to the legacy locator. */
function evidenceRefsOf(input: TaskResultInput): string[] {
  const refs = Array.isArray(input.evidenceRefs)
    ? input.evidenceRefs.filter((ref) => typeof ref === 'string' && ref.trim() !== '')
    : []
  // docs/16 §12.276（F13）：`reason:control:cancel` 是内部码，不是证据——它既不解释
  // 发生了什么，也只是把 `tasks` 表里的一个字段抄进聊天。用户要的是「怎么结束的」。
  const visible = refs.filter((ref) => !/^(?:reason|error):/i.test(ref))
  if (visible.length > 0) return visible.slice(0, 5)
  return typeof input.evidenceLocator === 'string'
    && input.evidenceLocator !== ''
    && !/^(?:reason|error):/i.test(input.evidenceLocator)
    ? [input.evidenceLocator]
    : []
}

function evidenceFactOf(input: TaskResultInput): string | null {
  const refs = evidenceRefsOf(input)
  if (refs.length > 0) return `证据：${refs.join('；')}`
  return input.outcome === 'ready' || input.outcome === 'needs_review'
    ? '证据：未提供（结论待复核）'
    : null
}

/**
 * docs/16 §12.275（F12）：只有人能打开的东西才值得当「详情」指过去。
 *
 * `dsh-session:session-…` / `reason:control:cancel` 这类内部引用既不是文件也不是
 * 链接，贴成「完整内容见详情：…」等于给用户一个打不开的指针（还把同一串重复了一遍）。
 */
function openableDetailOf(input: TaskResultInput): string | null {
  const ref = evidenceRefsOf(input).find((item) => /^(?:file:|https?:\/\/|\/)/i.test(item))
  return ref ?? null
}

/**
 * docs/16 §12.275（F11）：终态说「已完成」，正文却在说失败——这种自相矛盾必须当场标出来，
 * 而不是让用户自己发现（2026-12-22 实测：「任务已完成。… 退出码：1」）。
 * 先抹掉「0 failed」「137 passed」这类正常计数，再找强失败信号。
 */
const CONTRADICTION = /(?:退出码[：:\s]*[1-9]\d*|exit\s+code[：:\s]*[1-9]\d*|exited\s+(?:with\s+)?[1-9]\d*|无法(?:修改|创建|写入)|找不到(?:该)?文件|命令失败|command\s+failed|(?:^|[^0-9a-z])failed(?:[^0-9a-z]|$))/i

function contradictsSuccess(summary: string): boolean {
  if (summary === '') return false
  const cleaned = summary
    .replace(/\b\d+\s+passed\b/gi, '')
    .replace(/(?:^|[^0-9])0\s+failed/gi, '')
  return CONTRADICTION.test(cleaned)
}

export function taskResultDraft(input: TaskResultInput): OutboundDraft {
  const ref = input.taskRef ?? input.taskId.slice(0, 8)
  const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
  const evidence = evidenceFactOf(input)

  if (input.outcome === 'failed' || (input.outcome == null && input.status === 'failed')) {
    const phase = typeof input.failurePhase === 'string' && input.failurePhase !== ''
      ? `阶段：${PHASE_LABELS[input.failurePhase] ?? input.failurePhase}`
      : null
    const code = typeof input.errorCode === 'string' && input.errorCode !== ''
      ? (() => {
        const kind = input.failureKind !== null
          && input.failureKind !== undefined
          && input.failureKind !== input.errorCode
          ? `（${input.failureKind}）`
          : ''
        return `原因：${input.errorCode}${kind}`
      })()
      : null
    const trace = shortTrace(input.traceId)
    // docs/29 D1: trace → reason → report hint, so the hint survives the
    // three-fact budget even when phase/evidence are present.
    const facts = [
      trace === null ? null : `追踪：${trace}`,
      code,
      INCIDENT_REPORT_HINT,
      phase,
      evidence,
    ].filter((fact): fact is string => fact !== null)
    if (facts.length === 1 && summary !== '') facts.unshift(firstSentence(summary))
    return {
      kind: 'task_result',
      urgency: 'action',
      title: `任务 ${ref} 失败。`,
      facts: facts.slice(0, 3),
      actions: [{ id: 'retry', label: '重试' }, { id: 'details', label: '看详情' }],
      raw: input,
    }
  }

  const { first, rest } = summaryParts(summary)
  const label = taskOutcomeLabel(input.outcome) ?? taskStatusLabel(input.status)
  const head = `任务 ${ref} ${label}。`
  // F17: 「已完成。已完成：」这种重复不许出现在第一行。
  const conclusion = stripRedundantStatus(first, label)
  // F11: 「已完成」+ 正文里的失败信号 = 自相矛盾，标题不动，但要立刻提醒复核。
  const contradiction = (input.outcome === 'ready' || input.outcome == null)
    && (input.status === 'succeeded' || input.status == null)
    && contradictsSuccess(summary)
  const facts = [
    ...(contradiction ? ['⚠ 正文含失败信号，请复核后再当完成'] : []),
    ...(evidence === null ? [] : [evidence]),
    ...rest,
  ]
  const detailRef = openableDetailOf(input)
  return {
    kind: 'task_result',
    // docs/16 §12.270: a non-success must not arrive looking like a success.
    urgency: input.outcome === 'needs_review' || contradiction ? 'attention' : 'info',
    title: conclusion === '' ? head : `${head}${conclusion}`,
    ...(facts.length === 0 ? {} : { facts }),
    ...(detailRef === null ? {} : { detailRef }),
    raw: input,
  }
}

// -- task progress -------------------------------------------------------------------------

export interface TaskProgressInput {
  taskId: string
  taskRef?: string | null
  elapsedMs: number
  intent?: string | null
  stall?: boolean
  silentMs?: number
  stuckPhase?: string | null
  paused?: boolean
}

function minutes(ms: number): number {
  return Math.max(1, Math.floor(ms / 60_000))
}

/** BT5: one 1–2 line progress notice with the same tone as a receipt. */
export function taskProgressDraft(input: TaskProgressInput): OutboundDraft {
  const ref = input.taskRef ?? input.taskId.slice(0, 8)
  const elapsed = minutes(input.elapsedMs)
  if (input.stall === true) {
    const phase = input.stuckPhase ?? '未知阶段'
    const facts = [
      `已运行 ${elapsed} 分钟`,
      input.paused === true
        ? `已自动暂停；回复「继续 ${ref}」重新执行（会从头开始）。`
        : `不会自动停止：回复「停止 ${ref}」可取消，或继续等待。`,
    ]
    return {
      kind: 'task_progress',
      urgency: 'attention',
      title: `任务 ${ref} 已 ${minutes(input.silentMs ?? 0)} 分钟没有新事件，卡在「${phase}」。`,
      facts,
      raw: input,
    }
  }
  return {
    kind: 'task_progress',
    urgency: 'info',
    title: `任务 ${ref} 仍在运行（已运行 ${elapsed} 分钟）。`,
    ...(typeof input.intent === 'string' && input.intent.trim() !== ''
      ? { facts: [`目标：${input.intent}`] }
      : {}),
    raw: input,
  }
}

// -- alert ---------------------------------------------------------------------------------

export interface AlertInput {
  title: string
  facts?: string[]
  severity?: string
  detailRef?: string
  urgency?: OutboundUrgency
}

/** BT5: inspection / health alerts; `attention` upgrades them to a card. */
export function alertDraft(input: AlertInput): OutboundDraft {
  return {
    kind: 'alert',
    urgency: input.urgency ?? 'attention',
    title: input.title,
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    ...(input.severity === undefined ? {} : { severity: input.severity }),
    ...(input.detailRef === undefined ? {} : { detailRef: input.detailRef }),
    raw: input,
  }
}

// -- digest --------------------------------------------------------------------------------

export interface DigestGroup {
  label: string
  items: readonly string[]
}

export interface DigestInput {
  title: string
  /** Preferred form: one line per group, Top 3 + "其余 N 条". */
  groups?: readonly DigestGroup[]
  /** Flat lines when the producer has no grouping. */
  lines?: readonly string[]
  /** Max body lines before the "其余 N 行" note; defaults to the budget. */
  maxLines?: number
}

const DIGEST_TOP = 3

/**
 * BT5: daily/weekly/mail digests. Grouped input renders "label: top three
 * (其余 N 条)"; flat input keeps its lines. Both are capped by `composeOutbound`.
 */
export function digestDraft(input: DigestInput): OutboundDraft {
  const lines: string[] = []
  if (input.groups !== undefined) {
    for (const group of input.groups) {
      const items = group.items.map((item) => item.trim()).filter((item) => item !== '')
      if (items.length === 0) continue
      const top = items.slice(0, DIGEST_TOP)
      const rest = items.length - top.length
      lines.push(`${group.label}：${top.join('；')}${rest > 0 ? `（其余 ${rest} 条）` : ''}`)
    }
  } else if (input.lines !== undefined) {
    lines.push(...input.lines.map((line) => line.trim()).filter((line) => line !== ''))
  }

  const maxLines = Math.max(1, Math.floor(input.maxLines ?? OUTBOUND_BUDGETS.digest.maxFacts))
  if (lines.length > maxLines) {
    const dropped = lines.length - maxLines
    lines.length = maxLines
    lines.push(`其余 ${dropped} 行未展示`)
  }

  return {
    kind: 'digest',
    urgency: 'info',
    title: input.title,
    ...(lines.length === 0 ? {} : { facts: lines }),
    raw: input,
  }
}

/** Convenience for producers that already have a rendered multi-line digest. */
export function digestTextDraft(text: string, title?: string): OutboundDraft {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  const head = title ?? lines[0] ?? ''
  return digestDraft({ title: head, lines: lines.slice(1) })
}
