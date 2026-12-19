/**
 * Outbound transport for the Feishu channel (docs/14 §五 · 15 §五).
 *
 * Implements ①'s `OutboxTransport` contract structurally (AR32/AR33): this
 * module never imports the gateway; `TransportShape` / `DeliveryShape` mirror
 * `plugins/gateway/src/port.ts` field-for-field, and `FeishuTransportError`
 * carries the documented `TransportError` shape (`name` / `code` /
 * `retryable`) which ① honours via its structural check.
 *
 * Addressing rule: `replyToMsgId` wins (reply API keeps threading), then an
 * explicit `chatId` / `openId` in the payload, then the host-injected
 * `resolveChatId(threadId)`. No address at all is a permanent `rejected`
 * failure — the row can never become deliverable by retrying.
 */

import { createReadStream, existsSync } from 'node:fs'
import { basename, extname } from 'node:path'

import { resolveLarkDomain } from './channel.js'
import {
  buildApprovalCard,
  buildApprovalConfirmCard,
  buildApprovalDetailCard,
  buildApprovalResultCard,
  buildPresentationCard,
  isApprovalCardPayload,
  isApprovalConfirmPayload,
  isApprovalDetailPayload,
  isApprovalResultPayload,
  isPresentationCardPayload,
} from './card.js'
import { FEISHU_TEXT_SEGMENT_LIMIT, segmentText } from './segment.js'
import {
  isMention,
  isReactionPayload,
  isRichPayload,
  renderMention,
  type ReactionPayload,
  type RichPayload,
} from './protocol.js'

// -- structural mirror of ① port.ts (keep in sync manually; AR32 forbids the import) ---

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export type TransportErrorCode =
  | 'unavailable'
  | 'rejected'
  | 'too-large'
  | 'timeout'
  | 'rate-limited'

const RETRYABLE: Record<TransportErrorCode, boolean> = {
  unavailable: true,
  rejected: false,
  'too-large': false,
  timeout: true,
  'rate-limited': true,
}

/** Same name/code/retryable shape as ① `TransportError` — matched structurally. */
export class FeishuTransportError extends Error {
  readonly retryable: boolean

  constructor(readonly code: TransportErrorCode, message: string) {
    super(message)
    this.name = 'TransportError'
    this.retryable = RETRYABLE[code]
  }
}

export interface DeliveryShape {
  readonly id: string
  readonly topic: string
  readonly payload: Json
  readonly attempts: number
  readonly taskId: string | null
  readonly threadId: string | null
  readonly replyToMsgId: string | null
}

export interface TransportShape {
  readonly transport: string
  send(delivery: DeliveryShape): Promise<{ externalMsgId?: string | null }>
}

// -- narrow lark client seam (satisfied by @larksuiteoapi/node-sdk `Client`) -------------

export interface FeishuMessageApi {
  create(input: {
    params: { receive_id_type: string }
    data: { receive_id: string; msg_type: string; content: string; uuid?: string }
  }): Promise<unknown>
  reply(input: {
    path: { message_id: string }
    data: { msg_type: string; content: string; uuid?: string }
  }): Promise<unknown>
  /** Update an interactive card in place (docs/14 §六). Optional: fall back to text. */
  patch?(input: {
    path: { message_id: string }
    data: { content: string }
  }): Promise<unknown>
}

/** `im.v1.image.create` — uploads a picture and returns its `image_key`. */
export interface FeishuImageApi {
  create(input: {
    data: { image_type: 'message'; image: unknown }
  }): Promise<unknown>
}

/** `im.v1.file.create` — uploads a file and returns its `file_key`. */
export interface FeishuFileApi {
  create(input: {
    data: { file_type: string; file_name: string; file: unknown }
  }): Promise<unknown>
}

/** `im.v1.messageResource.get` — downloads an inbound image/file. */
export interface FeishuMessageResourceApi {
  get(input: {
    path: { message_id: string; file_key: string }
    params: { type: 'image' | 'file' }
  }): Promise<{ writeFile(path: string): Promise<void> }>
}

/** `im.v1.messageReaction.create` — a light ack that adds no chat bubble. */
export interface FeishuReactionApi {
  create(input: {
    path: { message_id: string }
    data: { reaction_type: { emoji_type: string } }
  }): Promise<unknown>
}

export interface FeishuClientLike {
  readonly im: {
    readonly v1: {
      readonly message: FeishuMessageApi
      /** Slice AS: optional so older fakes/tests keep compiling. */
      readonly image?: FeishuImageApi
      readonly file?: FeishuFileApi
      readonly messageResource?: FeishuMessageResourceApi
      /** Outbound `reaction` class; absent → the text fallback is used. */
      readonly messageReaction?: FeishuReactionApi
    }
  }
}

// -- error classification -----------------------------------------------------------------

/** Feishu frequency-control codes → retryable rate-limit (docs/14 §七). */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([99991400, 99991401, 99991403, 99991404])
/** Permanent failures: retrying will never help, fail the row immediately. */
const REJECTED_CODES: ReadonlySet<number> = new Set([
  230001, // invalid request parameter
  230002, // invalid request
  99991663, // bot is not in the chat
  99991672, // missing im:resource permission scope
])

interface ClassifiedError {
  code: TransportErrorCode
  detail: string
}

function extractErrorInfo(error: unknown): {
  larkCode: number | null
  httpStatus: number | null
  message: string
  name: string
} {
  const record = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown
    msg?: unknown
    message?: unknown
    name?: unknown
    response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } }
  }
  const larkCode = typeof record.code === 'number' && record.code !== 0
    ? record.code
    : typeof record.response?.data?.code === 'number' && record.response.data.code !== 0
      ? record.response.data.code
      : null
  const httpStatus = typeof record.response?.status === 'number' ? record.response.status : null
  const message = typeof record.message === 'string'
    ? record.message
    : typeof record.msg === 'string'
      ? record.msg
      : typeof record.response?.data?.msg === 'string'
        ? record.response.data.msg
        : String(error)
  const name = typeof record.name === 'string' ? record.name : ''
  return { larkCode, httpStatus, message, name }
}

/** Map any SDK / network failure onto ①'s transport error semantics. */
export function classifyFeishuError(error: unknown): ClassifiedError {
  const { larkCode, httpStatus, message, name } = extractErrorInfo(error)

  if (larkCode !== null) {
    if (RATE_LIMIT_CODES.has(larkCode)) return { code: 'rate-limited', detail: message }
    if (REJECTED_CODES.has(larkCode)) return { code: 'rejected', detail: message }
    // Unknown API codes: retryable — the row fails loudly after the attempt
    // ceiling instead of being misfiled as permanent (13 §3.2).
    return { code: 'unavailable', detail: message }
  }
  if (httpStatus !== null) {
    if (httpStatus === 429) return { code: 'rate-limited', detail: message }
    if (httpStatus === 413) return { code: 'too-large', detail: message }
    if (httpStatus === 401 || httpStatus === 403) return { code: 'rejected', detail: message }
    if (httpStatus >= 500) return { code: 'unavailable', detail: message }
    return { code: 'rejected', detail: message }
  }
  if (name === 'TimeoutError' || name === 'AbortError' || /timed?\s*out/i.test(message)) {
    return { code: 'timeout', detail: message }
  }
  return { code: 'unavailable', detail: message }
}

/** The SDK resolves non-zero `{code, msg}` bodies too — treat both paths alike. */
function assertApiOk(response: unknown): void {
  const body = response as { code?: unknown; msg?: unknown } | null
  if (body !== null && typeof body === 'object' && typeof body.code === 'number' && body.code !== 0) {
    const classified = classifyFeishuError(body)
    throw new FeishuTransportError(classified.code, classified.detail)
  }
}

function unwrapMessageId(response: unknown): string {
  assertApiOk(response)
  const body = response as { data?: { message_id?: unknown } } | null
  const messageId = body?.data?.message_id
  if (typeof messageId !== 'string' || messageId === '') {
    throw new FeishuTransportError('unavailable', 'feishu send returned no message_id')
  }
  return messageId
}

// -- transport ----------------------------------------------------------------------------

export interface FeishuTransportLogger {
  warn(message: string, meta?: Record<string, unknown>): void
}

export interface FeishuTransportOptions {
  /** Narrow lark `Client` (`client.im.v1.message`); see `createLarkClient`. */
  readonly client: FeishuClientLike
  /**
   * Host-composed thread lookup (AR33: the host reads ①'s `threads` row and
   * hands us the chat id; this plugin never touches the store).
   */
  readonly resolveChatId?: (threadId: string) => string | null | Promise<string | null>
  /**
   * S-BT: 群聊回复的落点。宿主只在「线程 `chat_type` 非 `p2p`」时返回非 null：
   * `quoteMsgId` 是 owner 最近一条被接收消息（用它引用回复），`ownerOpenId`
   * 用来在正文前 @ owner。返回 null = 按普通消息发，不引用不 @。
   */
  readonly resolveGroupReply?: (
    threadId: string,
  ) => { quoteMsgId: string | null; ownerOpenId: string | null } | null | Promise<
    { quoteMsgId: string | null; ownerOpenId: string | null } | null
  >
  readonly logger?: FeishuTransportLogger
  readonly maxSegmentChars?: number
  /**
   * Feishu ignores `message.patch` issued while the card-action callback is
   * still being answered (the client re-renders the callback's card). Hosts
   * should defer approval patches slightly; tests keep the default of 0.
   */
  readonly patchDelayMs?: number
}

/** Render the outbound text for a ① payload; `null` means undeliverable. */
export function outboundText(payload: Json): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const record = payload as Record<string, Json>
  if (typeof record.text === 'string') return record.text
  if (typeof record.summary === 'string') return record.summary
  return null
}

/**
 * Slice AS (A4): a protocol-neutral attachment payload. `text` is the caption
 * sent first (and the fallback when the upload fails permanently).
 *
 * `audio` / `video` are uploaded as files: Feishu's native voice/video messages
 * need a cover asset (and a trusted duration), so the channel class stays
 * `attachment` and the wire degrades inside the class instead of guessing.
 */
export interface MediaPayload {
  readonly kind: 'file' | 'image' | 'audio' | 'video'
  /** Local path on the host; never rendered into chat. */
  readonly filePath: string
  readonly fileName?: string
  /** Caption / summary sent before the attachment. */
  readonly text?: string
}

export function isMediaPayload(payload: Json): payload is Json & MediaPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false
  const record = payload as Record<string, Json>
  return (
    record.kind === 'file'
    || record.kind === 'image'
    || record.kind === 'audio'
    || record.kind === 'video'
  )
    && typeof record.filePath === 'string'
    && record.filePath !== ''
}

/** Feishu `file_type` by extension; unknown types upload as `stream`. */
const FEISHU_FILE_TYPES: Record<string, string> = {
  '.pdf': 'pdf',
  '.doc': 'doc',
  '.docx': 'doc',
  '.xls': 'xls',
  '.xlsx': 'xls',
  '.ppt': 'ppt',
  '.pptx': 'ppt',
  '.mp4': 'mp4',
  '.opus': 'opus',
}

export function feishuFileType(fileName: string): string {
  return FEISHU_FILE_TYPES[extname(fileName).toLowerCase()] ?? 'stream'
}

export function createFeishuTransport(options: FeishuTransportOptions): TransportShape {
  const { client } = options
  const maxSegmentChars = options.maxSegmentChars ?? FEISHU_TEXT_SEGMENT_LIMIT

  const addressOf = async (delivery: DeliveryShape): Promise<
    | { kind: 'reply'; messageId: string }
    | { kind: 'create'; receiveIdType: 'chat_id' | 'open_id'; receiveId: string }
  > => {
    if (delivery.replyToMsgId !== null && delivery.replyToMsgId !== '') {
      return { kind: 'reply', messageId: delivery.replyToMsgId }
    }
    const payload = (typeof delivery.payload === 'object' && delivery.payload !== null
      ? delivery.payload
      : {}) as Record<string, Json>
    if (typeof payload.chatId === 'string' && payload.chatId !== '') {
      return { kind: 'create', receiveIdType: 'chat_id', receiveId: payload.chatId }
    }
    if (typeof payload.openId === 'string' && payload.openId !== '') {
      return { kind: 'create', receiveIdType: 'open_id', receiveId: payload.openId }
    }
    if (delivery.threadId !== null && options.resolveChatId !== undefined) {
      const chatId = await options.resolveChatId(delivery.threadId)
      if (chatId !== null && chatId !== '') {
        return { kind: 'create', receiveIdType: 'chat_id', receiveId: chatId }
      }
    }
    throw new FeishuTransportError(
      'rejected',
      `delivery ${delivery.id} has no address (no replyToMsgId / chatId / openId / thread)`,
    )
  }

  const sendMessage = async (
    address: Awaited<ReturnType<typeof addressOf>>,
    msgType: string,
    content: string,
    uuid: string,
  ): Promise<string> => {
    try {
      if (address.kind === 'reply') {
        const response = await client.im.v1.message.reply({
          path: { message_id: address.messageId },
          data: { msg_type: msgType, content, uuid },
        })
        return unwrapMessageId(response)
      }
      const response = await client.im.v1.message.create({
        params: { receive_id_type: address.receiveIdType },
        data: { receive_id: address.receiveId, msg_type: msgType, content, uuid },
      })
      return unwrapMessageId(response)
    } catch (error) {
      if (error instanceof FeishuTransportError) throw error
      const classified = classifyFeishuError(error)
      throw new FeishuTransportError(classified.code, classified.detail)
    }
  }

  const sendSegment = (
    address: Awaited<ReturnType<typeof addressOf>>,
    text: string,
    uuid: string,
  ): Promise<string> => sendMessage(address, 'text', JSON.stringify({ text }), uuid)

  /** Prefix `@` mentions; the at-tags must stay inside the first segment. */
  const textWithMentions = (text: string, payload: Json): string => {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return text
    const mentions = (payload as Record<string, Json>).mentions
    if (!Array.isArray(mentions)) return text
    const rendered: string[] = []
    for (const item of mentions) {
      if (!isMention(item)) continue
      rendered.push(renderMention(item))
    }
    return rendered.length === 0 ? text : `${rendered.join(' ')} ${text}`
  }

  /**
   * S-BT: 群内回复在正文前 @ owner。payload 自带 `mentions` 时不重复加；
   * 非对象 payload 原样返回（`textWithMentions` 会忽略）。
   */
  const withOwnerMention = (payload: Json, openId: string): Json => {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload
    const record = payload as Record<string, Json>
    const existing = record.mentions
    if (Array.isArray(existing) && existing.length > 0) return payload
    return { ...record, mentions: [{ openId }] }
  }

  /** Feishu `post` body: one row per line, mentions and a space on row one. */
  const buildPostContent = (payload: RichPayload): string => {
    const rows: Json[] = []
    const lines = payload.text.split('\n')
    lines.forEach((line, index) => {
      const parts: Json[] = []
      if (index === 0) {
        for (const mention of payload.mentions ?? []) {
          if (!isMention(mention)) continue
          parts.push({ tag: 'at', user_id: mention.openId, user_name: mention.name ?? '' })
        }
        if (parts.length > 0 && line !== '') parts.push({ tag: 'text', text: ' ' })
      }
      if (line !== '') parts.push({ tag: 'text', text: line })
      rows.push(parts)
    })
    return JSON.stringify({ zh_cn: { title: payload.title ?? '', content: rows } })
  }

  /** Markdown as a card (`lark_md`), the only Feishu surface that parses it. */
  const buildMarkdownCard = (markdown: string): Json => ({
    config: { wide_screen_mode: true },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: markdown } }],
  })

  /**
   * Patch a card we rendered (docs/14 §六/§七). Returns the card id on success,
   * `null` when patching is impossible or failed — the caller then falls back to
   * a plain text message instead of losing the state change.
   */
  const patchCard = async (
    delivery: DeliveryShape,
    messageId: string | null | undefined,
    card: Json,
  ): Promise<string | null> => {
    const id = typeof messageId === 'string' ? messageId : ''
    const patch = client.im.v1.message.patch
    if (id === '' || typeof patch !== 'function') return null
    try {
      const delay = options.patchDelayMs ?? 0
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      const response = await patch.call(client.im.v1.message, {
        path: { message_id: id },
        data: { content: JSON.stringify(card) },
      })
      assertApiOk(response)
      return id
    } catch (error) {
      options.logger?.warn('feishu card patch failed; falling back to text', {
        delivery: delivery.id,
        messageId: id,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  /**
   * Upload one attachment and return the message content (`{image_key}` /
   * `{file_key}`). Uploading does not post a chat message, so the caption is
   * still sent afterwards and appears above the attachment.
   */
  const uploadAttachment = async (payload: MediaPayload): Promise<{ msgType: string; content: string }> => {
    if (!existsSync(payload.filePath)) {
      throw new FeishuTransportError('rejected', `attachment not found: ${payload.filePath}`)
    }
    const fileName = payload.fileName !== undefined && payload.fileName !== ''
      ? payload.fileName
      : basename(payload.filePath)
    try {
      if (payload.kind === 'image') {
        const image = client.im.v1.image
        if (image === undefined) {
          throw new FeishuTransportError('rejected', 'feishu image upload is unavailable in this client')
        }
        const response = await image.create({
          data: { image_type: 'message', image: createReadStream(payload.filePath) },
        })
        assertApiOk(response)
        const body = response as { image_key?: unknown; data?: { image_key?: unknown } } | null
        const key = body?.image_key ?? body?.data?.image_key
        if (typeof key !== 'string' || key === '') {
          throw new FeishuTransportError('unavailable', 'feishu image upload returned no image_key')
        }
        return { msgType: 'image', content: JSON.stringify({ image_key: key }) }
      }
      const file = client.im.v1.file
      if (file === undefined) {
        throw new FeishuTransportError('rejected', 'feishu file upload is unavailable in this client')
      }
      const response = await file.create({
        data: {
          file_type: feishuFileType(fileName),
          file_name: fileName,
          file: createReadStream(payload.filePath),
        },
      })
      assertApiOk(response)
      const body = response as { file_key?: unknown; data?: { file_key?: unknown } } | null
      const key = body?.file_key ?? body?.data?.file_key
      if (typeof key !== 'string' || key === '') {
        throw new FeishuTransportError('unavailable', 'feishu file upload returned no file_key')
      }
      return { msgType: 'file', content: JSON.stringify({ file_key: key }) }
    } catch (error) {
      if (error instanceof FeishuTransportError) throw error
      const classified = classifyFeishuError(error)
      throw new FeishuTransportError(classified.code, classified.detail)
    }
  }

  return {
    transport: 'feishu',
    async send(delivery) {
      const payload = delivery.payload

      // Slice AS (A4): a file/image attachment. Upload first (invisible in the
      // chat), then the caption, then the media message; a permanent upload
      // failure still delivers the caption as text (a lost receipt is worse
      // than a missing attachment).
      if (isMediaPayload(payload)) {
        const address = await addressOf(delivery)
        const caption = typeof payload.text === 'string' ? payload.text.trim() : ''
        let uploaded: { msgType: string; content: string }
        try {
          uploaded = await uploadAttachment(payload)
        } catch (error) {
          const permanent = error instanceof FeishuTransportError
            && (error.code === 'too-large' || error.code === 'rejected')
          if (!permanent || caption === '') throw error
          options.logger?.warn('feishu attachment upload failed; falling back to text', {
            delivery: delivery.id,
            kind: payload.kind,
            error: error instanceof Error ? error.message : String(error),
          })
          const segments = segmentText(`（附件发送失败，内容如下）\n${caption}`, maxSegmentChars)
          let firstMessageId: string | null = null
          for (let index = 0; index < segments.length; index += 1) {
            const uuid = index === 0 ? delivery.id : `${delivery.id}:${index}`
            const messageId = await sendSegment(address, segments[index]!, uuid)
            firstMessageId ??= messageId
          }
          return { externalMsgId: firstMessageId }
        }
        if (caption !== '') {
          const segments = segmentText(caption, maxSegmentChars)
          for (let index = 0; index < segments.length; index += 1) {
            // Distinct uuids keep the caption apart from the attachment message.
            await sendSegment(address, segments[index]!, `${delivery.id}:caption:${index}`)
          }
        }
        const messageId = await sendMessage(address, uploaded.msgType, uploaded.content, delivery.id)
        return { externalMsgId: messageId }
      }

      // Protocol class `rich` (docs/14 §五): post for line-oriented text, a
      // lark_md card for markdown. `payload.text` is mandatory, so a permanent
      // render failure falls through to the text branch instead of losing it.
      if (isRichPayload(payload)) {
        const address = await addressOf(delivery)
        try {
          const wire = payload.format === 'post'
            ? { msgType: 'post', content: buildPostContent(payload) }
            : {
              msgType: 'interactive',
              content: JSON.stringify(buildMarkdownCard(payload.markdown ?? payload.text)),
            }
          const messageId = await sendMessage(address, wire.msgType, wire.content, delivery.id)
          return { externalMsgId: messageId }
        } catch (error) {
          const permanent = error instanceof FeishuTransportError
            && (error.code === 'too-large' || error.code === 'rejected')
          if (!permanent) throw error
          options.logger?.warn('feishu rich message failed; falling back to text', {
            delivery: delivery.id,
            format: payload.format,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // Protocol class `reaction`: a light ack without a chat bubble. No target,
      // no API, or a permanent failure degrades to the text fallback below.
      if (isReactionPayload(payload)) {
        const target = payload.targetMsgId ?? delivery.replyToMsgId ?? ''
        const api = client.im.v1.messageReaction
        if (target !== '' && api !== undefined) {
          try {
            const response = await api.create({
              path: { message_id: target },
              data: { reaction_type: { emoji_type: payload.emojiType } },
            })
            assertApiOk(response)
            return { externalMsgId: null }
          } catch (error) {
            if (error instanceof FeishuTransportError) throw error
            const classified = classifyFeishuError(error)
            if (classified.code !== 'rejected' && classified.code !== 'too-large') {
              throw new FeishuTransportError(classified.code, classified.detail)
            }
            options.logger?.warn('feishu reaction failed; falling back to text', {
              delivery: delivery.id,
              error: classified.detail,
            })
          }
        }
      }

      // Approval card: the adapter renders the channel-native card; ① only
      // supplied the neutral payload (docs/14 §五).
      if (isApprovalCardPayload(payload)) {
        const address = await addressOf(delivery)
        const messageId = await sendMessage(
          address,
          'interactive',
          JSON.stringify(buildApprovalCard(payload)),
          delivery.id,
        )
        return { externalMsgId: messageId }
      }

      // Decision result: patch the card in place, else send the text fallback.
      if (isApprovalResultPayload(payload)) {
        const patched = await patchCard(
          delivery,
          payload.externalMsgId,
          buildApprovalResultCard({
            approvalId: payload.approvalId,
            decision: payload.decision,
          }),
        )
        if (patched !== null) return { externalMsgId: patched }
        const fallback = typeof payload.text === 'string' && payload.text !== '' ? payload.text : null
        if (fallback === null) {
          throw new FeishuTransportError(
            'rejected',
            `delivery ${delivery.id} (topic ${delivery.topic}) cannot be patched and has no text`,
          )
        }
        const address = await addressOf(delivery)
        const messageId = await sendMessage(address, 'text', JSON.stringify({ text: fallback }), delivery.id)
        return { externalMsgId: messageId }
      }

      // R3 second step (Slice L): replace the original card with the explicit
      // confirmation card; a failed patch falls back to a text reminder.
      if (isApprovalConfirmPayload(payload)) {
        const patched = await patchCard(delivery, payload.externalMsgId, buildApprovalConfirmCard(payload))
        if (patched !== null) return { externalMsgId: patched }
        const fallback = typeof payload.text === 'string' && payload.text !== '' ? payload.text : null
        if (fallback === null) {
          throw new FeishuTransportError(
            'rejected',
            `delivery ${delivery.id} (topic ${delivery.topic}) cannot be patched and has no text`,
          )
        }
        const address = await addressOf(delivery)
        const messageId = await sendMessage(address, 'text', JSON.stringify({ text: fallback }), delivery.id)
        return { externalMsgId: messageId }
      }

      // Read-only "details" (Slice L): always a new card, never a patch — the
      // pending approval card must stay where it is.
      if (isApprovalDetailPayload(payload)) {
        const address = await addressOf(delivery)
        const messageId = await sendMessage(
          address,
          'interactive',
          JSON.stringify(buildApprovalDetailCard(payload)),
          delivery.id,
        )
        return { externalMsgId: messageId }
      }

      // Slice BT: a presentation card (`payload.card`) is rendered here; a
      // permanent failure or an unsupported type falls through to the text
      // fallback below, so an upgraded message is never lost.
      if (isPresentationCardPayload(payload)) {
        const card = buildPresentationCard(payload.card.type, payload.card.data)
        if (card !== null) {
          const address = await addressOf(delivery)
          try {
            const messageId = await sendMessage(
              address,
              'interactive',
              JSON.stringify(card),
              delivery.id,
            )
            return { externalMsgId: messageId }
          } catch (error) {
            const permanent = error instanceof FeishuTransportError
              && (error.code === 'too-large' || error.code === 'rejected')
            const fallback = outboundText(payload)
            if (!permanent || fallback === null || fallback === '') throw error
            options.logger?.warn('feishu presentation card failed; falling back to text', {
              delivery: delivery.id,
              type: payload.card.type,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }

      const text = outboundText(payload)
      if (text === null || text === '') {
        throw new FeishuTransportError(
          'rejected',
          `delivery ${delivery.id} (topic ${delivery.topic}) has no text payload`,
        )
      }
      // `@` mentions live in the text payload (`mentions: [{openId, name}]`),
      // so a rich/card reply still degrades to something addressable.
      // S-BT: 群聊里先问宿主「这条线程怎么回」——引用 owner 最近一条消息并 @ 他们。
      const group = delivery.threadId === null || options.resolveGroupReply === undefined
        ? null
        : await options.resolveGroupReply(delivery.threadId)
      const rendered = textWithMentions(
        text,
        group === null || group.ownerOpenId === null
          ? payload
          : withOwnerMention(payload, group.ownerOpenId),
      )
      const noReply = delivery.replyToMsgId === null || delivery.replyToMsgId === ''
      const address = group !== null && group.quoteMsgId !== null && noReply
        ? { kind: 'reply' as const, messageId: group.quoteMsgId }
        : await addressOf(delivery)
      const segments = segmentText(rendered, maxSegmentChars)
      let firstMessageId: string | null = null
      for (let index = 0; index < segments.length; index += 1) {
        // ① hands us `outbox.id` as the idempotency key (13 §3.2); segment
        // suffixes keep multi-part sends distinct for Feishu's uuid dedup.
        const uuid = index === 0 ? delivery.id : `${delivery.id}:${index}`
        const messageId = await sendSegment(address, segments[index]!, uuid)
        firstMessageId ??= messageId
      }
      if (segments.length > 1) {
        options.logger?.warn('feishu message split into segments', {
          delivery: delivery.id,
          segments: segments.length,
        })
      }
      return { externalMsgId: firstMessageId }
    },
  }
}

/** Real SDK client construction; isolated so tests never import the SDK. */
export async function createLarkClient(credentials: {
  appId: string
  appSecret: string
  /** Enum name ('feishu' / 'lark') or a full base URL. */
  domain?: string | null
}): Promise<FeishuClientLike> {
  const lark = await import('@larksuiteoapi/node-sdk')
  return new lark.Client({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: resolveLarkDomain(credentials.domain, lark.Domain as unknown as Record<string, string>),
  }) as unknown as FeishuClientLike
}
