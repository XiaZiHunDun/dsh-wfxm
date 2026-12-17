/**
 * `@dsh-wfxm/im`（S-AW）：参数校验、凭据缝、R3 审批闸门与发送错误分类。
 *
 * 运行：node plugins/im/scripts/verify-im.mjs
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  IM_TOOL_PORT,
  IM_TOOL_RISK,
  ImError,
  MAX_IM_TEXT,
  countImSends,
  imLedgerPath,
  readImCredentials,
  recordImSend,
  registerImTools,
  sendImMessage,
  validateSendArgs,
} from '../lib/index.js'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function rejects(fn, code) {
  try {
    fn()
    return false
  } catch (error) {
    return error instanceof ImError && (code === undefined || error.code === code)
  }
}

const CHAT_ID = 'oc_fbe1335bb4d26ea1803f9f7e5339cf7c'
const OPEN_ID = 'ou_7d8a6e6df7621556ce0d21922b676706'

function fakeContext() {
  const captured = []
  return {
    tools: { register(tool) { captured.push(tool) } },
    logger: { info() {} },
    captured,
  }
}

function fakeClient(calls, response) {
  return {
    im: {
      v1: {
        message: {
          async create(input) {
            calls.push(input)
            if (response instanceof Error) throw response
            return response
          },
        },
      },
    },
  }
}

function okResponse(messageId = 'om_1') {
  return { code: 0, data: { message_id: messageId } }
}

/** One registered `im_send` plus the deps each case overrides. */
function harness({ deps = {}, exec = { agent: {}, callId: 'c1' } } = {}) {
  const ctx = fakeContext()
  registerImTools(ctx, deps)
  const tool = ctx.captured.find((item) => item.name === 'im_send')
  return { tool, exec }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-im-'))
const configPath = join(dir, 'feishu.json')
writeFileSync(configPath, JSON.stringify({
  bots: [{ id: 'bot', appId: 'cli_test', secretRef: 'FEISHU_APP_SECRET', domain: 'feishu' }],
}))
const credentialsPath = join(dir, 'credentials.yaml')
writeFileSync(credentialsPath, 'refs:\n  FEISHU_APP_SECRET: super-secret\n')

// ---- 注册面 --------------------------------------------------------------------------

await check('registers exactly im_send as an R3 tool with a closed schema', () => {
  const ctx = fakeContext()
  registerImTools(ctx)
  const tool = ctx.captured[0]
  const description = String(tool?.description ?? '').toLowerCase()
  return ctx.captured.length === 1
    && tool.name === 'im_send'
    && IM_TOOL_RISK.im_send === 'R3'
    && IM_TOOL_PORT === 'IM'
    && description.includes('approval')
    && description.includes('r3')
    && Object.keys(tool.parameters.properties).join(',') === 'chat_id,open_id,text,uuid'
    && tool.parameters.required.join(',') === 'text'
})

await check('a tool face without the risk baseline or schema fails loudly', () => {
  const ctx = fakeContext()
  try {
    registerImTools({ logger: { info() {} } })
    return false
  } catch (error) {
    return error instanceof Error && error.message.includes('ctx.tools is missing')
  }
})

// ---- 凭据缝 --------------------------------------------------------------------------

await check('credentials come from the host env seam', () => {
  const result = readImCredentials({
    env: { DSH_WFXM_FEISHU_CONFIG: configPath, DSH_WFXM_CREDENTIALS: credentialsPath },
  })
  return result.ok
    && result.credentials.appId === 'cli_test'
    && result.credentials.appSecret === 'super-secret'
    && result.credentials.domain === 'feishu'
})

await check('missing credentials are a readable config error, not a throw', () => {
  const result = readImCredentials({
    env: {
      DSH_WFXM_FEISHU_CONFIG: join(dir, 'missing.json'),
      DSH_WFXM_CREDENTIALS: credentialsPath,
    },
  })
  return !result.ok && result.message.includes('未配置可用的飞书应用')
})

// ---- 参数校验 ------------------------------------------------------------------------

await check('exactly one explicit address is required', () => {
  const viaChat = validateSendArgs({ chat_id: CHAT_ID, text: ' 明天10点开会，请确认。 ' }, { uuid: () => 'u1' })
  const viaOpen = validateSendArgs({ open_id: OPEN_ID, text: 'hi' }, { uuid: () => 'u2' })
  return viaChat.receiveId === CHAT_ID && viaChat.receiveIdType === 'chat_id'
    && viaChat.text === '明天10点开会，请确认。' && viaChat.uuid === 'u1'
    && viaOpen.receiveId === OPEN_ID && viaOpen.receiveIdType === 'open_id'
    && viaOpen.uuid === 'u2'
    && rejects(() => validateSendArgs({ chat_id: CHAT_ID, open_id: OPEN_ID, text: 'x' }), 'protocol')
    && rejects(() => validateSendArgs({ text: '给团队发消息' }), 'protocol')
})

await check('a name is not an address: the error tells the model to ask', () => {
  try {
    validateSendArgs({ chat_id: '团队', text: 'x' })
    return false
  } catch (error) {
    return error instanceof ImError && error.code === 'protocol'
      && error.message.includes('NEED_INPUT')
      && error.message.includes('oc_')
  }
})

await check('text and uuid are bounded before approval', () => {
  return rejects(() => validateSendArgs({ chat_id: CHAT_ID, text: '   ' }), 'protocol')
    && rejects(() => validateSendArgs({ chat_id: CHAT_ID, text: 'a'.repeat(MAX_IM_TEXT + 1) }), 'protocol')
    && rejects(() => validateSendArgs({ chat_id: CHAT_ID, text: 'a\u0000b' }), 'protocol')
    && rejects(() => validateSendArgs({ chat_id: CHAT_ID, text: 'x', uuid: 'a'.repeat(51) }), 'protocol')
    && rejects(() => validateSendArgs({ chat_id: CHAT_ID, text: 'x', uuid: 'has space' }), 'protocol')
    && rejects(() => validateSendArgs({ chat_id: 'on_abc12345', text: 'x' }), 'protocol')
})

await check('omitted uuid gets a random one, given uuid is kept verbatim', () => {
  const random = validateSendArgs({ chat_id: CHAT_ID, text: 'x' })
  const pinned = validateSendArgs({ chat_id: CHAT_ID, text: 'x', uuid: 'task-42' })
  return /^[0-9a-f-]{36}$/.test(random.uuid)
    && pinned.uuid === 'task-42'
    && random.uuid !== validateSendArgs({ chat_id: CHAT_ID, text: 'x' }).uuid
})

// ---- 发送 ----------------------------------------------------------------------------

await check('sendImMessage posts a text message with the uuid as dedup key', async () => {
  const calls = []
  const result = await sendImMessage(
    { receiveId: CHAT_ID, receiveIdType: 'chat_id', text: '明天10点开会', uuid: 'u9' },
    { client: fakeClient(calls, okResponse('om_9')) },
  )
  const input = calls[0]
  return result.messageId === 'om_9' && result.uuid === 'u9'
    && input.params.receive_id_type === 'chat_id'
    && input.data.receive_id === CHAT_ID
    && input.data.msg_type === 'text'
    && input.data.uuid === 'u9'
    && JSON.parse(input.data.content).text === '明天10点开会'
})

await check('send failures are classified, never silent', async () => {
  const run = async (response) => {
    try {
      await sendImMessage(
        { receiveId: CHAT_ID, receiveIdType: 'chat_id', text: 'x', uuid: 'u' },
        { client: fakeClient([], response) },
      )
      return null
    } catch (error) {
      return error instanceof ImError ? error : null
    }
  }
  const thrown = await run({ code: 230001, msg: 'invalid request parameter' })
  const limited = await run({ code: 99991400, msg: 'frequency limit' })
  const noId = await run({ code: 0, data: {} })
  const network = await run(Object.assign(new Error('socket hang up'), { code: 230001 }))
  return thrown?.code === 'send' && thrown.message.includes('rejected')
    && limited?.code === 'send' && limited.message.includes('rate-limited')
    && noId?.code === 'send' && noId.message.includes('message_id')
    && network?.code === 'send' && network.message.includes('rejected')
})

// ---- 审批闸门 ------------------------------------------------------------------------

await check('no approval service, no routable agent or any other outcome = no send', async () => {
  const run = async ({ approval, exec } = {}) => {
    const calls = []
    const { tool } = harness({
      deps: {
        client: async () => fakeClient(calls, okResponse()),
        ...approval === undefined ? {} : { approval },
      },
      ...exec === undefined ? {} : { exec },
    })
    try {
      await tool.execute({ chat_id: CHAT_ID, text: '明天10点开会' }, exec)
      return { threw: false, sent: calls.length }
    } catch (error) {
      return { threw: error instanceof ImError && error.code === 'approval', sent: calls.length, code: error.code }
    }
  }
  const missing = await run()
  const noAgent = await run({
    approval: () => ({ request: async () => 'allowed-once' }),
    exec: { callId: 'c2' },
  })
  const rejected = await run({ approval: () => ({ request: async () => 'rejected' }) })
  const cancelled = await run({ approval: () => ({ request: async () => 'cancelled' }) })
  return missing.threw && missing.sent === 0
    && noAgent.threw && noAgent.sent === 0
    && rejected.threw && rejected.sent === 0
    && cancelled.threw && cancelled.sent === 0
})

await check('approved send runs once and echoes target plus text in the reason', async () => {
  const calls = []
  const reasons = []
  const { tool, exec } = harness({
    deps: {
      client: async () => fakeClient(calls, okResponse('om_7')),
      approval: () => ({
        request: async (req) => {
          reasons.push(req)
          return 'allowed-once'
        },
      }),
    },
  })
  const args = { chat_id: CHAT_ID, text: '明天10点开会，请确认。' }
  const value = await tool.execute(args, exec)
  const rendered = tool.output.render(args, value)[0].text
  return calls.length === 1 && reasons.length === 1
    && reasons[0].toolName === 'im_send'
    && reasons[0].callId === 'c1'
    && reasons[0].reason.includes(`chat_id:${CHAT_ID}`)
    && reasons[0].reason.includes('明天10点开会')
    && value.messageId === 'om_7'
    && rendered.includes(CHAT_ID) && rendered.includes('om_7')
})

await check('missing credentials fail before any approval card is raised', async () => {
  let approvals = 0
  const { tool } = harness({
    deps: {
      credentials: () => ({ ok: false, message: '未配置可用的飞书应用：no bot' }),
      approval: () => ({ request: async () => { approvals += 1; return 'allowed-once' } }),
    },
  })
  try {
    await tool.execute({ chat_id: CHAT_ID, text: 'x' }, { agent: {}, callId: 'c3' })
    return false
  } catch (error) {
    return error instanceof ImError && error.code === 'config'
      && error.message.includes('未配置可用的飞书应用')
      && approvals === 0
  }
})

await check('a failed client construction is not cached', async () => {
  let attempts = 0
  const { tool } = harness({
    deps: {
      credentials: () => {
        attempts += 1
        return { ok: false, message: `未配置可用的飞书应用：attempt ${attempts}` }
      },
      approval: () => ({ request: async () => 'allowed-once' }),
    },
  })
  const first = await tool.execute({ chat_id: CHAT_ID, text: 'x' }, { agent: {}, callId: 'c4' })
    .then(() => null)
    .catch((error) => error)
  const second = await tool.execute({ chat_id: CHAT_ID, text: 'x' }, { agent: {}, callId: 'c5' })
    .then(() => null)
    .catch((error) => error)
  return first?.code === 'config' && second?.code === 'config'
    && first.message.includes('attempt 1') && second.message.includes('attempt 2')
})

// ---- S-AX: 发送台账（任务层 `im_sent` 的证据） ---------------------------------------

await check('a successful send appends one ledger row for the task', async () => {
  const rows = []
  const { tool, exec } = harness({
    deps: {
      client: async () => fakeClient([], okResponse('om_ledger')),
      approval: () => ({ request: async () => 'allowed-once' }),
      taskId: () => 'task-1',
      record: (entry) => rows.push(entry),
    },
  })
  const value = await tool.execute({ chat_id: CHAT_ID, text: '明天10点开会', uuid: 'u-ledger' }, exec)
  return rows.length === 1
    && rows[0].taskId === 'task-1'
    && rows[0].messageId === 'om_ledger'
    && rows[0].uuid === 'u-ledger'
    && rows[0].receiveId === CHAT_ID
    && rows[0].receiveIdType === 'chat_id'
    && typeof rows[0].sentAt === 'string' && !Number.isNaN(Date.parse(rows[0].sentAt))
    && value.messageId === 'om_ledger'
})

await check('no task id means no ledger row; a failed write never blocks the send', async () => {
  const rows = []
  const anonymous = harness({
    deps: {
      client: async () => fakeClient([], okResponse('om_none')),
      approval: () => ({ request: async () => 'allowed-once' }),
      taskId: () => undefined,
      record: (entry) => rows.push(entry),
    },
  })
  const sent = await anonymous.tool.execute({ chat_id: CHAT_ID, text: 'x' }, anonymous.exec)

  const broken = harness({
    deps: {
      client: async () => fakeClient([], okResponse('om_broken')),
      approval: () => ({ request: async () => 'allowed-once' }),
      taskId: () => 'task-2',
      record: () => {
        throw new Error('disk full')
      },
    },
  })
  const value = await broken.tool.execute({ chat_id: CHAT_ID, text: 'x' }, broken.exec)
  return rows.length === 0 && sent.messageId === 'om_none' && value.messageId === 'om_broken'
})

await check('ledger rows are counted per task; a missing file counts as zero', () => {
  const ledgerDir = mkdtempSync(join(tmpdir(), 'dsh-im-ledger-'))
  const ledger = join(ledgerDir, 'im-sends.jsonl')
  const row = (taskId, messageId) => ({
    taskId,
    receiveId: CHAT_ID,
    receiveIdType: 'chat_id',
    messageId,
    uuid: 'u',
    sentAt: '2026-12-17T00:00:00.000Z',
  })
  recordImSend(row('task-a', 'om_1'), ledger)
  recordImSend(row('task-b', 'om_2'), ledger)
  recordImSend(row('task-a', 'om_3'), ledger)
  const a = countImSends({ path: ledger, taskId: 'task-a' })
  const b = countImSends({ path: ledger, taskId: 'task-b' })
  const none = countImSends({ path: ledger, taskId: 'task-x' })
  const missing = countImSends({ path: join(ledgerDir, 'absent.jsonl'), taskId: 'task-a' })
  const explicit = imLedgerPath({ DSH_WFXM_IM_LEDGER: ledger, DSH_WFXM_DATA_DIR: '/data' })
  const data = imLedgerPath({ DSH_WFXM_DATA_DIR: '/data' })
  const home = imLedgerPath({ DSH_HOME: '/home/x' })
  rmSync(ledgerDir, { recursive: true, force: true })
  return a === 2 && b === 1 && none === 0 && missing === 0
    && explicit === ledger
    && data === '/data/im-sends.jsonl'
    && home === '/home/x/im-sends.jsonl'
})

rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
