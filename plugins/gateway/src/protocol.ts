/**
 * Channel protocol vocabulary (docs/14 §三/§五 · docs/15 §三).
 *
 * This is the single source of truth for "what kinds of message exist". Every
 * inbound event ends up in exactly one `InboundClass`, every outbound payload in
 * exactly one `OutboundClass`; anything that does not fit is `unmapped` and is
 * audited instead of silently becoming chat.
 *
 * ① does not parse channel payloads here. The channel declares its inbound class
 * in `content.protocol.class` (`{ class, wire }`), and this module falls back to
 * the wire-name table for rows written before the declaration existed. The
 * Feishu adapter mirrors the same tables (AR32 forbids importing ①) and
 * `scripts/verify-channel-protocol.mjs` asserts both sides agree — that suite is
 * the CI anchor: a new wire type without a class fails there.
 *
 * Adding a member is a protocol change: register it in the class list, give it a
 * wire mapping, and (for outbound) a one-hop degradation target that is itself
 * terminal. The verifier rejects dangling targets and cycles.
 */

import type { InboxKind, Json } from './model.js'

export type InboundClass =
  | 'text'
  | 'attachment'
  | 'structured'
  | 'action'
  | 'system'
  | 'control'
  | 'unmapped'

export const INBOUND_CLASSES: readonly InboundClass[] = [
  'text',
  'attachment',
  'structured',
  'action',
  'system',
  'control',
  'unmapped',
]

/**
 * Classes that may open/continue a conversation turn. `action` / `control` /
 * `system` bypass the model by design; `unmapped` may never reach it.
 */
export const CONVERSATIONAL_INBOUND_CLASSES: readonly InboundClass[] = [
  'text',
  'attachment',
  'structured',
]

export type OutboundClass = 'text' | 'rich' | 'card' | 'attachment' | 'reaction'

export const OUTBOUND_CLASSES: readonly OutboundClass[] = [
  'text',
  'rich',
  'card',
  'attachment',
  'reaction',
]

/**
 * One-hop degradation target; `null` means "terminal, nothing below it". All
 * degraded payloads must stay inside the class set — never fall back to raw
 * channel JSON.
 */
export const OUTBOUND_DEGRADES_TO: Readonly<Record<OutboundClass, OutboundClass | null>> = {
  text: null,
  rich: 'text',
  card: 'text',
  attachment: 'text',
  reaction: 'text',
}

/**
 * Wire `message_type` → inbound class. Feishu's vocabulary is the source; an
 * unknown name is `unmapped` (audited + answered) rather than chat.
 */
const MESSAGE_TYPE_CLASSES: Readonly<Record<string, InboundClass>> = {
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

export const STRUCTURED_MESSAGE_TYPES: readonly string[] = Object.entries(MESSAGE_TYPE_CLASSES)
  .filter(([, value]) => value === 'structured')
  .map(([key]) => key)

/**
 * Channel system events (docs/14 §三). They update context and are never
 * answered; `channel.ts` subscribes to exactly these names.
 */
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

/** `null` / empty / unknown all collapse to `unmapped`. */
export function classifyMessageType(messageType: string | null | undefined): InboundClass {
  if (typeof messageType !== 'string' || messageType === '') return 'unmapped'
  const known = MESSAGE_TYPE_CLASSES[messageType]
  if (known !== undefined) return known
  if (isSystemEventType(messageType)) return 'system'
  return 'unmapped'
}

function asRecord(value: Json): Record<string, Json> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, Json>
    : null
}

/** Read the class the channel declared (`content.protocol.class`). */
export function declaredInboundClass(content: Json): InboundClass | null {
  const protocol = asRecord(asRecord(content)?.protocol ?? null)
  const declared = protocol?.class
  if (typeof declared !== 'string') return null
  return (INBOUND_CLASSES as readonly string[]).includes(declared)
    ? declared as InboundClass
    : null
}

/**
 * `content.messageType` / `content.event` fallback for rows without a declaration.
 *
 * No wire name at all is *not* "unreadable": legacy rows and internal control
 * payloads (`{control:'stop'}`) never carried one, and they stay conversational.
 * `unmapped` is reserved for a wire type the channel really declared but nobody
 * registered.
 */
function inferredInboundClass(content: Json): InboundClass {
  const record = asRecord(content)
  if (record === null) return 'text'
  const messageType = typeof record.messageType === 'string' ? record.messageType : null
  if (messageType !== null) return classifyMessageType(messageType)
  const event = record.event
  if (typeof event === 'string' && isSystemEventType(event)) return 'system'
  return 'text'
}

/** The one classifier both triage and the verifier use. */
export function classifyInbound(input: { kind?: InboxKind; content: Json }): InboundClass {
  if (input.kind === 'card_action') return 'action'
  if (input.kind === 'control') return 'control'
  return declaredInboundClass(input.content) ?? inferredInboundClass(input.content)
}

export function isConversationalInbound(inboundClass: InboundClass): boolean {
  return CONVERSATIONAL_INBOUND_CLASSES.includes(inboundClass)
}

function outboundTextOf(payload: Json): string | null {
  const record = asRecord(payload)
  if (record === null) return null
  for (const key of ['text', 'summary'] as const) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/**
 * Which class a neutral outbound payload is. `null` = not a protocol payload
 * (the transport must reject it instead of sending free-form JSON).
 */
export function classifyOutboundPayload(payload: Json): OutboundClass | null {
  const record = asRecord(payload)
  if (record === null) return null
  const kind = record.kind
  if (kind === 'rich') return 'rich'
  if (kind === 'reaction') return 'reaction'
  if (
    (kind === 'file' || kind === 'image' || kind === 'audio' || kind === 'video')
    && typeof record.filePath === 'string'
  ) {
    return 'attachment'
  }
  if (kind === 'card' || typeof record.card === 'object' && record.card !== null) return 'card'
  if (
    kind === 'approval_card'
    || kind === 'approval_result'
    || kind === 'approval_detail'
    || kind === 'approval_confirm'
  ) {
    return 'card'
  }
  if (outboundTextOf(payload) !== null) return 'text'
  return null
}

/**
 * Follow the degradation chain to a terminal class. Returns `null` when the
 * payload is not renderable at all (no text anywhere) — callers must fail the
 * outbox row loudly instead of dropping it.
 */
export function degradeOutboundPayload(
  payload: Json,
): { class: OutboundClass; payload: Json } | null {
  const initial = classifyOutboundPayload(payload)
  if (initial === null) return null
  let current: OutboundClass = initial
  let value: Json = payload
  let hops = 0
  while (current !== 'text') {
    const target: OutboundClass | null = OUTBOUND_DEGRADES_TO[current]
    if (target === null) return null
    const text = outboundTextOf(value)
    if (text === null) return null
    value = { text }
    current = target
    hops += 1
    if (hops > OUTBOUND_CLASSES.length) return null // cycle guard
  }
  return { class: current, payload: value }
}

/** Text of a payload in the shape the transports already understand. */
export function outboundText(payload: Json): string | null {
  return outboundTextOf(payload)
}
