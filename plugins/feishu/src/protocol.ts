/**
 * Feishu wire ↔ channel protocol mapping (docs/14 §三/§五).
 *
 * Neutral classes live in ① `plugins/gateway/src/protocol.ts`; this module is
 * the adapter-side mirror (AR32 forbids importing ① from the channel). It is
 * deliberately small and table-driven so `scripts/verify-channel-protocol.mjs`
 * can assert the two sides agree — that is the CI anchor against "a new Feishu
 * type silently starts behaving as chat".
 *
 * Rules:
 * - every inbound `message_type` maps to exactly one class (`unmapped` when we
 *   have never seen it);
 * - every outbound class has a wire form and a text degradation (the transport
 *   enforces it, see `transport.ts`).
 */

export type InboundClass =
  | 'text'
  | 'attachment'
  | 'structured'
  | 'action'
  | 'system'
  | 'control'
  | 'unmapped'

export type OutboundClass = 'text' | 'rich' | 'card' | 'attachment' | 'reaction'

/** Feishu `message_type` → class. Keep in sync with ① `MESSAGE_TYPE_CLASSES`. */
export const INBOUND_MESSAGE_CLASSES: Readonly<Record<string, InboundClass>> = {
  text: 'text',
  post: 'text',
  image: 'attachment',
  file: 'attachment',
  audio: 'attachment',
  media: 'attachment',
  sticker: 'structured',
  location: 'structured',
  share_chat: 'structured',
  share_user: 'structured',
  merge_forward: 'structured',
  calendar: 'structured',
  vote: 'structured',
  todo: 'structured',
}

export const STRUCTURED_MESSAGE_TYPES: readonly string[] = Object.entries(INBOUND_MESSAGE_CLASSES)
  .filter(([, value]) => value === 'structured')
  .map(([key]) => key)

/** Subscribed system events (docs/14 §三). They update context, never reply. */
export const SYSTEM_EVENT_TYPES: readonly string[] = [
  'im.message.recalled_v1',
  'im.message.reaction.created_v1',
  'im.message.reaction.deleted_v1',
  'im.chat.member.bot.added_v1',
  'im.chat.member.bot.deleted_v1',
]

export function isSystemEventType(eventType: string): boolean {
  return SYSTEM_EVENT_TYPES.includes(eventType)
}

/** Unknown or empty type is `unmapped` — audited + answered, never chat. */
export function classifyInboundMessage(messageType: string | null | undefined): InboundClass {
  if (typeof messageType !== 'string' || messageType === '') return 'unmapped'
  const known = INBOUND_MESSAGE_CLASSES[messageType]
  if (known !== undefined) return known
  return isSystemEventType(messageType) ? 'system' : 'unmapped'
}

/** Outbound class → Feishu `msg_type` (documentation + verifier anchor). */
export const OUTBOUND_WIRE: Readonly<Record<OutboundClass, string>> = {
  text: 'text',
  rich: 'post|interactive',
  card: 'interactive',
  attachment: 'file|image',
  reaction: 'im.v1.messageReaction.create',
}

export interface Mention {
  /** Target `open_id` (Feishu text/post `at` accepts `user_id` = open_id). */
  readonly openId: string
  readonly name?: string
}

export function isMention(value: unknown): value is Mention {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.openId === 'string' && record.openId !== ''
}

/** `<at user_id="ou_x">name</at>` for `msg_type: text`. */
export function renderMention(mention: Mention): string {
  const label = mention.name ?? ''
  return `<at user_id="${mention.openId}">${label}</at>`
}

/**
 * Neutral rich payload (docs/14 §五). `text` is mandatory: it is both the post
 * body and the degradation target, so a rich message can never be lost.
 */
export interface RichPayload {
  readonly kind: 'rich'
  readonly format: 'post' | 'markdown'
  readonly text: string
  readonly title?: string
  readonly markdown?: string
  readonly mentions?: readonly Mention[]
}

export function isRichPayload(payload: unknown): payload is RichPayload {
  if (typeof payload !== 'object' || payload === null) return false
  const record = payload as Record<string, unknown>
  return record.kind === 'rich'
    && (record.format === 'post' || record.format === 'markdown')
    && typeof record.text === 'string'
    && record.text !== ''
}

/**
 * Neutral reaction ack (docs/14 §五): a light "seen" without a chat bubble.
 * `text` is the fallback when the reaction API is unavailable.
 */
export interface ReactionPayload {
  readonly kind: 'reaction'
  /** Feishu `emoji_type`, e.g. `DONE` / `OK` / `THUMBSUP`. */
  readonly emojiType: string
  readonly targetMsgId?: string
  readonly text: string
}

export function isReactionPayload(payload: unknown): payload is ReactionPayload {
  if (typeof payload !== 'object' || payload === null) return false
  const record = payload as Record<string, unknown>
  return record.kind === 'reaction'
    && typeof record.emojiType === 'string'
    && record.emojiType !== ''
}
