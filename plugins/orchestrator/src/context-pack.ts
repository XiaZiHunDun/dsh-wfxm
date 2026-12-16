/**
 * ContextPack for the front-desk decision run (docs/33 §4.4, slice S-B).
 *
 * Before this module the volatile tail of the prompt was assembled inline in
 * `prompt.ts`: one project, **one** live task, the last 8 turns and nothing
 * else. A follow-up like "那两个任务哪个好了" or "为什么失败了" was therefore
 * unanswerable — the model could not see the second task or the last receipt
 * (docs/33 G4 / G6).
 *
 * The pack makes the context explicit and bounded:
 *
 * - **blocks** — project, live tasks (≤2), last task receipt, pending ack,
 *   memory facts (≤5, docs/33 §4.5), history, plus the clock line. Order is
 *   fixed, budgets are declared below.
 * - **trimming** — item caps are applied while drafting; when the whole pack
 *   still exceeds `CONTEXT_PACK_BUDGET`, blocks are shrunk in `TRIM_ORDER`
 *   (facts first, then history, receipt, live tasks, pending). The clock and
 *   the project are never trimmed.
 * - **trace** — every block that lost content is returned in `trimmed`, so the
 *   outcome can carry `context:trimmed:<block>` and the audit can explain why
 *   the model forgot something (docs/33 §4.4 "裁剪必须留痕").
 *
 * Pure data in, lines out: no store, no clock, no formatting of "now" (the
 * caller passes `timeLine`). That keeps the prefix/tail split testable.
 */

export type ContextBlockId = 'facts' | 'history' | 'receipt' | 'live-tasks' | 'pending'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  text: string
}

/** A task the thread is still subscribed to (status in ⑤'s live set). */
export interface LiveTaskView {
  id: string
  status: string
  intent: string
}

/** The last receipt the thread received; `evidenceRefs` backs its conclusion. */
export interface ReceiptView {
  summary: string
  evidenceRefs?: readonly string[]
}

/**
 * One recalled fact (docs/33 §4.5). `source` (`<kind>:<ref>`) is mandatory: a
 * fact the audit cannot trace back is not injected.
 */
export interface MemoryFactView {
  text: string
  source: string
  /** ISO-ish date of the fact, shown next to the source when present. */
  at?: string
}

export interface ContextPackInput {
  projectName?: string | null
  /** Resolved project id; only its short form is shown. */
  projectId?: string | null
  liveTasks?: readonly LiveTaskView[]
  receipt?: ReceiptView | null
  /** The previous turn's `ack` text, when it was never confirmed. */
  pendingAck?: string | null
  /** Read-only memory recall (docs/33 §4.5); absent = "no long-term memory". */
  facts?: readonly MemoryFactView[] | null
  history?: readonly ConversationTurn[]
  /** Ready-made `当前时间：…` line; never trimmed. */
  timeLine?: string
}

export interface ContextPack {
  /** Tail lines: project → live tasks → receipt → pending → facts → clock → history. */
  lines: string[]
  /** Blocks that lost content, in `TRIM_ORDER`. */
  trimmed: ContextBlockId[]
}

/** Whole-pack budget. Caps below can exceed it on purpose: trimming is the point. */
export const CONTEXT_PACK_BUDGET = 1_800

/** 1 = first to shrink when the pack is over budget. */
export const TRIM_ORDER: readonly ContextBlockId[] = ['facts', 'history', 'receipt', 'live-tasks', 'pending']

export const MAX_LIVE_TASKS = 2
export const MAX_LIVE_TASK_INTENT = 60
export const MAX_RECEIPT_SUMMARY = 160
export const MAX_RECEIPT_REFS = 3
export const MAX_RECEIPT_REF_CHARS = 60
export const MAX_PENDING_CHARS = 100
export const MAX_HISTORY_TURNS = 8
export const MAX_HISTORY_CHARS = 220
export const MAX_MEMORY_FACTS = 5
export const MAX_MEMORY_FACT_CHARS = 160
export const MAX_MEMORY_SOURCE_CHARS = 60
export const MEMORY_FACTS_BUDGET = 1_200
/** AR13: an empty recall is stated, never silently rendered as "no facts". */
export const NO_MEMORY_LINE = '记忆事实：（本次无长期记忆）'

/** `waiting_*` is the only state where "who is it waiting for" is meaningful. */
const WAITING_TEXT: Record<string, string> = {
  waiting_input: '在等 owner 补充',
  waiting_approval: '在等审批',
}

function clip(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

interface ReceiptDraft {
  summary: string
  refs: string[]
}

interface Draft {
  project: string
  liveTasks: LiveTaskView[]
  receipt: ReceiptDraft | null
  pending: string | null
  facts: MemoryFactView[]
  history: ConversationTurn[]
  timeLine: string
}

function projectLine(input: ContextPackInput): string {
  const name = input.projectName?.trim() ?? ''
  if (name === '') return '（无）'
  const id = input.projectId?.trim() ?? ''
  return id === '' ? clip(name, 60) : `${clip(name, 60)}（#${shortId(id)}）`
}

function liveTaskLine(task: LiveTaskView): string {
  const waiting = WAITING_TEXT[task.status]
  return `- #${shortId(task.id)} ${task.status} ${clip(task.intent, MAX_LIVE_TASK_INTENT)}`
    + (waiting === undefined ? '' : `（${waiting}）`)
}

/** `- 事实（来源：<source>，<at>）` (docs/33 §4.5). */
function factLine(fact: MemoryFactView): string {
  const at = fact.at?.trim() ?? ''
  const suffix = at === '' ? '' : `，${at}`
  return `- ${clip(fact.text, MAX_MEMORY_FACT_CHARS)}（来源：${clip(fact.source, MAX_MEMORY_SOURCE_CHARS)}${suffix}）`
}

function render(draft: Draft): string[] {
  const lines: string[] = [`项目：${draft.project}`]
  if (draft.liveTasks.length === 0) {
    lines.push('同线程进行中的任务：（无）')
  } else {
    lines.push('同线程进行中的任务：', ...draft.liveTasks.map(liveTaskLine))
  }
  if (draft.receipt !== null) {
    const refs = draft.receipt.refs.length === 0 ? '' : `（证据：${draft.receipt.refs.join('；')}）`
    lines.push(`最近任务回执：${draft.receipt.summary}${refs}`)
  }
  if (draft.pending !== null) lines.push(`上一轮已答复待确认：${draft.pending}`)
  lines.push(...(draft.facts.length === 0 ? [NO_MEMORY_LINE] : ['记忆事实：', ...draft.facts.map(factLine)]))
  if (draft.timeLine !== '') lines.push(draft.timeLine)
  if (draft.history.length > 0) {
    lines.push(
      '',
      '最近对话（旧→新）：',
      ...draft.history.map(
        (turn) => `${turn.role === 'user' ? '用户' : '助手'}：${clip(turn.text, MAX_HISTORY_CHARS)}`,
      ),
    )
  }
  return lines
}

/** Keep ≤8 turns, dropping assistant turns first (user turns are the anchors). */
function trimHistory(turns: readonly ConversationTurn[]): ConversationTurn[] {
  const kept = [...turns]
  while (kept.length > MAX_HISTORY_TURNS) {
    const index = kept.findIndex((turn) => turn.role === 'assistant')
    kept.splice(index === -1 ? 0 : index, 1)
  }
  return kept
}

function canShrink(draft: Draft, block: ContextBlockId): boolean {
  switch (block) {
    case 'facts':
      return draft.facts.length > 0
    case 'history':
      return draft.history.length > 0
    case 'receipt':
      return draft.receipt !== null
    case 'live-tasks':
      return draft.liveTasks.length > 0
    case 'pending':
      return draft.pending !== null
  }
}

function shrink(draft: Draft, block: ContextBlockId): void {
  switch (block) {
    case 'facts':
      // Recall is ranked best-first, so the weakest fact goes first.
      draft.facts.pop()
      return
    case 'history': {
      // Same preference as `trimHistory`: assistant turns go first.
      const index = draft.history.findIndex((turn) => turn.role === 'assistant')
      draft.history.splice(index === -1 ? 0 : index, 1)
      return
    }
    case 'receipt':
      if (draft.receipt === null) return
      if (draft.receipt.refs.length > 0) draft.receipt.refs.pop()
      else draft.receipt = null
      return
    case 'live-tasks':
      draft.liveTasks.pop()
      return
    case 'pending':
      draft.pending = null
  }
}

/** Drop untraceable facts, keep ≤5, then respect the 1200-char block budget. */
function pickFacts(input: readonly MemoryFactView[] | null | undefined, over: () => void): MemoryFactView[] {
  const usable = (input ?? []).filter(
    (fact) => fact.text.trim() !== '' && fact.source.trim() !== '',
  )
  const kept: MemoryFactView[] = []
  let used = 0
  for (const fact of usable) {
    if (kept.length === MAX_MEMORY_FACTS) {
      over()
      break
    }
    const line = factLine(fact)
    if (kept.length > 0 && used + line.length + 1 > MEMORY_FACTS_BUDGET) {
      over()
      break
    }
    kept.push(fact)
    used += line.length + 1
  }
  return kept
}

export function buildContextPack(input: ContextPackInput): ContextPack {
  const trimmed = new Set<ContextBlockId>()

  const liveTasks = (input.liveTasks ?? []).filter((task) => task.id.trim() !== '')
  if (liveTasks.length > MAX_LIVE_TASKS) trimmed.add('live-tasks')

  const refs = (input.receipt?.evidenceRefs ?? []).filter((ref) => ref.trim() !== '')
  if (refs.length > MAX_RECEIPT_REFS) trimmed.add('receipt')

  const history = (input.history ?? []).filter((turn) => turn.text.trim() !== '')
  if (history.length > MAX_HISTORY_TURNS) trimmed.add('history')

  const pendingAck = input.pendingAck?.trim() ?? ''
  const draft: Draft = {
    project: projectLine(input),
    // Only the cap applies here; the overflow was already recorded above.
    liveTasks: liveTasks.slice(0, MAX_LIVE_TASKS),
    receipt:
      input.receipt === null || input.receipt === undefined
        ? null
        : {
            summary: clip(input.receipt.summary, MAX_RECEIPT_SUMMARY),
            refs: refs.slice(0, MAX_RECEIPT_REFS).map((ref) => clip(ref, MAX_RECEIPT_REF_CHARS)),
          },
    pending: pendingAck === '' ? null : clip(pendingAck, MAX_PENDING_CHARS),
    facts: pickFacts(input.facts, () => trimmed.add('facts')),
    history: trimHistory(history),
    timeLine: input.timeLine ?? '',
  }

  while (render(draft).join('\n').length > CONTEXT_PACK_BUDGET) {
    const block = TRIM_ORDER.find((candidate) => canShrink(draft, candidate))
    if (block === undefined) break
    shrink(draft, block)
    trimmed.add(block)
  }

  return { lines: render(draft), trimmed: TRIM_ORDER.filter((block) => trimmed.has(block)) }
}
