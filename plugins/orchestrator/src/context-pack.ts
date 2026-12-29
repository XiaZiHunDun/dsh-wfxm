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
 * - **blocks** — project, live tasks (≤2), thread materials (≤3, Slice S-BA /
 *   docs/33 G3), last task receipt, pending ack, memory facts (≤5, docs/33
 *   §4.5), history, plus the clock line. Order is fixed, budgets are declared
 *   below.
 * - **trimming** — item caps are applied while drafting; when the whole pack
 *   still exceeds `CONTEXT_PACK_BUDGET`, blocks are shrunk in `TRIM_ORDER`
 *   (facts first, then history, receipt, materials, live tasks, pending). The
 *   clock and the project are never trimmed.
 * - **trace** — every block that lost content is returned in `trimmed`, so the
 *   outcome can carry `context:trimmed:<block>` and the audit can explain why
 *   the model forgot something (docs/33 §4.4 "裁剪必须留痕").
 *
 * Pure data in, lines out: no store, no clock, no formatting of "now" (the
 * caller passes `timeLine`). That keeps the prefix/tail split testable.
 */

import {
  MAX_MATERIAL_NAME,
  MAX_MATERIAL_PATH,
  MAX_MATERIALS,
  MATERIALS_BUDGET,
  type ThreadMaterialView,
} from './materials.js'

export type ContextBlockId = 'facts' | 'history' | 'receipt' | 'materials' | 'live-tasks' | 'pending'

/**
 * Slice S-BQ (docs/25 E-2): every rendered block plus the two that are never
 * trimmed (project, clock). Sizes are character counts so the usage report can
 * say how much context the front desk actually injected per turn.
 */
export type ContextSizeBlock = ContextBlockId | 'project' | 'clock'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  text: string
}

/** A task the thread is still subscribed to (status in ⑤'s live set). */
export interface LiveTaskView {
  id: string
  status: string
  intent: string
  /** Slice S-BC（docs/33 G4）：挂在同会话的另一话题线程上，渲染「其他话题」。 */
  otherThread?: boolean
}

/** ⑤ `ReceiptOutcome` 的只读副本（本包不 import tasks，保持端口无关）。 */
export type ReceiptOutcomeView = 'ready' | 'failed' | 'dropped'

/**
 * The last receipt the thread received; `evidenceRefs` backs its conclusion.
 *
 * Slice S-AZ (docs/33 G6): `taskRef` / `outcome` / `reason` are structured so
 * "为什么失败了" is answered from the receipt itself. Before this the failure
 * code survived only inside an `error:<code>` evidence ref, which the 3-ref cap
 * could drop, and the task number never reached the model at all.
 */
export interface ReceiptView {
  summary: string
  evidenceRefs?: readonly string[]
  /** 任务短号（`T12` 或 id 前 8 位）；缺省则不渲染。 */
  taskRef?: string
  /** 回执语义；`ready` 是缺省，不渲染状态词。 */
  outcome?: ReceiptOutcomeView
  /** 失败 / 取消码（`error:<code>` / `reason:<code>` 去掉前缀）。 */
  reason?: string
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
  /** When set, used by the host MemoryAssembler ledger (docs/36). */
  recordId?: string
}

export interface ContextPackInput {
  projectName?: string | null
  /** Resolved project id; only its short form is shown. */
  projectId?: string | null
  liveTasks?: readonly LiveTaskView[]
  /** 本线程最近用过的附件（Slice S-BA / docs/33 G3），新到旧。 */
  materials?: readonly ThreadMaterialView[] | null
  receipt?: ReceiptView | null
  /** The previous turn's `ack` text, when it was never confirmed. */
  pendingAck?: string | null
  /** Read-only memory recall (docs/33 §4.5); absent = "no long-term memory". */
  facts?: readonly MemoryFactView[] | null
  /**
   * AR13: the recall port is missing or threw. Renders the explicit
   * "memory service unavailable" line instead of "no long-term memory".
   */
  memoryUnavailable?: boolean
  history?: readonly ConversationTurn[]
  /** Ready-made `当前时间：…` line; never trimmed. */
  timeLine?: string
}

export interface ContextPack {
  /** Tail lines: project → live tasks → materials → receipt → pending → facts → clock → history. */
  lines: string[]
  /** Blocks that lost content, in `TRIM_ORDER`. */
  trimmed: ContextBlockId[]
  /**
   * Slice S-BQ: characters per block (`lines.join('\n').length`). Separators
   * between blocks are counted in `prompt.ts`'s total, not here.
   */
  sizes: Record<ContextSizeBlock, number>
}

/** Whole-pack budget. Caps below can exceed it on purpose: trimming is the point. */
export const CONTEXT_PACK_BUDGET = 1_800

/** 1 = first to shrink when the pack is over budget. */
export const TRIM_ORDER: readonly ContextBlockId[] = [
  'facts',
  'history',
  'receipt',
  'materials',
  'live-tasks',
  'pending',
]

export const MAX_LIVE_TASKS = 2
export const MAX_LIVE_TASK_INTENT = 60
export const MAX_RECEIPT_SUMMARY = 160
export const MAX_RECEIPT_REFS = 3
export const MAX_RECEIPT_REF_CHARS = 60
export const MAX_RECEIPT_TASK_REF = 24
export const MAX_RECEIPT_REASON = 80
/** 回执块总预算（docs/33 §4.4 的 200 字）；结构化字段优先，摘要吃剩下的。 */
export const RECEIPT_LINE_BUDGET = 200
/** 摘要不再往下压的下限，再短就只剩状态、没有结论了。 */
export const MIN_RECEIPT_SUMMARY = 40
export const MAX_PENDING_CHARS = 100
export const MAX_HISTORY_TURNS = 8
export const MAX_HISTORY_CHARS = 220
export const MAX_MEMORY_FACTS = 5
export const MAX_MEMORY_FACT_CHARS = 160
export const MAX_MEMORY_SOURCE_CHARS = 60
export const MEMORY_FACTS_BUDGET = 1_200
/** AR13: an empty recall is stated, never silently rendered as "no facts". */
export const NO_MEMORY_LINE = '记忆事实：（本次无长期记忆）'
/**
 * AR13（2026-12-29）：召回端口缺失或抛错时不能再说成「本次无长期记忆」——
 * 用户侧看起来像“没有记录”，实际是服务不可用。单独一行显式降级，并告诉模型
 * 回答记忆类问题时要说明不可用。
 */
export const MEMORY_UNAVAILABLE_LINE = '记忆事实：（长期记忆服务当前不可用，本次未读取；回答记忆相关问题时请说明服务不可用）'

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
  taskRef: string
  /** '' = 不渲染状态词（`ready` 或调用方没给结果）。 */
  outcome: ReceiptOutcomeView | ''
  reason: string
}

const RECEIPT_OUTCOME_TEXT: Record<ReceiptOutcomeView, string> = {
  ready: '',
  failed: '失败',
  dropped: '已取消',
}

interface Draft {
  project: string
  liveTasks: LiveTaskView[]
  materials: ThreadMaterialView[]
  receipt: ReceiptDraft | null
  pending: string | null
  facts: MemoryFactView[]
  memoryUnavailable: boolean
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
  const elsewhere = task.otherThread === true ? '（其他话题）' : ''
  return `- #${shortId(task.id)} ${task.status} ${clip(task.intent, MAX_LIVE_TASK_INTENT)}`
    + (waiting === undefined ? '' : `（${waiting}）`)
    + elsewhere
}

/** `- 事实（来源：<source>，<at>）` (docs/33 §4.5). */
function factLine(fact: MemoryFactView): string {
  const at = fact.at?.trim() ?? ''
  const suffix = at === '' ? '' : `，${at}`
  return `- ${clip(fact.text, MAX_MEMORY_FACT_CHARS)}（来源：${clip(fact.source, MAX_MEMORY_SOURCE_CHARS)}${suffix}）`
}

/** `- [文件] a8-test.md（本地路径：/p/a.md）` (docs/33 §4.4 线程材料). */
function materialLine(material: ThreadMaterialView): string {
  return `- [${clip(material.kind, 8)}] ${clip(material.name, MAX_MATERIAL_NAME)}`
    + `（本地路径：${clip(material.path, MAX_MATERIAL_PATH)}）`
}

/** ≤3 条、块预算 `MATERIALS_BUDGET`；超出从最旧的一条开始丢并留痕。 */
function pickMaterials(
  input: readonly ThreadMaterialView[] | null | undefined,
  over: () => void,
): ThreadMaterialView[] {
  const kept: ThreadMaterialView[] = []
  let used = 0
  for (const material of input ?? []) {
    if (material.path.trim() === '') continue
    if (kept.length === MAX_MATERIALS) {
      over()
      break
    }
    const line = materialLine(material)
    if (kept.length > 0 && used + line.length + 1 > MATERIALS_BUDGET) {
      over()
      break
    }
    kept.push(material)
    used += line.length + 1
  }
  return kept
}

/** `最近任务回执：[#短号 ]结果（原因：code）：摘要（证据：…）`。 */
function receiptLine(receipt: ReceiptDraft): string {
  const ref = receipt.taskRef === '' ? '' : `#${receipt.taskRef} `
  const status = receipt.outcome === '' ? '' : RECEIPT_OUTCOME_TEXT[receipt.outcome]
  const reason = receipt.reason === '' ? '' : `（原因：${receipt.reason}）`
  const head = status === '' && reason === '' ? '' : `${status}${reason}：`
  const refs = receipt.refs.length === 0 ? '' : `（证据：${receipt.refs.join('；')}）`
  return `最近任务回执：${ref}${head}${receipt.summary}${refs}`
}

/**
 * 200 字块预算：短号 / 结果 / 原因先留，证据是次要的——先整条丢证据，再把摘要
 * 压到 40 字下限。两种丢弃都计入 `over()`，`trimmed` 里留痕。
 */
function receiptDraft(view: ReceiptView, refs: string[], over: () => void): ReceiptDraft {
  const reason = clip(view.reason ?? '', MAX_RECEIPT_REASON)
  const draft: ReceiptDraft = {
    summary: clip(view.summary, MAX_RECEIPT_SUMMARY),
    // 原因已结构化渲染，同一条码不再作为证据重复；没有原因时证据原样保留。
    refs: reason === '' ? refs : refs.filter((ref) => ref !== `error:${reason}` && ref !== `reason:${reason}`),
    taskRef: clip(view.taskRef ?? '', MAX_RECEIPT_TASK_REF),
    outcome: view.outcome ?? '',
    reason,
  }
  while (draft.refs.length > 0 && receiptLine(draft).length > RECEIPT_LINE_BUDGET) {
    draft.refs.pop()
    over()
  }
  const tooLong = receiptLine(draft).length - RECEIPT_LINE_BUDGET
  if (tooLong > 0) {
    // `clip` 自己会补一个「…」，所以多留一个字。
    draft.summary = clip(
      draft.summary,
      Math.max(MIN_RECEIPT_SUMMARY, draft.summary.length - tooLong - 1),
    )
    over()
  }
  return draft
}

interface RenderedBlock {
  block: ContextSizeBlock
  lines: string[]
}

function renderBlocks(draft: Draft): RenderedBlock[] {
  const blocks: RenderedBlock[] = [{ block: 'project', lines: [`项目：${draft.project}`] }]
  blocks.push({
    block: 'live-tasks',
    lines: draft.liveTasks.length === 0
      ? ['同线程进行中的任务：（无）']
      : ['同线程进行中的任务：', ...draft.liveTasks.map(liveTaskLine)],
  })
  if (draft.materials.length > 0) {
    blocks.push({ block: 'materials', lines: ['本线程材料：', ...draft.materials.map(materialLine)] })
  }
  if (draft.receipt !== null) blocks.push({ block: 'receipt', lines: [receiptLine(draft.receipt)] })
  if (draft.pending !== null) {
    blocks.push({ block: 'pending', lines: [`上一轮已答复待确认：${draft.pending}`] })
  }
  blocks.push({
    block: 'facts',
    lines: draft.facts.length === 0
      ? [draft.memoryUnavailable ? MEMORY_UNAVAILABLE_LINE : NO_MEMORY_LINE]
      : ['记忆事实：', ...draft.facts.map(factLine)],
  })
  if (draft.timeLine !== '') blocks.push({ block: 'clock', lines: [draft.timeLine] })
  if (draft.history.length > 0) {
    blocks.push({
      block: 'history',
      lines: [
        '',
        '最近对话（旧→新）：',
        ...draft.history.map(
          (turn) => `${turn.role === 'user' ? '用户' : '助手'}：${clip(turn.text, MAX_HISTORY_CHARS)}`,
        ),
      ],
    })
  }
  return blocks
}

function render(draft: Draft): string[] {
  return renderBlocks(draft).flatMap((rendered) => rendered.lines)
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
    case 'materials':
      return draft.materials.length > 0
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
    case 'materials':
      // Newest first, so the tail is the oldest material.
      draft.materials.pop()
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
    materials: pickMaterials(input.materials, () => trimmed.add('materials')),
    receipt:
      input.receipt === null || input.receipt === undefined
        ? null
        : receiptDraft(
            input.receipt,
            refs.slice(0, MAX_RECEIPT_REFS).map((ref) => clip(ref, MAX_RECEIPT_REF_CHARS)),
            () => trimmed.add('receipt'),
          ),
    pending: pendingAck === '' ? null : clip(pendingAck, MAX_PENDING_CHARS),
    facts: pickFacts(input.facts, () => trimmed.add('facts')),
    memoryUnavailable: input.memoryUnavailable === true,
    history: trimHistory(history),
    timeLine: input.timeLine ?? '',
  }

  while (render(draft).join('\n').length > CONTEXT_PACK_BUDGET) {
    const block = TRIM_ORDER.find((candidate) => canShrink(draft, candidate))
    if (block === undefined) break
    shrink(draft, block)
    trimmed.add(block)
  }

  const blocks = renderBlocks(draft)
  const sizes: Record<ContextSizeBlock, number> = {
    project: 0,
    'live-tasks': 0,
    materials: 0,
    receipt: 0,
    pending: 0,
    facts: 0,
    clock: 0,
    history: 0,
  }
  for (const rendered of blocks) sizes[rendered.block] = rendered.lines.join('\n').length

  return {
    lines: blocks.flatMap((rendered) => rendered.lines),
    trimmed: TRIM_ORDER.filter((block) => trimmed.has(block)),
    sizes,
  }
}
