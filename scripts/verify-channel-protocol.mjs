#!/usr/bin/env node
/**
 * Channel-layer protocol contract (docs/14 §三/§五): the CI anchor.
 *
 * Every inbound event must land in exactly one `InboundClass`, every outbound
 * payload in exactly one `OutboundClass`, and every outbound class must have a
 * text degradation. This suite pins:
 *
 *   1. vocabulary closure (7 inbound / 5 outbound, one-hop degradation);
 *   2. the Feishu adapter mirror equals ①'s tables (no silent drift);
 *   3. one golden normalization per inbound class, including `unmapped` and the
 *      subscribed `system` events;
 *   4. triage/ingest behaviour per class (system never replies, unmapped never
 *      reaches the model and gets one receipt);
 *   5. one golden wire shape per outbound class plus each degradation path.
 *
 * Run: node scripts/verify-channel-protocol.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  INBOUND_CLASSES,
  OUTBOUND_CLASSES,
  OUTBOUND_DEGRADES_TO,
  SYSTEM_EVENT_TYPES as GATEWAY_SYSTEM_EVENTS,
  classifyInbound,
  classifyMessageType,
  classifyOutboundPayload,
  createGatewayStore,
  defaultTriage,
  degradeOutboundPayload,
  ingestInbound,
} from '../plugins/gateway/lib/index.js'
import {
  INBOUND_MESSAGE_CLASSES,
  OUTBOUND_WIRE,
  SYSTEM_EVENT_TYPES,
  classifyInboundMessage,
  normalizeFeishuMessageEvent,
  normalizeFeishuSystemEvent,
  createFeishuChannel,
  createFeishuTransport,
  isReactionPayload,
  isRichPayload,
} from '../plugins/feishu/lib/index.js'

let pass = 0
let fail = 0
async function check(label, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${label}`)
    } else {
      fail += 1
      console.log(`FAIL  ${label}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${label} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

// -- fixtures ---------------------------------------------------------------------------

let eventSeq = 0
const messageEvent = (messageType, content, overrides = {}) => {
  eventSeq += 1
  return {
    schema: '2.0',
    header: {
      event_id: `evt_proto_${eventSeq}`,
      event_type: 'im.message.receive_v1',
      app_id: 'cli_proto',
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_proto' } },
      message: {
        message_id: `om_proto_${eventSeq}`,
        chat_id: 'oc_proto',
        chat_type: 'p2p',
        message_type: messageType,
        content: typeof content === 'string' ? content : JSON.stringify(content),
        ...overrides,
      },
    },
  }
}

const systemEvent = (eventType, body) => {
  eventSeq += 1
  return {
    schema: '2.0',
    header: { event_id: `evt_sys_${eventSeq}`, event_type: eventType, app_id: 'cli_proto' },
    event: body,
  }
}

const normalize = (event) => normalizeFeishuMessageEvent(event, { defaultChannelId: 'cli_proto' })

/** Every inbound fixture: [label, event, expected class]. */
const matrix = () => [
  ['text', messageEvent('text', { text: '你好' }), 'text'],
  ['post', messageEvent('post', {
    title: '周报',
    content: [[{ tag: 'text', text: '完成了 ' }, { tag: 'a', text: '报告', href: 'https://x/y' }]],
  }), 'text'],
  ['image', messageEvent('image', { image_key: 'img_1' }), 'attachment'],
  ['file', messageEvent('file', { file_key: 'file_1', file_name: 'a.pdf' }), 'attachment'],
  ['audio', messageEvent('audio', { file_key: 'aud_1', duration: 3200 }), 'attachment'],
  ['media', messageEvent('media', { file_key: 'vid_1', duration: 5000 }), 'attachment'],
  ['sticker', messageEvent('sticker', { file_key: 'stk_1' }), 'structured'],
  ['location', messageEvent('location', {
    name: '公司', address: '中关村', latitude: 39.98, longitude: 116.31,
  }), 'structured'],
  ['share_chat', messageEvent('share_chat', { chat_id: 'oc_shared' }), 'structured'],
  ['share_user', messageEvent('share_user', { user_id: 'ou_shared' }), 'structured'],
  ['merge_forward', messageEvent('merge_forward', { message_list: [{}, {}] }), 'structured'],
  ['calendar', messageEvent('calendar', { summary: '评审', start_time: '10:00', end_time: '11:00' }), 'structured'],
  ['vote', messageEvent('vote', { topic: '午饭', options: ['面', '饭'] }), 'structured'],
  ['todo', messageEvent('todo', { summary: '交周报' }), 'structured'],
  ['unknown', messageEvent('interactive', { card: {} }), 'unmapped'],
]

// -- 1. vocabulary closure ---------------------------------------------------------------

await check('protocol: inbound vocabulary is exactly the 7 registered classes', () => {
  assert.deepEqual([...INBOUND_CLASSES], [
    'text', 'attachment', 'structured', 'action', 'system', 'control', 'unmapped',
  ])
  return true
})

await check('protocol: outbound classes all degrade to text within one hop', () => {
  assert.deepEqual([...OUTBOUND_CLASSES], ['text', 'rich', 'card', 'attachment', 'reaction'])
  for (const outboundClass of OUTBOUND_CLASSES) {
    assert.ok(outboundClass in OUTBOUND_DEGRADES_TO, `${outboundClass} has no degradation entry`)
    const target = OUTBOUND_DEGRADES_TO[outboundClass]
    if (target === null) {
      assert.equal(outboundClass, 'text', 'only text may be terminal')
      continue
    }
    assert.ok(OUTBOUND_CLASSES.includes(target), `${outboundClass} degrades to unknown ${target}`)
    assert.equal(OUTBOUND_DEGRADES_TO[target], null, `${outboundClass} → ${target} is not terminal`)
  }
  return true
})

await check('protocol: feishu mirror equals ① tables (no silent drift)', () => {
  for (const [messageType, inboundClass] of Object.entries(INBOUND_MESSAGE_CLASSES)) {
    assert.equal(classifyMessageType(messageType), inboundClass, `gateway disagrees on ${messageType}`)
    assert.equal(classifyInboundMessage(messageType), inboundClass, `feishu disagrees on ${messageType}`)
  }
  assert.deepEqual([...SYSTEM_EVENT_TYPES], [...GATEWAY_SYSTEM_EVENTS])
  assert.equal(classifyMessageType('never_seen'), 'unmapped')
  assert.equal(classifyInboundMessage('never_seen'), 'unmapped')
  assert.equal(classifyInboundMessage(undefined), 'unmapped')
  return true
})

await check('protocol: every outbound class has a documented wire form', () => {
  for (const outboundClass of OUTBOUND_CLASSES) {
    assert.equal(typeof OUTBOUND_WIRE[outboundClass], 'string', `${outboundClass} has no wire`)
    assert.ok(OUTBOUND_WIRE[outboundClass].length > 0)
  }
  return true
})

// -- 2. inbound normalization golden ------------------------------------------------------

await check('inbound: every fixture lands in its registered class and keeps raw/protocol', () => {
  for (const [label, event, expected] of matrix()) {
    const normalized = normalize(event)
    assert.ok(normalized !== null, `${label} did not normalize`)
    assert.equal(normalized.messageClass, expected, `${label} class`)
    assert.ok(INBOUND_CLASSES.includes(normalized.messageClass), `${label} class not registered`)
    assert.equal(normalized.content.protocol.class, expected, `${label} persisted class`)
    assert.equal(normalized.content.protocol.wire, normalized.messageType, `${label} persisted wire`)
    assert.equal(classifyInbound({ kind: 'message', content: normalized.content }), expected,
      `${label}: ① disagrees with the channel declaration`)
  }
  return true
})

await check('inbound: structured messages carry a readable summary and keep raw JSON', () => {
  for (const [label, event] of matrix().filter(([, , expected]) => expected === 'structured')) {
    const normalized = normalize(event)
    assert.equal(typeof normalized.content.text, 'string', `${label} has no summary text`)
    assert.ok(normalized.content.text.trim().length > 0, `${label} summary is empty`)
    assert.notEqual(normalized.content.raw, undefined, `${label} dropped raw`)
  }
  const location = normalize(messageEvent('location', {
    name: '公司', address: '中关村', latitude: 39.98, longitude: 116.31,
  }))
  assert.match(location.content.text, /公司/)
  assert.match(location.content.text, /39\.98/)
  const vote = normalize(messageEvent('vote', { topic: '午饭', options: ['面', '饭'] }))
  assert.match(vote.content.text, /午饭/)
  assert.match(vote.content.text, /面 \/ 饭/)
  return true
})

await check('inbound: post keeps at / emotion / link inline instead of dropping them', () => {
  const normalized = normalize(messageEvent('post', {
    title: '安排',
    content: [[
      { tag: 'at', user_id: 'ou_a', user_name: '张三' },
      { tag: 'text', text: ' 看一下 ' },
      { tag: 'a', text: '文档', href: 'https://x/doc' },
      { tag: 'emotion', emoji_type: 'SMILE' },
    ]],
  }))
  assert.equal(normalized.messageClass, 'text')
  assert.match(normalized.content.text, /@张三/)
  assert.match(normalized.content.text, /文档 \(https:\/\/x\/doc\)/)
  assert.match(normalized.content.text, /\[SMILE\]/)
  return true
})

await check('inbound: an unknown wire type is unmapped, never silently chat', () => {
  const normalized = normalize(messageEvent('interactive', { card: {} }))
  assert.equal(normalized.messageClass, 'unmapped')
  assert.equal(normalized.content.text, undefined)
  assert.notEqual(normalized.content.raw, undefined)
  const triage = defaultTriage({ channelId: 'cli_proto', msgId: normalized.msgId, kind: 'message', content: normalized.content })
  assert.equal(triage, 'unsupported')
  return true
})

// -- 3. system events ---------------------------------------------------------------------

await check('system: recall / reaction / membership normalize as the system class', () => {
  const events = [
    systemEvent('im.message.recalled_v1', {
      message_id: 'om_r1', chat_id: 'oc_proto', operator_id: { open_id: 'ou_proto' },
    }),
    systemEvent('im.message.reaction.created_v1', {
      message_id: 'om_r2', reaction_type: { emoji_type: 'DONE' }, user_id: { open_id: 'ou_proto' },
    }),
    systemEvent('im.message.reaction.deleted_v1', {
      message_id: 'om_r3', reaction_type: { emoji_type: 'DONE' }, user_id: { open_id: 'ou_proto' },
    }),
    systemEvent('im.chat.member.bot.added_v1', {
      chat_id: 'oc_proto', operator_id: { open_id: 'ou_proto' },
    }),
    systemEvent('im.chat.member.bot.deleted_v1', {
      chat_id: 'oc_proto', operator_id: { open_id: 'ou_proto' },
    }),
  ]
  for (const event of events) {
    const eventType = event.header.event_type
    const normalized = normalizeFeishuSystemEvent(event, eventType, { defaultChannelId: 'cli_proto' })
    assert.ok(normalized !== null, `${eventType} dropped`)
    assert.equal(normalized.messageClass, 'system')
    assert.equal(normalized.content.protocol.class, 'system')
    assert.equal(normalized.messageType, eventType)
    assert.match(normalized.content.summary, /^\[/)
    // A system event must never look like a user turn to history/digest.
    assert.equal(normalized.content.text, undefined)
    assert.equal(classifyInbound({ kind: 'message', content: normalized.content }), 'system')
    assert.equal(defaultTriage({
      channelId: 'cli_proto', msgId: normalized.msgId, kind: 'message', content: normalized.content,
    }), 'event')
  }
  return true
})

await check('system: an event without an operator is dropped, never attributed to the owner', () => {
  const event = systemEvent('im.message.recalled_v1', { message_id: 'om_x', chat_id: 'oc_proto' })
  return normalizeFeishuSystemEvent(event, 'im.message.recalled_v1', { defaultChannelId: 'cli_proto' }) === null
})

await check('system: channel subscribes receive_v1 + every system event', async () => {
  const lark = fakeLarkModule()
  const received = []
  const channel = createFeishuChannel({
    appId: 'cli_proto',
    appSecret: 's',
    onMessage: (message) => received.push(message),
    onCardAction: () => {},
    lark,
  })
  await channel.start()
  const handlers = lark.state.handlers
  assert.ok(handlers['im.message.receive_v1'] !== undefined)
  for (const eventType of SYSTEM_EVENT_TYPES) {
    assert.equal(typeof handlers[eventType], 'function', `${eventType} not subscribed`)
  }
  await handlers['im.message.recalled_v1'](systemEvent('im.message.recalled_v1', {
    message_id: 'om_r9', chat_id: 'oc_proto', operator_id: { open_id: 'ou_proto' },
  }))
  await channel.stop()
  return received.length === 1 && received[0].messageClass === 'system'
})

// -- 4. triage / ingest behaviour ---------------------------------------------------------

const dbDir = mkdtempSync(join(tmpdir(), 'channel-protocol-'))
const store = createGatewayStore(join(dbDir, 'gateway.sqlite'))
const owner = store.createActor({ kind: 'owner', displayName: 'Owner' })
store.bindChannel({ actorId: owner.id, channelId: 'cli_proto', externalUserId: 'ou_proto' })

await check('triage: each class has one deterministic route, none needs the model', () => {
  assert.equal(defaultTriage({ channelId: 'c', msgId: 'm', kind: 'card_action', content: {} }), 'approval_answer')
  assert.equal(defaultTriage({ channelId: 'c', msgId: 'm', kind: 'control', content: {} }), 'control')
  assert.equal(defaultTriage({
    channelId: 'c', msgId: 'm', kind: 'message', content: { protocol: { class: 'system' } },
  }), 'event')
  assert.equal(defaultTriage({
    channelId: 'c', msgId: 'm', kind: 'message', content: { protocol: { class: 'unmapped' } },
  }), 'unsupported')
  assert.equal(defaultTriage({ channelId: 'c', msgId: 'm', kind: 'message', content: { text: 'hi' } }), 'chat')
  assert.equal(defaultTriage({
    channelId: 'c', msgId: 'm', kind: 'message', content: { text: 'hi', protocol: { class: 'attachment' } },
  }), 'chat')
  return true
})

await check('ingest: unmapped inbound is answered once, audited, and never triaged', async () => {
  let classified = 0
  const normalized = normalize(messageEvent('interactive', { card: {} }))
  const result = await ingestInbound({
    store,
    classify: () => {
      classified += 1
      return 'chat'
    },
  }, {
    channelId: 'cli_proto',
    msgId: normalized.msgId,
    externalUserId: 'ou_proto',
    kind: 'message',
    content: normalized.content,
    chatId: normalized.chatId,
  })
  assert.equal(classified, 0, 'the model must not see an unreadable type')
  assert.equal(result.target.kind, 'unsupported')
  assert.equal(result.target.messageType, 'interactive')
  assert.equal(result.bypassReason, 'unsupported-type')
  assert.equal(result.inbox.status, 'done')
  assert.equal(result.inbox.content.protocol.class, 'unmapped')
  assert.match(result.disposition.reason, /unsupported inbound type/)
  return true
})

await check('ingest: a system event updates the thread but never replies', async () => {
  const normalized = normalizeFeishuSystemEvent(systemEvent('im.message.recalled_v1', {
    message_id: 'om_sys_1', chat_id: 'oc_proto', operator_id: { open_id: 'ou_proto' },
  }), 'im.message.recalled_v1', { defaultChannelId: 'cli_proto' })
  const result = await ingestInbound({ store }, {
    channelId: 'cli_proto',
    msgId: normalized.msgId,
    externalUserId: 'ou_proto',
    kind: 'message',
    content: normalized.content,
    chatId: normalized.chatId,
  })
  assert.equal(result.bypassReason, 'system-event')
  assert.equal(result.target.kind, 'none')
  assert.equal(result.inbox.status, 'done')
  assert.equal(result.disposition.action, 'ignore')
  assert.ok(result.thread !== null, 'the event must still land in its thread')
  assert.match(result.disposition.reason, /never replies/)
  return true
})

await check('ingest: an attachment/text row stays conversational (control group)', async () => {
  const normalized = normalize(messageEvent('image', { image_key: 'img_golden' }))
  const result = await ingestInbound({ store }, {
    channelId: 'cli_proto',
    msgId: normalized.msgId,
    externalUserId: 'ou_proto',
    kind: 'message',
    content: normalized.content,
    chatId: normalized.chatId,
  })
  assert.equal(result.target.kind, 'orchestrator')
  assert.equal(result.inbox.kind, 'message')
  return true
})

// -- 5. outbound wire + degradation -------------------------------------------------------

function fakeClient(behavior = {}) {
  const calls = []
  const queue = [...(behavior.failures ?? [])]
  const nextFailure = () => (queue.length === 0 ? null : queue.shift())
  const messageReaction = behavior.reaction === undefined ? undefined : {
    create: async (input) => {
      calls.push({ method: 'reaction', input })
      const failure = nextFailure()
      if (failure !== null) throw failure
      return { code: 0, msg: 'success', data: {} }
    },
  }
  return {
    calls,
    im: {
      v1: {
        message: {
          create: async (input) => {
            calls.push({ method: 'create', input })
            const failure = nextFailure()
            if (failure !== null) throw failure
            return { code: 0, msg: 'success', data: { message_id: `om_sent_${calls.length}` } }
          },
          reply: async (input) => {
            calls.push({ method: 'reply', input })
            const failure = nextFailure()
            if (failure !== null) throw failure
            return { code: 0, msg: 'success', data: { message_id: `om_reply_${calls.length}` } }
          },
        },
        ...messageReaction === undefined ? {} : { messageReaction },
      },
    },
  }
}

const delivery = (payload, extra = {}) => ({
  id: 'outbox_p1',
  topic: 'say',
  payload,
  attempts: 1,
  taskId: null,
  threadId: null,
  replyToMsgId: 'om_anchor',
  ...extra,
})

await check('outbound: text + @mention prefixes the at-tag and keeps the outbox uuid', async () => {
  const client = fakeClient()
  const transport = createFeishuTransport({ client })
  await transport.send(delivery({
    text: '看下这个',
    mentions: [{ openId: 'ou_a', name: '张三' }],
  }))
  const call = client.calls[0]
  const content = JSON.parse(call.input.data.content)
  assert.equal(call.method, 'reply')
  assert.equal(call.input.data.uuid, 'outbox_p1')
  assert.equal(content.text, '<at user_id="ou_a">张三</at> 看下这个')
  return true
})

await check('outbound: rich post renders zh_cn rows with at-tags', async () => {
  const client = fakeClient()
  const transport = createFeishuTransport({ client })
  assert.ok(isRichPayload({ kind: 'rich', format: 'post', text: '第一行\n第二行' }))
  await transport.send(delivery({
    kind: 'rich',
    format: 'post',
    title: '周报',
    text: '第一行\n第二行',
    mentions: [{ openId: 'ou_a', name: '张三' }],
  }))
  const call = client.calls[0]
  const body = JSON.parse(call.input.data.content)
  assert.equal(call.input.data.msg_type, 'post')
  assert.equal(body.zh_cn.title, '周报')
  assert.deepEqual(body.zh_cn.content[0], [
    { tag: 'at', user_id: 'ou_a', user_name: '张三' },
    { tag: 'text', text: ' ' },
    { tag: 'text', text: '第一行' },
  ])
  assert.deepEqual(body.zh_cn.content[1], [{ tag: 'text', text: '第二行' }])
  return true
})

await check('outbound: rich markdown renders a lark_md card', async () => {
  const client = fakeClient()
  const transport = createFeishuTransport({ client })
  await transport.send(delivery({
    kind: 'rich',
    format: 'markdown',
    text: '**结论**',
    markdown: '**结论**\n- 通过',
  }))
  const call = client.calls[0]
  const card = JSON.parse(call.input.data.content)
  assert.equal(call.input.data.msg_type, 'interactive')
  assert.equal(card.elements[0].text.tag, 'lark_md')
  assert.match(card.elements[0].text.content, /- 通过/)
  return true
})

await check('outbound: a permanent rich failure degrades to the text fallback', async () => {
  const client = fakeClient({
    failures: [{ code: 230001, msg: 'rejected rich payload' }],
  })
  const transport = createFeishuTransport({ client })
  const ack = await transport.send(delivery({
    kind: 'rich',
    format: 'post',
    text: '降级后的文本',
  }))
  assert.equal(client.calls.length, 2, 'one rich attempt + one text fallback')
  assert.equal(client.calls[1].input.data.msg_type, 'text')
  assert.equal(JSON.parse(client.calls[1].input.data.content).text, '降级后的文本')
  assert.equal(ack.externalMsgId, 'om_reply_2')
  return true
})

await check('outbound: reaction adds an emoji and no chat bubble', async () => {
  const client = fakeClient({ reaction: {} })
  const transport = createFeishuTransport({ client })
  assert.ok(isReactionPayload({ kind: 'reaction', emojiType: 'DONE', text: '已收到' }))
  const ack = await transport.send(delivery({
    kind: 'reaction',
    emojiType: 'DONE',
    targetMsgId: 'om_target',
    text: '已收到',
  }))
  const call = client.calls[0]
  assert.equal(call.method, 'reaction')
  assert.equal(call.input.path.message_id, 'om_target')
  assert.equal(call.input.data.reaction_type.emoji_type, 'DONE')
  assert.equal(client.calls.length, 1, 'a reaction must not also post text')
  assert.equal(ack.externalMsgId, null)
  return true
})

await check('outbound: reaction without the API degrades to text', async () => {
  const client = fakeClient()
  const transport = createFeishuTransport({ client })
  await transport.send(delivery({ kind: 'reaction', emojiType: 'DONE', text: '已收到' }))
  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0].input.data.msg_type, 'text')
  return true
})

await check('outbound: audio/video attachments upload as files, never dropped', async () => {
  const client = fakeClient()
  const transport = createFeishuTransport({ client })
  // The upload seam is optional in fakes; missing it is a permanent rejection
  // that still delivers the caption (attachment → text degradation).
  const ack = await transport.send(delivery({
    kind: 'audio',
    filePath: '/nonexistent/voice.opus',
    text: '语音附件',
  }))
  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0].input.data.msg_type, 'text')
  assert.match(JSON.parse(client.calls[0].input.data.content).text, /语音附件/)
  assert.equal(typeof ack.externalMsgId, 'string')
  return true
})

await check('outbound: ① classifies each payload and degrades inside the class set', () => {
  const cases = [
    [{ text: 'hi' }, 'text'],
    [{ kind: 'rich', format: 'post', text: 'hi' }, 'rich'],
    [{ kind: 'card', card: { type: 'alert', data: {} }, text: 'hi' }, 'card'],
    [{ kind: 'approval_card', approvalId: 'a', level: 'R2', summary: 's', nonce: 'n', text: 'hi' }, 'card'],
    [{ kind: 'image', filePath: '/tmp/a.png', text: 'hi' }, 'attachment'],
    [{ kind: 'video', filePath: '/tmp/a.mp4', text: 'hi' }, 'attachment'],
    [{ kind: 'reaction', emojiType: 'OK', text: 'hi' }, 'reaction'],
  ]
  for (const [payload, expected] of cases) {
    assert.equal(classifyOutboundPayload(payload), expected)
    const degraded = degradeOutboundPayload(payload)
    assert.ok(degraded !== null, `${expected} has no degradation`)
    assert.ok(OUTBOUND_CLASSES.includes(degraded.class))
    assert.equal(typeof degraded.payload.text, 'string')
  }
  assert.equal(classifyOutboundPayload({ image: 'x' }), null)
  // No text anywhere: classified, but never silently degraded/dropped.
  assert.equal(classifyOutboundPayload({ kind: 'image', filePath: '/tmp/a.png' }), 'attachment')
  assert.equal(degradeOutboundPayload({ kind: 'image', filePath: '/tmp/a.png' }), null)
  assert.equal(degradeOutboundPayload({ kind: 'reaction', emojiType: 'OK' }), null,
    'a payload with no text can never be silently dropped')
  return true
})

// -- summary ------------------------------------------------------------------------------

store.close()
rmSync(dbDir, { recursive: true, force: true })

if (fail > 0) {
  console.log(`\n${pass} passed / ${fail} failed`)
  process.exit(1)
}
console.log(`\n${pass} passed / 0 failed`)

// -- fake SDK module (channel subscription check) -----------------------------------------

function fakeLarkModule() {
  const state = {
    handlers: {},
    constructed: null,
    startOptions: null,
    closed: false,
  }
  class EventDispatcher {
    async register(handles) {
      state.handlers = handles
      return handles
    }
  }
  class WSClient {
    constructor(params) {
      state.constructed = params
    }

    start(options) {
      state.startOptions = options
      state.constructed.onReady()
    }

    close() {
      state.closed = true
    }
  }
  return {
    WSClient,
    EventDispatcher,
    LoggerLevel: { info: 2 },
    Domain: { Feishu: 'https://open.feishu.cn', LarkSuite: 'https://open.larksuite.com' },
    state,
  }
}
