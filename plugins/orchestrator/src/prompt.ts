/**
 * Prompt for the front-desk decision run (docs/23 §三 / spec Slice CA §4).
 *
 * The model sees one message plus the *minimum* context needed to classify it:
 * the project (already resolved by ①), the live tasks on this thread, the last
 * receipt, an unconfirmed ack, and a short tail of the conversation. It never
 * sees tools (except the status/control seam), history beyond the tail, or the
 * repository (AR25 / #11).
 *
 * Slice CA: the output contract is exactly seven actions —
 * `answer / ack / ask / accept / attach / ignore / stop`. Reminders, todos,
 * mail-todo extraction and calendar reads no longer appear here at all: they are
 * S1 rule atoms and never reach the model.
 *
 * Slice S-B (docs/33 §4.4): the volatile tail is a `ContextPack`
 * (`context-pack.ts`) with declared budgets and a trim trace. The stable prefix
 * still comes from `prompt-prefix.ts` and is byte-identical across turns.
 */

import {
  buildContextPack,
  type ContextBlockId,
  type ConversationTurn,
  type LiveTaskView,
  type MemoryFactView,
  type ReceiptView,
} from './context-pack.js'
import { stablePrefixLines } from './prompt-prefix.js'
import type { ThreadMaterialView } from './materials.js'

export type { ConversationTurn, LiveTaskView, MemoryFactView, ReceiptView } from './context-pack.js'
export type { ThreadMaterialView } from './materials.js'

/** @deprecated Slice CA: 提醒列表不再注入提示词，仅为兼容旧调用保留。 */
export interface ReminderPromptItem {
  index: number
  when: string
  text: string
  repeatLabel: string
}

export interface DecisionContextInput {
  /** Plain text body of the inbound message. */
  text: string
  /** Project resolved by ① for this chat, if any. */
  projectName?: string | null
  /** Resolved project id; the pack shows only its short form. */
  projectId?: string | null
  /**
   * Live tasks on the same thread (status in ⑤'s live set), newest first. The
   * pack keeps two: one task can no longer answer "那两个任务哪个好了".
   */
  liveTasks?: readonly LiveTaskView[]
  /**
   * Slice S-BA (docs/33 G3): 本线程最近用过的附件（新到旧），由宿主给的对话
   * 历史抽出；没有材料时不渲染，也不占行。
   */
  materials?: readonly ThreadMaterialView[] | null
  /** The last receipt this thread received, if any (docs/33 G6). */
  receipt?: ReceiptView | null
  /** The previous turn's `ack` the owner never confirmed (docs/33 G5). */
  pendingAck?: string | null
  /**
   * Slice S-E (docs/33 §4.5): read-only facts recalled by the host. Empty /
   * absent renders the explicit "本次无长期记忆" line; the pack never guesses.
   */
  facts?: readonly MemoryFactView[] | null
  /** AR13: recall port missing/threw; render "service unavailable" instead of "no memory". */
  memoryUnavailable?: boolean
  /**
   * Recent turns of this thread, oldest first (① `threadHistory`). This is what
   * makes a follow-up ("那它现在呢？", "改成只统计 /var") decidable; it is not
   * the full transcript, only the last few clipped turns.
   */
  history?: readonly ConversationTurn[]
  /** 当前时间（缺省系统时间），始终展示给模型。 */
  now?: Date
  /** @deprecated Slice CA: 不再注入待触发提醒。 */
  reminders?: readonly ReminderPromptItem[]
  /** @deprecated Slice CA: 不再注入未完成待办。 */
  todoItems?: readonly { index: number; text: string }[]
  /**
   * Slice CB (P0-2): the runtime has `task_status` (read-only). Task creation
   * happens through the deterministic submit port, not a model tool.
   */
  toolsEnabled?: boolean
  /**
   * Slice CB (P0-3): the runtime also has `task_control` / `task_rollback`,
   * which need this turn's ticket. `turnId` is this turn's inbox id; it is the
   * only thread any control tool may write to.
   */
  writeToolsEnabled?: boolean
  /** docs/25 H-5: `image_understand` / `image_generate` are mounted this turn. */
  mediaToolsEnabled?: boolean
  /**
   * Slice S-U: the deployment mounted a read-only query whitelist, so the
   * `frontdesk.query` block is part of the prefix. Default off = the action is
   * not taught and parses as `unknown-action`.
   */
  queryToolsEnabled?: boolean
  turnId?: string
}

/**
 * Slice S-BQ (docs/25 E-2): characters per prompt section, so the usage report
 * can reconcile "saved" tokens against "injected" context. `total` is the exact
 * `prompt.length`; the parts exclude the separators between sections.
 */
export interface DecisionPromptSizes {
  prefix: number
  project: number
  liveTasks: number
  materials: number
  receipt: number
  pending: number
  facts: number
  clock: number
  history: number
  message: number
  ticket: number
  total: number
}

/** The prompt plus the blocks the pack had to trim (docs/33 §4.4). */
export interface DecisionPromptTrace {
  prompt: string
  trimmed: readonly ContextBlockId[]
  sizes: DecisionPromptSizes
}

const TIME_ZONE = 'Asia/Shanghai'

/** `2026-11-18 11:00`（上海墙钟）；只用于提示词，不参与存储。 */
function formatNow(when: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(when)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

/**
 * Slice S-B: the tail, with the blocks that were trimmed. The caller records
 * them in the outcome note (`context:trimmed:<block>`) so the audit can explain
 * why the model saw less than the thread contained.
 */
export function buildDecisionPromptTrace(context: DecisionContextInput): DecisionPromptTrace {
  const toolsEnabled = context.toolsEnabled === true
  const writeToolsEnabled = context.writeToolsEnabled === true && context.turnId !== undefined && context.turnId !== ''
  const mediaToolsEnabled = context.mediaToolsEnabled === true
  const queryToolsEnabled = context.queryToolsEnabled === true

  // docs/25 C-4: stable prefix first, volatile tail last. The per-turn ticket
  // is appended in the tail so a new inbox id never changes the prefix bytes.
  const ticketUses = [
    ...writeToolsEnabled
      ? [
          `task_control(taskId, action, turnId="${context.turnId ?? ''}")`,
          `task_rollback(taskId, turnId="${context.turnId ?? ''}")`,
        ]
      : [],
    ...mediaToolsEnabled ? [`image_generate(prompt, turnId="${context.turnId ?? ''}")`] : [],
  ]
  const ticket = ticketUses.length === 0
    ? []
    : [
        '',
        `本轮回合票据：${context.turnId ?? ''}`,
        `上面的 <turnId> 用这个值：${ticketUses.join('；')}。`,
      ]

  const pack = buildContextPack({
    projectName: context.projectName ?? null,
    projectId: context.projectId ?? null,
    liveTasks: context.liveTasks ?? [],
    materials: context.materials ?? [],
    receipt: context.receipt ?? null,
    pendingAck: context.pendingAck ?? null,
    facts: context.facts ?? [],
    memoryUnavailable: context.memoryUnavailable === true,
    history: context.history ?? [],
    timeLine: `当前时间：${formatNow(context.now ?? new Date())}（${TIME_ZONE}）`,
  })

  const prompt = [
    ...stablePrefixLines(toolsEnabled, writeToolsEnabled, mediaToolsEnabled, queryToolsEnabled),
    '',
    ...pack.lines,
    '',
    '消息：',
    '"""',
    context.text.trim(),
    '"""',
    ...ticket,
  ].join('\n')
  const prefixChars = stablePrefixLines(toolsEnabled, writeToolsEnabled, mediaToolsEnabled, queryToolsEnabled)
    .join('\n').length

  return {
    prompt,
    trimmed: pack.trimmed,
    sizes: {
      prefix: prefixChars,
      project: pack.sizes.project,
      liveTasks: pack.sizes['live-tasks'],
      materials: pack.sizes.materials,
      receipt: pack.sizes.receipt,
      pending: pack.sizes.pending,
      facts: pack.sizes.facts,
      clock: pack.sizes.clock,
      history: pack.sizes.history,
      message: context.text.trim().length,
      ticket: ticket.join('\n').length,
      total: prompt.length,
    },
  }
}

export function buildDecisionPrompt(context: DecisionContextInput): string {
  return buildDecisionPromptTrace(context).prompt
}
