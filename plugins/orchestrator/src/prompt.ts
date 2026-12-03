/**
 * Prompt for the front-desk decision run (docs/23 §三 / spec Slice CA §4).
 *
 * The model sees one message plus the *minimum* context needed to classify it:
 * the project name (already resolved by ①), the live task on this thread and a
 * short tail of the conversation. It never sees tools (except the
 * status/control seam), history beyond the tail, or the repository (AR25 / #11).
 *
 * Slice CA: the output contract is exactly seven actions —
 * `answer / ack / ask / accept / attach / ignore / stop`. Reminders, todos,
 * mail-todo extraction and calendar reads no longer appear here at all: they are
 * S1 rule atoms and never reach the model.
 */

import { stablePrefixLines } from './prompt-prefix.js'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  text: string
}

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
  /** Live task subscribed on the same thread (status in ⑤'s live set). */
  liveTask?: { id: string; status: string; intent: string } | null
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
  turnId?: string
}

const MAX_CONTEXT_INTENT = 120
const MAX_HISTORY_TURNS = 8
const MAX_HISTORY_CHARS = 220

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

function clip(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

export function buildDecisionPrompt(context: DecisionContextInput): string {
  const project = context.projectName === null || context.projectName === undefined || context.projectName.trim() === ''
    ? '（无）'
    : clip(context.projectName, 60)
  const live = context.liveTask === null || context.liveTask === undefined
    ? '（无）'
    : `${context.liveTask.status} / ${clip(context.liveTask.intent, MAX_CONTEXT_INTENT)}`
  const history = (context.history ?? [])
    .filter((turn) => turn.text.trim() !== '')
    .slice(-MAX_HISTORY_TURNS)
    .map((turn) => `${turn.role === 'user' ? '用户' : '助手'}：${clip(turn.text, MAX_HISTORY_CHARS)}`)
  const toolsEnabled = context.toolsEnabled === true
  const writeToolsEnabled = context.writeToolsEnabled === true && context.turnId !== undefined && context.turnId !== ''
  const mediaToolsEnabled = context.mediaToolsEnabled === true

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

  return [
    ...stablePrefixLines(toolsEnabled, writeToolsEnabled, mediaToolsEnabled),
    '',
    `项目：${project}`,
    `同线程进行中的任务：${live}`,
    `当前时间：${formatNow(context.now ?? new Date())}（${TIME_ZONE}）`,
    ...history.length === 0 ? [] : ['', '最近对话（旧→新）：', ...history],
    '',
    '消息：',
    '"""',
    context.text.trim(),
    '"""',
    ...ticket,
  ].join('\n')
}
