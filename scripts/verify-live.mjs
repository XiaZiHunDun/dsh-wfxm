/**
 * Live end-to-end verification without a human on the phone.
 *
 * Inbound is injected (the channel's normalization is covered by plugins/feishu's
 * own tests and the one real round-trip already recorded); everything else is
 * real: ① ingest → foreground → ⑤ worker → executor → Verifier → ack/receipt →
 * ① outbox → Feishu API. So the proof this script prints is "a real message id
 * came back from Feishu", not a mock.
 *
 *   node scripts/verify-live.mjs            # stub executor (fast)
 *   node scripts/verify-live.mjs --dsh      # real dsh headless
 *
 * Self-contained: it creates its own test owner/binding in an isolated DB, so
 * no /bind and no typing needed. The only real-world input is the chat id that
 * outbound lands in (`DSH_WFXM_CHAT`).
 */

import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { createGatewayStore } from '@dsh-wfxm/gateway'
import { createApprovalStore, createGrantStore } from '@dsh-wfxm/governance'
import { createDshExecutor } from '@dsh-wfxm/executor'
import {
  createFeishuTransport,
  createLarkClient,
  loadFeishuCredentials,
} from '@dsh-wfxm/feishu'
import { createWfxmHost } from '@dsh-wfxm/host'

delete process.env.LD_LIBRARY_PATH

const dbPath = process.env.DSH_WFXM_LIVE_DB ?? '.wfxm/live/ops.sqlite'
process.env.DSH_WFXM_DB ??= dbPath
const grantsPath = process.env.DSH_WFXM_LIVE_GRANTS ?? '.wfxm/live/grants.sqlite'
const workdir = process.env.DSH_WFXM_LIVE_WORKDIR ?? '.wfxm/live/workspace'
const useDsh = process.argv.includes('--dsh')
const dryRun = process.argv.includes('--dry-run')
const matrix = process.argv.includes('--matrix')
// 出站必须落到一个真实会话，而这个 id 随群重建 / 换群而变化——内置一个具体群 id
// 会让失败看起来像权限问题（飞书对「群不存在 / 机器人不在群」统一回 230002）。
// 所以缺变量直接报错，并说清去哪里取。
if (process.env.DSH_WFXM_CHAT === undefined && !dryRun) {
  console.error('verify-live: 需要 DSH_WFXM_CHAT（出站落到哪个会话）')
  console.error('  取当前真实群：sqlite3 <ops.sqlite> "SELECT chat_id FROM threads ORDER BY last_msg_at DESC LIMIT 1"')
  console.error('  或从生产 serve.env 读取后 source 进来')
  process.exit(2)
}
mkdirSync(dirname(dbPath), { recursive: true })
mkdirSync(dirname(grantsPath), { recursive: true })
mkdirSync(workdir, { recursive: true })
if (process.env.DSH_WFXM_LIVE_KEEP !== '1') {
  for (const file of [dbPath, grantsPath]) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true })
  }
}

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    const detail = await fn()
    passed += 1
    console.log(`PASS  ${name}${detail === undefined ? '' : `  ${detail}`}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(ok, message) {
  if (!ok) throw new Error(message)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const credentials = dryRun
  ? { appId: 'cli_live_dry', appSecret: 'dry-run', domain: null }
  : loadFeishuCredentials({
    ...process.env.DSH_WFXM_FEISHU_CONFIG === undefined
      ? {}
      : { configPath: process.env.DSH_WFXM_FEISHU_CONFIG },
    ...process.env.DSH_WFXM_CREDENTIALS === undefined
      ? {}
      : { credentialsPath: process.env.DSH_WFXM_CREDENTIALS },
  })

// --dry-run exercises the same host/transport path without calling Feishu.
function createDryClient() {
  let n = 0
  const next = () => `om_dry_${++n}`
  const message = {
    create: async () => ({ code: 0, msg: 'success', data: { message_id: next() } }),
    reply: async () => ({ code: 0, msg: 'success', data: { message_id: next() } }),
    patch: async (input) => ({
      code: 0,
      msg: 'success',
      data: { message_id: input?.path?.message_id ?? next() },
    }),
  }
  return { im: { v1: { message } } }
}

const client = dryRun
  ? createDryClient()
  : await createLarkClient({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    ...credentials.domain === null ? {} : { domain: credentials.domain },
  })

// Inbound identity is ours to create (a fresh DB binds its own test owner); the
// chat id is the one real-world input, because outbound must land somewhere real.
const gw = createGatewayStore(dbPath)
if (gw.listBindings().length === 0) {
  const actor = gw.createActor({ kind: 'owner', displayName: 'live-tester' })
  gw.bindChannel({
    actorId: actor.id,
    channelId: credentials.appId,
    externalUserId: 'ou_live_tester',
  })
}
const binding = gw.listBindings()[0]
const externalUserId = binding.externalUserId
const chatId = process.env.DSH_WFXM_CHAT ?? 'oc_dry_run'
const channelId = binding.channelId
gw.close()

let host = null
const transport = createFeishuTransport({
  client,
  resolveChatId: (threadId) => host?.stores.gateway.getThread(threadId)?.chatId ?? null,
  logger: { info: () => {}, warn: (m, meta) => console.log('transport:warn', m, meta ?? '') },
})

const executor = useDsh
  ? createDshExecutor({ env: { ...process.env }, defaultWorkdir: workdir, timeoutMs: 180_000 })
  : async () => ({ status: 'succeeded', summary: 'stub executor: 链路通了' })

const grants = createGrantStore(grantsPath)
const approvals = createApprovalStore(dbPath)
host = createWfxmHost({
  dbPath,
  executor,
  transport,
  grants,
  approvals,
  worker: { verify: { cwd: workdir } },
  logger: { warn: (m) => console.log('host:warn', m) },
})

let seq = 0
const nextMsgId = (prefix) => {
  seq += 1
  return `${prefix}-${Date.now()}-${seq}`
}

function send(text, options = {}) {
  return host.ingest({
    channelId,
    msgId: options.msgId ?? nextMsgId('live'),
    externalUserId: options.externalUserId ?? externalUserId,
    kind: 'message',
    content: {
      text,
      ...options.externalMsgId === undefined ? {} : { externalMsgId: options.externalMsgId },
    },
    chatId,
    ...options.replyToMsgId === undefined ? {} : { replyToMsgId: options.replyToMsgId },
  })
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    const report = await host.runWorkerOnce()
    if (report.skipped === 'idle') break
  }
  let pumped = await host.pump()
  for (let i = 0; i < 10 && (pumped.dispatch?.sent ?? 0) > 0; i += 1) pumped = await host.pump()
  return pumped
}

const outboxFor = (taskId) => host.stores.gateway.listOutbox().filter((item) => {
  const payload = item.payload
  return item.taskId === taskId
    || (typeof payload === 'object' && payload !== null && payload.taskId === taskId)
})

// ---- 1. 未配对身份：静默拒绝，零出站 ------------------------------------------------

await check('未配对身份被拒绝且不产生任何出站', async () => {
  const before = host.stores.gateway.listOutbox().length
  const turn = await send('陌生人消息', { externalUserId: 'ou_stranger_live' })
  const after = host.stores.gateway.listOutbox().length
  assert(turn.result.bypassReason === 'unpaired', `bypass=${turn.result.bypassReason}`)
  assert(after === before, `outbox 增加了 ${after - before} 条`)
})

// ---- 2. 真实回执：ack + 终态回执都经飞书 API 发出（拿到真实 message_id） ---------------

let taskId = null
let receiptMsgId = null
await check('建任务即回 ack，且经飞书 API 真实送达', async () => {
  const turn = await send('看看磁盘占用（自动化验证）')
  assert(turn.foreground?.action === 'task-created', `foreground=${JSON.stringify(turn.foreground)}`)
  taskId = turn.foreground.taskId
  const pumped = await host.pump()
  assert((pumped.dispatch?.sent ?? 0) >= 1, `dispatch.sent=${pumped.dispatch?.sent}`)
  const ack = host.stores.gateway.listOutbox().find((item) =>
    item.topic === 'say' && item.externalMsgId !== null)
  assert(ack !== undefined, '没有送达的 ack 行')
  return `ack message_id=${ack.externalMsgId}`
})

await check('worker 执行后回执经飞书 API 真实送达，并回填 receipts', async () => {
  await settle()
  const task = host.stores.tasks.getTask(taskId)
  assert(task?.status === 'succeeded', `task.status=${task?.status}`)
  const receipts = host.stores.tasks.listReceipts(taskId)
  assert(receipts.length === 1, `receipts=${receipts.length}`)
  assert(receipts[0].deliveredAt !== null, 'receipt 未送达')
  receiptMsgId = receipts[0].externalMsgId
  assert(typeof receiptMsgId === 'string' && receiptMsgId.startsWith('om_'), `externalMsgId=${receiptMsgId}`)
  const rows = host.stores.gateway.listOutbox({ status: 'sent' })
    .filter((item) => item.topic === 'task.receipt' && item.taskId === taskId)
  assert(rows.length === 1, `回执行=${rows.length}`)
  return `receipt message_id=${receiptMsgId}`
})

// ---- 3. #10 锚点 + AR37：有授权时回复回执唤醒进入第二轮，第二轮回执真实送达 ------------

let round2ReceiptMsgId = null
await check('授予 task.wake 后回复回执命中锚点，唤醒进入 round 2 并真实送达回执', async () => {
  grants.create({ actorId: binding.actorId, scope: { actions: ['task.wake'] }, kind: 'forever' })
  const turn = await send('继续，再说一句', { replyToMsgId: receiptMsgId })
  assert(turn.result.followUp?.matchedBy === 'anchor', `matchedBy=${turn.result.followUp?.matchedBy}`)
  assert(turn.result.followUp?.taskId === taskId, `taskId=${turn.result.followUp?.taskId}`)
  assert(turn.result.wake?.woken === true, `wake=${JSON.stringify(turn.result.wake)}`)
  const woken = host.stores.tasks.getTask(taskId)
  assert(woken?.round === 2, `round=${woken?.round}`)
  await settle()
  const receipts = host.stores.tasks.listReceipts(taskId).filter((item) => item.round === 2)
  assert(receipts.length === 1, `round2 receipts=${receipts.length}`)
  assert(receipts[0].deliveredAt !== null, 'round2 回执未送达')
  round2ReceiptMsgId = receipts[0].externalMsgId
  return `round2 message_id=${round2ReceiptMsgId}`
})

// ---- 4. 撤权后同一锚点不再唤醒（AR37 fail-closed） -----------------------------------

await check('撤销授权后回复锚点不再唤醒，任务停在 round 2', async () => {
  grants.revokeAll()
  const turn = await send('再跑一轮', { replyToMsgId: round2ReceiptMsgId })
  assert(turn.result.followUp?.matchedBy === 'anchor', `matchedBy=${turn.result.followUp?.matchedBy}`)
  assert(turn.result.wake?.granted === false, `wake=${JSON.stringify(turn.result.wake)}`)
  const task = host.stores.tasks.getTask(taskId)
  assert(task?.round === 2, `round=${task?.round}`)
  return `wake.reason=${turn.result.wake?.reason}`
})

// ---- 5. 幂等：同一 msgId 重放不新建任务、不重复出站 -----------------------------------

await check('同一 msgId 重放被去重，且 ack 真的回在用户那条消息上', async () => {
  await settle() // 上一步落到前台的那条排队任务先跑完，否则本轮只会入队、不会建新任务
  const msgId = nextMsgId('dup')
  // 带上真实的 om_ id：证明 ack 用的是渠道消息 id，而不是事件 id（飞书 99992354 那个坑）
  const first = await send('幂等验证', { msgId, externalMsgId: receiptMsgId })
  const tasksBefore = host.stores.tasks.listTasks().length
  const outboxBefore = host.stores.gateway.listOutbox().length
  const again = await send('幂等验证', { msgId })
  assert(first.result.duplicate !== true, '首条被判重复')
  assert(again.result.duplicate === true, '重放未被去重')
  assert(host.stores.tasks.listTasks().length === tasksBefore, '任务数变化')
  assert(host.stores.gateway.listOutbox().length === outboxBefore, '出站数变化')
  const ack = host.stores.gateway.listOutbox({ status: 'pending' })
    .find((item) => item.replyToMsgId === receiptMsgId)
  assert(ack !== undefined, 'ack 没有回在用户消息上')
  await host.pump()
  const sent = host.stores.gateway.listOutbox({ status: 'sent' })
    .find((item) => item.id === ack.id)
  assert(sent?.externalMsgId?.startsWith('om_') === true, `ack externalMsgId=${sent?.externalMsgId}`)
  return `ack 回复 ${receiptMsgId} 成功 → ${sent.externalMsgId}`
})

// ---- 5.5 同内容重复：60s 内第二条被忽略，不建任务、不出站 -----------------------------

await check('同一内容 60s 内重复发送被忽略，不建任务、不出站', async () => {
  await settle()
  const text = `重复内容验收-${Date.now()}`
  const first = await send(text)
  const second = await send(text)
  assert(first.result.duplicate !== true, '首条被判重复')
  assert(second.result.duplicate === true, '同内容第二条未被去重')
  assert(second.result.bypassReason === 'duplicate', `bypass=${second.result.bypassReason}`)
  assert(second.result.disposition?.action === 'ignore', `action=${second.result.disposition?.action}`)
  assert(
    (second.result.disposition?.reason ?? '').includes('duplicate content'),
    `reason=${second.result.disposition?.reason}`,
  )
  const secondMsgId = second.result.inbox.msgId
  assert(
    !host.stores.tasks.listTasks().some((task) => task.originMsgId === secondMsgId),
    '重复消息创建了任务',
  )
  assert(
    host.stores.gateway.listOutbox().every((item) => item.replyToMsgId !== secondMsgId),
    '重复消息产生了出站',
  )
  return `second=${secondMsgId} ignored`
})

// ---- 6. 真机矩阵：审批卡片 / 点击 / 重复点击 / 拒绝 / 超时 -----------------------------

if (matrix) {
  let matrixApprovalId = null
  let matrixCardMsgId = null
  let matrixNonce = null

  const matrixThread = () => {
    const thread = host.stores.gateway.listThreads({ channelId })[0]
    assert(thread !== undefined, '没有可寻址的线程')
    return thread
  }

  const latestApprovalUpdate = () => host.stores.gateway.listOutbox({ status: 'sent' })
    .filter((item) => item.topic === 'approval.update')
    .at(-1)

  await check('matrix/card: 审批卡片以 interactive 消息送达并回填 externalMsgId', async () => {
    const thread = host.stores.gateway.listThreads({ channelId })[0]
    assert(thread !== undefined, '没有可寻址的线程')
    const issued = host.requestApproval({
      level: 'R2',
      summary: '真机矩阵：审批卡片',
      impact: { scene: 'release-smoke', matrix: 'card' },
      threadId: thread.id,
      chatId,
      channelId,
    })
    matrixApprovalId = issued.approvalId
    await host.pump()
    const row = host.stores.gateway.getOutbox(issued.outboxId)
    assert(row?.status === 'sent', `outbox.status=${row?.status}`)
    assert(row.externalMsgId?.startsWith('om_') === true, `externalMsgId=${row.externalMsgId}`)
    matrixCardMsgId = row.externalMsgId
    matrixNonce = row.payload?.nonce
    assert(typeof matrixNonce === 'string' && matrixNonce.length > 0, '卡片 payload 没有 nonce')
    const record = approvals.get(matrixApprovalId)
    assert(record?.externalMsgId === matrixCardMsgId, 'approval.externalMsgId 未回填')
    assert(record?.status === 'pending', `approval.status=${record?.status}`)
    return `card=${matrixCardMsgId} approval=${matrixApprovalId}`
  })

  await check('matrix/click: 点击批准后状态落库并回写原卡片', async () => {
    assert(matrixNonce !== null, '审批卡片没有发出')
    const before = host.stores.gateway.listOutbox().length
    const turn = await host.ingest({
      channelId,
      msgId: nextMsgId('click'),
      externalUserId,
      kind: 'card_action',
      content: { approval_id: matrixApprovalId, nonce: matrixNonce, decision: 'approve' },
      chatId,
      replyToMsgId: matrixCardMsgId,
    })
    assert(turn.result.approval?.ok === true, `approval=${JSON.stringify(turn.result.approval)}`)
    await host.pump()
    const after = host.stores.gateway.listOutbox().length
    assert(after === before + 1, `outbox 增量=${after - before}`)
    const updated = approvals.get(matrixApprovalId)
    assert(updated?.status === 'approved', `approval.status=${updated?.status}`)
    const row = host.stores.gateway.listOutbox({ status: 'sent' })
      .filter((item) => item.topic === 'approval.update')
      .at(-1)
    assert(row !== undefined, '没有 approval.update 出站')
    assert(row.externalMsgId === matrixCardMsgId, `patched=${row.externalMsgId}`)
    return `approved, patched ${row.externalMsgId}`
  })

  await check('matrix/click-dup: 重复点击被拒且不重复出站', async () => {
    assert(matrixNonce !== null, '审批卡片没有发出')
    const before = host.stores.gateway.listOutbox().length
    const turn = await host.ingest({
      channelId,
      msgId: nextMsgId('click-dup'),
      externalUserId,
      kind: 'card_action',
      content: { approval_id: matrixApprovalId, nonce: matrixNonce, decision: 'approve' },
      chatId,
      replyToMsgId: matrixCardMsgId,
    })
    assert(turn.result.approval?.ok === false, `approval=${JSON.stringify(turn.result.approval)}`)
    assert(turn.result.approval?.code === 'not-pending', `code=${turn.result.approval?.code}`)
    await host.pump()
    assert(host.stores.gateway.listOutbox().length === before, '重复点击产生了出站')
    return `code=${turn.result.approval.code}`
  })

  await check('matrix/reject: 点击拒绝后状态落库并回写原卡片', async () => {
    const thread = matrixThread()
    const issued = host.requestApproval({
      level: 'R2',
      summary: '真机矩阵：审批拒绝',
      impact: { scene: 'release-smoke', matrix: 'reject' },
      threadId: thread.id,
      chatId,
      channelId,
    })
    await host.pump()
    const card = host.stores.gateway.getOutbox(issued.outboxId)
    assert(card?.status === 'sent', `outbox.status=${card?.status}`)
    assert(card.externalMsgId?.startsWith('om_') === true, `externalMsgId=${card.externalMsgId}`)
    const nonce = card.payload?.nonce
    assert(typeof nonce === 'string' && nonce.length > 0, '卡片 payload 没有 nonce')
    const turn = await host.ingest({
      channelId,
      msgId: nextMsgId('click-reject'),
      externalUserId,
      kind: 'card_action',
      content: { approval_id: issued.approvalId, nonce, decision: 'reject' },
      chatId,
      replyToMsgId: card.externalMsgId,
    })
    assert(turn.result.approval?.ok === true, `approval=${JSON.stringify(turn.result.approval)}`)
    assert(turn.result.approval?.decision === 'rejected', `decision=${turn.result.approval?.decision}`)
    await host.pump()
    const updated = approvals.get(issued.approvalId)
    assert(updated?.status === 'rejected', `approval.status=${updated?.status}`)
    const row = latestApprovalUpdate()
    assert(row !== undefined, '没有 approval.update 出站')
    assert(row.externalMsgId === card.externalMsgId, `patched=${row.externalMsgId}`)
    assert(row.payload?.decision === 'rejected', `decision=${row.payload?.decision}`)
    return `rejected, patched ${row.externalMsgId}`
  })

  await check('matrix/timeout: 真实 waiting_approval 任务超时转 failed、回执送达并回写原卡片', async () => {
    await settle()
    const thread = matrixThread()
    const taskTurn = await send('看看磁盘占用（自动化验证-审批超时任务）')
    assert(taskTurn.foreground?.action === 'task-created', `foreground=${JSON.stringify(taskTurn.foreground)}`)
    const timeoutTaskId = taskTurn.foreground.taskId
    const queued = host.stores.tasks.getTask(timeoutTaskId)
    assert(queued?.status === 'queued', `task.status=${queued?.status}`)
    host.stores.tasks.holdForApproval({ taskId: timeoutTaskId, reason: 'risk:R3' })
    const waiting = host.stores.tasks.getTask(timeoutTaskId)
    assert(waiting?.status === 'waiting_approval', `task.status=${waiting?.status}`)
    const issued = host.requestApproval({
      level: 'R3',
      summary: '真机矩阵：真实任务审批超时',
      impact: { scene: 'release-smoke', matrix: 'timeout', taskId: timeoutTaskId },
      taskId: timeoutTaskId,
      threadId: thread.id,
      chatId,
      channelId,
      ttlMs: 500,
    })
    await host.pump()
    const card = host.stores.gateway.getOutbox(issued.outboxId)
    assert(card?.status === 'sent', `outbox.status=${card?.status}`)
    assert(card.externalMsgId?.startsWith('om_') === true, `externalMsgId=${card.externalMsgId}`)
    await sleep(650)
    const pumped = await host.pump()
    assert((pumped.expired ?? 0) >= 1, `expired=${pumped.expired}`)
    const updated = approvals.get(issued.approvalId)
    assert(updated?.status === 'expired', `approval.status=${updated?.status}`)
    const failedTask = host.stores.tasks.getTask(timeoutTaskId)
    assert(failedTask?.status === 'failed', `task.status=${failedTask?.status}`)
    const row = latestApprovalUpdate()
    assert(row !== undefined, '没有 approval.update 出站')
    assert(row.externalMsgId === card.externalMsgId, `patched=${row.externalMsgId}`)
    assert(row.payload?.decision === 'expired', `decision=${row.payload?.decision}`)
    const ref = failedTask.taskRef ?? timeoutTaskId.slice(0, 8)
    assert(String(row.payload?.text ?? '').includes(ref), `text=${row.payload?.text}`)
    assert(String(row.payload?.text ?? '').includes('未执行任何操作'), `text=${row.payload?.text}`)
    await settle()
    const receipts = host.stores.tasks.listReceipts(timeoutTaskId)
    const waitingReceipt = receipts.find((item) => item.outcome === 'waiting_approval')
    const failedReceipt = receipts.find((item) => item.outcome === 'failed')
    assert(waitingReceipt !== undefined, '缺少 waiting_approval 回执')
    assert(failedReceipt?.summary === '审批在答复前过期，任务未执行', `summary=${failedReceipt?.summary}`)
    assert(failedReceipt.deliveredAt !== null, '超时失败回执未送达')
    assert(failedReceipt.externalMsgId?.startsWith('om_') === true, `receipt=${failedReceipt.externalMsgId}`)
    return `task=${ref} failed, receipt=${failedReceipt.externalMsgId}, patched ${row.externalMsgId}`
  })
}

await sleep(200)
console.log(`\n通过 ${passed}，失败 ${failed}（db=${dbPath}, executor=${useDsh ? 'dsh' : 'stub'}, transport=${dryRun ? 'dry-run' : 'feishu'}, matrix=${matrix ? 'on' : 'off'}）`)
host.close()
approvals.close()
grants.close()
process.exit(failed === 0 ? 0 : 1)
