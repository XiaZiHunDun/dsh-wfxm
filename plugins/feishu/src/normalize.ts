/**
 * Inbound normalization for the Feishu long connection (docs/14 §三).
 *
 * Pure and SDK-free on purpose: the WS layer hands us the raw event object
 * (the lark SDK flattens schema-2.0 envelopes — `header` and `event` merged
 * top-level — but the nested shape is accepted too) and we return the
 * protocol-neutral shape the host feeds to ① `ingestInbound`. Replay dedup by
 * `msgId` (`event_id`) is ①'s job (AR28) — nothing is dropped here except
 * malformed events and bot-authored messages (loop prevention).
 */

import { classifyInboundMessage, isSystemEventType, type InboundClass } from './protocol.js'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/**
 * Slice AS: an attachment referenced by an inbound message. Normalization is
 * pure — the channel downloads the resource afterwards (`messageResource.get`),
 * so this is metadata only. `key` is the Feishu `image_key` / `file_key`.
 */
export type InboundAttachmentKind = 'image' | 'file' | 'audio' | 'video'

export interface InboundAttachment {
  readonly kind: InboundAttachmentKind
  readonly key: string
  readonly name: string | null
  readonly sizeBytes: number | null
  readonly durationMs: number | null
}

export interface NormalizedInbound {
  readonly kind: 'message'
  /** Feishu app id — the ① channel instance id. */
  readonly channelId: string
  /** `event_id` — ①'s `(channel_id, msg_id)` dedup key (AR28). */
  readonly msgId: string
  /** Sender `open_id`; identity pairing is ①'s job. */
  readonly externalUserId: string
  readonly chatId: string | null
  /** Feishu `chat_type` (`p2p` / `group`); `null` when the wire omits it. */
  readonly chatType: string | null
  /**
   * G1 群聊 @ 准入：does this message @ *this* bot? `null` = undeterminable
   * (no bot `open_id`), so ① keeps the pre-G1 behaviour instead of guessing.
   * `@all` never matches — its mention entry carries no `open_id`.
   */
  readonly mentionsBot: boolean | null
  /** Feishu `thread_id` (topic group); maps to ① `topicId`. */
  readonly topicId: string | null
  readonly rootMsgId: string | null
  /** `parent_id` — the message this one replies to, if any. */
  readonly replyToMsgId: string | null
  /** Feishu `message_id` of this inbound message (`null` for some system events). */
  readonly externalMsgId: string | null
  /** Feishu `message_type` (`text`, `image`, ...). */
  readonly messageType: string
  /**
   * Protocol class of this event (docs/14 §三). The same value is persisted in
   * `content.protocol.class` so ① can audit it without re-parsing the wire.
   */
  readonly messageClass: InboundClass
  /**
   * `{ text, ... }` for text messages (① commands read `content.text`);
   * `{ raw, ... }` otherwise. Slice AS adds `attachments` for image/file/
   * audio/media/post messages. Always carries `messageType` and
   * `externalMsgId` so the ① inbox row is self-contained.
   */
  readonly content: Json
  /** Local receive clock — channel timestamps are never trusted (14 §三). */
  readonly receivedAt: string
}

export interface NormalizeOptions {
  /** Fallback when the envelope carries no `app_id` (single-bot setups). */
  readonly defaultChannelId?: string
  /** G1: this bot's own `open_id` (`bot/v3/info`), needed to recognize `@bot`. */
  readonly botOpenId?: string | null
  readonly now?: () => Date
}

/**
 * A `card.action.trigger` event (button click), normalized for ①.
 *
 * The button value is passed through untouched: ① decides whether it is an
 * approval answer (`approval_id` / `decision` / `nonce`) or something else, and
 * the approval of record stays in ③ (AR10). `msgId` is again the dedup key.
 */
export interface NormalizedCardAction {
  readonly kind: 'card_action'
  readonly channelId: string
  /** `event_id` — replays of the same click collapse onto one inbox row (AR28). */
  readonly msgId: string
  /** `operator.open_id` who clicked. */
  readonly externalUserId: string
  readonly chatId: string | null
  /** `context.open_message_id` — the card itself (used to patch it later). */
  readonly externalMsgId: string | null
  /** Reply to the card message so a text fallback lands under it. */
  readonly replyToMsgId: string | null
  /** `action.value` verbatim. */
  readonly action: Json
  readonly receivedAt: string
}

interface LooseRecord {
  [key: string]: unknown
}

function asRecord(value: unknown): LooseRecord | null {
  return typeof value === 'object' && value !== null ? value as LooseRecord : null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Parse the Feishu message `content` JSON string without ever throwing. */
export function parseFeishuContent(raw: unknown): Json {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw) as Json
  } catch {
    return raw
  }
}

/**
 * G1 群聊 @ 准入：does `mentions` contain this bot? Feishu lists every @ target
 * there; `@all` arrives as `{ key: '@_all', id: {} }`, so it can never match a
 * real `open_id`. No bot identity → `null` (unknown), never a guess.
 */
function mentionsBotOf(mentions: unknown, botOpenId: string | null): boolean | null {
  if (botOpenId === null) return null
  const list = Array.isArray(mentions) ? mentions : []
  return list.some((item) => asText(asRecord(asRecord(item)?.id)?.open_id) === botOpenId)
}

function numberish(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return null
}

function attachment(
  kind: InboundAttachmentKind,
  key: unknown,
  extra: { name?: unknown; size?: unknown; duration?: unknown } = {},
): InboundAttachment | null {
  const fileKey = asText(key)
  if (fileKey === null) return null
  return {
    kind,
    key: fileKey,
    name: asText(extra.name),
    sizeBytes: numberish(extra.size),
    durationMs: numberish(extra.duration),
  }
}

/** Image / file / audio / media message payloads (docs/14 §三). */
function extractAttachments(messageType: string, record: LooseRecord | null): InboundAttachment[] {
  if (record === null) return []
  const one = (value: InboundAttachment | null): InboundAttachment[] => value === null ? [] : [value]
  switch (messageType) {
    case 'image':
      return one(attachment('image', record.image_key))
    case 'file':
      return one(attachment('file', record.file_key, {
        name: record.file_name,
        size: record.file_size,
      }))
    case 'audio':
      return one(attachment('audio', record.file_key, {
        name: record.file_name,
        duration: record.duration,
      }))
    case 'media':
      return one(attachment('video', record.file_key, {
        name: record.file_name,
        duration: record.duration,
      }))
    default:
      // sticker / share_chat / ... stay text-less with `raw` only.
      return []
  }
}

/** Rich post: title + lines of text, inline images/videos collected in order. */
function extractPost(parsed: Json): { text: string; attachments: InboundAttachment[] } | null {
  const record = asRecord(parsed)
  if (record === null) return null
  const lines: string[] = []
  const attachments: InboundAttachment[] = []
  // Feishu: `{ title, content: [[{tag:'text'|'img'|'a'|'at'|'emotion'|'media'}]] }`
  const rows = Array.isArray(record.content) ? record.content : []
  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const parts: string[] = []
    for (const rawPart of row) {
      const part = asRecord(rawPart)
      if (part === null) continue
      if (part.tag === 'img') {
        const image = attachment('image', part.image_key)
        if (image !== null) attachments.push(image)
        continue
      }
      if (part.tag === 'media') {
        const video = attachment('video', part.file_key)
        if (video !== null) attachments.push(video)
        continue
      }
      const text = postPartText(part)
      if (text !== null) parts.push(text)
    }
    if (parts.length > 0) lines.push(parts.join(''))
  }
  const title = asText(record.title)
  const body = [title, ...lines].filter((line): line is string => line !== null && line.trim() !== '').join('\n')
  if (body === '' && attachments.length === 0) return null
  return { text: body, attachments }
}

/**
 * One post inline element as text. `at` / `emotion` / `a` used to be dropped,
 * which silently changed the meaning of a sentence (`@张三 看一下` → ` 看一下`).
 */
function postPartText(part: LooseRecord): string | null {
  switch (part.tag) {
    case 'a': {
      const label = asText(part.text)
      const href = asText(part.href)
      if (label === null) return href
      return href !== null && href !== label ? `${label} (${href})` : label
    }
    case 'at': {
      const name = asText(part.user_name) ?? asText(part.user_id)
      return name === null ? '@某人' : `@${name}`
    }
    case 'emotion': {
      const emoji = asText(part.emoji_type)
      return emoji === null ? '[表情]' : `[${emoji}]`
    }
    default:
      return typeof part.text === 'string' ? part.text : null
  }
}

/**
 * Structured messages become one human summary line (docs/14 §三). The raw JSON
 * stays in `content.raw`, so nothing is lost when the summary is incomplete.
 */
function describeStructured(messageType: string, record: LooseRecord | null): string | null {
  if (record === null) return null
  const label = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  switch (messageType) {
    case 'sticker':
      return '[表情]'
    case 'location': {
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const address = typeof record.address === 'string' ? record.address.trim() : ''
      const latitude = numberish(record.latitude)
      const longitude = numberish(record.longitude)
      const coordinates = latitude !== null && longitude !== null ? `${latitude}, ${longitude}` : ''
      const parts = [name === '' ? '[位置]' : name, address, coordinates].filter((item) => item !== '')
      return parts.join(' · ')
    }
    case 'share_chat':
      return `[群名片] ${label(record.chat_id, '未知群')}`
    case 'share_user':
      return `[个人名片] ${label(record.user_id, '未知用户')}`
    case 'merge_forward': {
      const messages = Array.isArray(record.message_list) ? record.message_list : []
      return `[合并转发的聊天记录] 共 ${messages.length} 条`
    }
    case 'calendar': {
      const summary = label(record.summary, '日程')
      const start = label(record.start_time, '')
      const end = label(record.end_time, '')
      const window = start === '' ? '' : end === '' ? start : `${start} ~ ${end}`
      return window === '' ? `[日程] ${summary}` : `[日程] ${summary}（${window}）`
    }
    case 'vote': {
      const topic = label(record.topic, '投票')
      const options = Array.isArray(record.options)
        ? record.options.filter((item): item is string => typeof item === 'string').slice(0, 8)
        : []
      return options.length === 0 ? `[投票] ${topic}` : `[投票] ${topic}：${options.join(' / ')}`
    }
    case 'todo':
      return `[待办] ${label(record.summary, label(record.task_id, '未命名待办'))}`
    default:
      return null
  }
}

/**
 * Normalize one `im.message.receive_v1` event. Returns `null` when the event
 * is malformed or bot-authored — the caller logs metadata, never content.
 */
export function normalizeFeishuMessageEvent(
  event: unknown,
  options?: NormalizeOptions,
): NormalizedInbound | null {
  const root = asRecord(event)
  if (root === null) return null
  // The SDK flattens schema 2.0 (`{...header, ...event}`); accept both shapes.
  const header = asRecord(root.header) ?? root
  const body = asRecord(root.event) ?? root

  const sender = asRecord(body.sender)
  if (sender?.sender_type === 'app') return null // bot-authored: loop prevention
  const senderId = asRecord(sender?.sender_id)
  const externalUserId = asText(senderId?.open_id)
  const message = asRecord(body.message) ?? {}

  const msgId = asText(header.event_id)
  const channelId = asText(header.app_id) ?? options?.defaultChannelId ?? null
  const externalMsgId = asText(message?.message_id)
  const chatId = asText(message?.chat_id)
  const chatType = asText(message?.chat_type)
  // G1: only *this* bot's `open_id` counts; `mentions` is wire metadata, so a
  // group message that @s someone else must not wake the model either.
  const mentionsBot = mentionsBotOf(message?.mentions, asText(options?.botOpenId))
  const messageType = asText(message?.message_type)
  if (
    msgId === null || channelId === null || externalUserId === null
    || externalMsgId === null || chatId === null || messageType === null
  ) {
    return null
  }

  const parsed = parseFeishuContent(message.content)
  const parsedRecord = asRecord(parsed)
  const messageClass = classifyInboundMessage(messageType)
  const text = messageType === 'text' && typeof parsedRecord?.text === 'string'
    ? parsedRecord.text
    : null
  // Slice AS: rich posts carry their own text plus inline images; other media
  // messages carry a key we hand to the channel for download.
  const post = messageType === 'post' ? extractPost(parsed) : null
  const attachments = messageType === 'post'
    ? post?.attachments ?? []
    : extractAttachments(messageType, parsedRecord)
  // Structured messages (location / share_chat / ...) carry no `text`; the
  // summary is what makes them readable without losing `raw`.
  const structuredText = messageClass === 'structured'
    ? describeStructured(messageType, parsedRecord)
    : null
  const bodyText = text ?? post?.text ?? structuredText ?? null
  // Plain JSON: `InboundAttachment` is an interface, and `Json` requires an
  // implicit index signature, so map field by field.
  const attachmentJson: Json = attachments.map((item) => ({
    kind: item.kind,
    key: item.key,
    name: item.name,
    sizeBytes: item.sizeBytes,
    durationMs: item.durationMs,
  }))
  // The class is declared by the channel and persisted with the row, so ① never
  // has to guess from the wire name (and an unknown type is auditable).
  const protocol: Json = { class: messageClass, wire: messageType }
  const content: Json = bodyText !== null
    ? {
      text: bodyText,
      messageType,
      externalMsgId,
      protocol,
      // Structured summaries are lossy by nature; keep the wire JSON alongside.
      ...structuredText === null ? {} : { raw: parsed },
      ...attachments.length === 0 ? {} : { attachments: attachmentJson },
    }
    : {
      messageType,
      externalMsgId,
      protocol,
      raw: parsed,
      ...attachments.length === 0 ? {} : { attachments: attachmentJson },
    }

  return {
    kind: 'message',
    channelId,
    msgId,
    externalUserId,
    chatId,
    chatType,
    mentionsBot,
    topicId: asText(message.thread_id),
    rootMsgId: asText(message.root_id),
    replyToMsgId: asText(message.parent_id),
    externalMsgId,
    messageType,
    messageClass,
    content,
    receivedAt: (options?.now ?? (() => new Date()))().toISOString(),
  }
}

/** Keep only JSON-serializable values; anything else becomes `null`. */
function toJson(value: unknown): Json {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value)) as Json
  } catch {
    return null
  }
}

/**
 * Normalize one `card.action.trigger` event (docs/14 §二/§六).
 *
 * Returns `null` for malformed events; a valid event without a button value is
 * still returned (with `action: null`) so ① can audit the ignored click instead
 * of it disappearing.
 */
export function normalizeFeishuCardActionEvent(
  event: unknown,
  options?: NormalizeOptions,
): NormalizedCardAction | null {
  const root = asRecord(event)
  if (root === null) return null
  // The SDK flattens schema 2.0 (`{...header, ...event}`); accept both shapes.
  const header = asRecord(root.header) ?? root
  const body = asRecord(root.event) ?? root

  const operator = asRecord(body.operator)
  const externalUserId = asText(operator?.open_id)
  const action = asRecord(body.action)
  const context = asRecord(body.context)

  const msgId = asText(header.event_id)
  const channelId = asText(header.app_id) ?? options?.defaultChannelId ?? null
  if (msgId === null || channelId === null || externalUserId === null || action === null) return null

  const cardMessageId = asText(context?.open_message_id)
  return {
    kind: 'card_action',
    channelId,
    msgId,
    externalUserId,
    chatId: asText(context?.open_chat_id),
    externalMsgId: cardMessageId,
    replyToMsgId: cardMessageId,
    action: toJson(action.value),
    receivedAt: (options?.now ?? (() => new Date()))().toISOString(),
  }
}

/** Human summary for a system event; context only, never a user request. */
function systemEventText(
  eventType: string,
  detail: { chatId: string | null; externalMsgId: string | null; emoji: string | null },
): string {
  const ref = detail.externalMsgId ?? detail.chatId ?? '未知对象'
  const emoji = detail.emoji === null ? '' : ` ${detail.emoji}`
  switch (eventType) {
    case 'im.message.recalled_v1':
      return `[撤回] 消息 ${ref} 已撤回`
    case 'im.message.reaction.created_v1':
      return `[表情] 消息 ${ref} 收到表情${emoji}`
    case 'im.message.reaction.deleted_v1':
      return `[表情] 消息 ${ref} 的表情${emoji} 已撤销`
    case 'im.chat.member.bot.added_v1':
      return `[群变更] 机器人加入群 ${ref}`
    case 'im.chat.member.bot.deleted_v1':
      return `[群变更] 机器人离开群 ${ref}`
    default:
      return `[系统事件] ${eventType}`
  }
}

/**
 * Normalize one subscribed system event (docs/14 §三): recall, reaction
 * created/deleted, bot added/removed. The result uses the same `NormalizedInbound`
 * shape with `messageClass: 'system'`, so it lands in ① `inbox` (audit + thread
 * context) and is never answered — `ingestInbound` short-circuits that class.
 *
 * Feishu has no official "message edited" event; an edit arrives as a new
 * `im.message.receive_v1` with a new `message_id`, which is already a normal
 * inbound message. `normalizeFeishuMessageEvent` stays the only path for it.
 */
export function normalizeFeishuSystemEvent(
  event: unknown,
  eventType?: string,
  options?: NormalizeOptions,
): NormalizedInbound | null {
  const root = asRecord(event)
  if (root === null) return null
  // The SDK flattens schema 2.0 (`{...header, ...event}`); accept both shapes.
  const header = asRecord(root.header) ?? root
  const body = asRecord(root.event) ?? root

  const msgId = asText(header.event_id)
  const channelId = asText(header.app_id) ?? options?.defaultChannelId ?? null
  const type = asText(header.event_type) ?? eventType ?? null
  if (msgId === null || channelId === null || type === null || !isSystemEventType(type)) return null

  const message = asRecord(body.message) ?? {}
  const ids = asRecord(body.operator_id)
    ?? asRecord(body.user_id)
    ?? asRecord(asRecord(body.operator)?.operator_id)
  const externalUserId = asText(ids?.open_id) ?? asText(asRecord(body.operator)?.open_id)
  // No operator → we cannot pair the event to an actor; dropping it is safer
  // than attributing a recall to the owner.
  if (externalUserId === null) return null

  const chatId = asText(body.chat_id) ?? asText(message.chat_id)
  const externalMsgId = asText(body.message_id) ?? asText(message.message_id)
  const emoji = asText(asRecord(body.reaction_type)?.emoji_type)
  // `summary`, never `text`: ①' `threadHistory`/digest treat any `text` as a
  // user turn, and a recall notice must not become model input
  // (`inboundText` only reads `text`).
  const content: Json = {
    event: type,
    messageType: type,
    summary: systemEventText(type, { chatId, externalMsgId, emoji }),
    externalMsgId,
    protocol: { class: 'system', wire: type },
    raw: toJson(body),
  }

  return {
    kind: 'message',
    channelId,
    msgId,
    externalUserId,
    chatId,
    // System events carry no chat type / @ information: ① never gates them.
    chatType: null,
    mentionsBot: null,
    topicId: null,
    rootMsgId: null,
    replyToMsgId: null,
    externalMsgId,
    messageType: type,
    messageClass: 'system',
    content,
    receivedAt: (options?.now ?? (() => new Date()))().toISOString(),
  }
}
