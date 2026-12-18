/**
 * 结构化消息策略（docs/33 G7，Slice S-BB）.
 *
 * 位置卡片、合并转发、名片、日程、投票、待办在 ① 里已经是 `structured` 类，
 * 渠道把摘要写成一行 `content.text` 后送进前台。此前它们和普通文本一样交给
 * 模型，于是 `ignore` 还是 `answer` 全凭当轮模型——同一条位置有时被答、有时被吞。
 *
 * 本模块给出确定性策略：结构化消息是**数据层**，不构成指令，因此
 * 1) 不进模型；2) 除表情外都回一句固定回执（说清收到了什么）；3) 永不建任务。
 *
 * 回执只用渠道摘要，不读 `content.raw`：摘要已经是唯一的可展示文本，没有摘要
 * （未知 wire）就用通用一句，绝不猜内容。
 */

import { classifyInbound, type InboxItem } from '@dsh-wfxm/gateway'

export type StructuredKind =
  | 'sticker'
  | 'location'
  | 'merge_forward'
  | 'share_chat'
  | 'share_user'
  | 'calendar'
  | 'vote'
  | 'todo'
  | 'other'

export const STRUCTURED_KINDS: readonly StructuredKind[] = [
  'sticker',
  'location',
  'merge_forward',
  'share_chat',
  'share_user',
  'calendar',
  'vote',
  'todo',
  'other',
]

/** 回执里引用的摘要长度上限；位置地址可能很长。 */
export const MAX_STRUCTURED_DETAIL = 80

const KNOWN_WIRES = new Set<string>(STRUCTURED_KINDS.filter((kind) => kind !== 'other'))

const STRUCTURED_LABEL: Record<Exclude<StructuredKind, 'sticker'>, string> = {
  location: '位置',
  merge_forward: '合并转发',
  share_chat: '群名片',
  share_user: '个人名片',
  calendar: '日程',
  vote: '投票',
  todo: '待办',
  other: '结构化消息',
}

function clip(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/** `content.protocol.wire` 优先，老行回退到 `content.messageType`；都没有就是 `null`。 */
function wireOf(content: InboxItem['content']): string | null {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return null
  const record = content as Record<string, unknown>
  const protocol = record.protocol
  if (typeof protocol === 'object' && protocol !== null && !Array.isArray(protocol)) {
    const wire = (protocol as Record<string, unknown>).wire
    if (typeof wire === 'string' && wire !== '') return wire
  }
  const messageType = record.messageType
  return typeof messageType === 'string' && messageType !== '' ? messageType : null
}

/**
 * `null` = 不是结构化消息，照旧走决策链；否则给出策略分支。
 * 认不出 wire 的结构化消息归 `other`，不按 `unmapped` 处理（① 已经把它当聊天收下）。
 */
export function structuredKindOf(inbox: Pick<InboxItem, 'kind' | 'content'>): StructuredKind | null {
  if (classifyInbound({ kind: inbox.kind, content: inbox.content }) !== 'structured') return null
  const wire = wireOf(inbox.content)
  return wire !== null && KNOWN_WIRES.has(wire) ? wire as StructuredKind : 'other'
}

/**
 * 固定回执；`null` 表示这类消息不需要回（表情只记上下文）。
 * 摘要开头自带的 `[位置]` / `[群名片]` 前缀会去掉，避免「收到位置：[位置] …」。
 */
export function structuredReplyOf(kind: StructuredKind, summary: string): string | null {
  if (kind === 'sticker') return null
  // S-BG：合并转发的摘要现在带正文（多行），回执只要第一行的条数——
  // 把转发内容复读一遍只会挤掉 80 字预算，正文已经进了上下文。
  const firstLine = summary.split('\n')[0] ?? ''
  const detail = clip(firstLine.replace(/^\[[^\]]*\]\s*/, ''), MAX_STRUCTURED_DETAIL)
  const body = detail === '' ? '' : `：${detail}`
  // 真机 2026-12-18：飞书 OpenAPI 不返回合并转发的子消息（body 里只有
  // "Merged and Forwarded Message"），此时不能声称「已放进上下文」。
  if (kind === 'merge_forward' && body === '') {
    return '收到合并转发，但飞书没有返回其中的消息内容；把要处理的要点发我一句，或直接说要基于它做什么。'
  }
  return `收到${STRUCTURED_LABEL[kind]}${body}。已放进上下文；需要我基于它做什么，直接说。`
}
