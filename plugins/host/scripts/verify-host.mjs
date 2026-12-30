/**
 * Hermetic end-to-end acceptance for @dsh-wfxm/host (切片 C).
 *
 * No network, no model, no dsh process: a fake transport, a stub executor and
 * real SQLite. What is proven here is the wiring itself — 飞书-shaped inbound →
 * ① ingest → foreground → ⑤ worker → Verifier → receipt → ① outbox → transport,
 * plus the two closing loops (#10 reply-to-receipt, AR37 wake) and the
 * fail-closed paths (#6 unpaired, #11 foreground never executes, AR13).
 *
 * The package declares no build script while the lockfile is frozen, so the lib
 * is self-built here when stale.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApprovalStore, createGrantStore } from '@dsh-wfxm/governance'
import { createChangeStore } from '@dsh-wfxm/changes'
import { createReminderStore } from '@dsh-wfxm/reminder'
import { createTaskStore, createFrontDeskTaskPort, prepareAssertions } from '@dsh-wfxm/tasks'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')

const libFile = join(pkgRoot, 'lib', 'host.js')
const srcFile = join(pkgRoot, 'src', 'host.ts')
const stale = !existsSync(libFile) || statSync(libFile).mtimeMs < statSync(srcFile).mtimeMs
if (stale) {
  const tsc = join(pkgRoot, '..', 'executor', 'node_modules', 'typescript', 'bin', 'tsc')
  execFileSync(process.execPath, [tsc, '-p', join(pkgRoot, 'tsconfig.json')], { stdio: 'inherit' })
}

const { createHostPorts, createRuleForeground, createWfxmHost } = await import('../lib/index.js')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass++
      console.log(`PASS  ${name}`)
    } else {
      fail++
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail++
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'host-'))
const CLOCK = new Date('2026-11-10T10:00:00.000Z')
const now = () => new Date(CLOCK)
const CHANNEL = 'feishu'
const CHAT = 'oc_main'

let hostSeq = 0
let msgSeq = 0
const uniqueMsg = (prefix = 'm') => {
  msgSeq += 1
  return `${prefix}_${Date.now()}_${msgSeq}`
}

function makeTransport() {
  const sent = []
  return {
    sent,
    async send(delivery) {
      // 卡片结果走 patch（不新建消息）：复用卡片自己的 external_msg_id，
      // 这样 onSent / outbox 记录的是被更新的那条消息 id。
      const patchTarget
        = delivery.payload
          && delivery.payload.kind === 'approval_result'
          && typeof delivery.payload.externalMsgId === 'string'
          ? delivery.payload.externalMsgId
          : null
      const externalMsgId = patchTarget ?? `om_${sent.length + 1}`
      sent.push({ ...delivery, externalMsgId, patched: patchTarget !== null })
      return { externalMsgId }
    },
  }
}

/** One fresh host + DB per test, so nothing leaks between cases. */
function makeHost(overrides = {}) {
  hostSeq += 1
  const dbPath = overrides.dbPath ?? join(dir, `host-${hostSeq}.sqlite`)
  const transport = overrides.transport ?? makeTransport()
  const calls = []
  const executor = overrides.executor ?? ((task) => {
    calls.push(task.id)
    return { status: 'succeeded', summary: 'executor ok' }
  })
  const host = createWfxmHost({
    dbPath,
    executor,
    transport,
    now,
    ...overrides.options,
  })
  return { host, transport, calls, dbPath }
}

async function pair(host, { externalUserId = 'ou_owner', chatId = CHAT } = {}) {
  const actor = host.stores.gateway.createActor({ kind: 'owner', displayName: 'owner' })
  const { code } = host.stores.gateway.mintPairingCode({ actorId: actor.id, channelId: CHANNEL })
  const result = await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('bind'),
    externalUserId,
    content: { text: `/bind ${code}` },
    chatId,
  })
  return { actor, result }
}

async function say(host, text, options = {}) {
  const msgId = options.msgId ?? uniqueMsg('m')
  const input = {
    channelId: CHANNEL,
    msgId,
    externalUserId: options.externalUserId ?? 'ou_owner',
    content: options.content ?? { text },
    chatId: options.chatId ?? CHAT,
  }
  if (options.replyToMsgId !== undefined) input.replyToMsgId = options.replyToMsgId
  const result = await host.ingest(input)
  return { result, msgId }
}

await check('T-D10: host worker.count starts that many resident workers (clamped 1..8)', () => {
  const two = makeHost({ options: { worker: { count: 2 } } })
  const many = makeHost({ options: { worker: { count: 99 } } })
  const one = makeHost()
  try {
    return two.host.workers.length === 2
      && many.host.workers.length === 8
      && one.host.workers.length === 1
  } finally {
    two.host.close()
    many.host.close()
    one.host.close()
  }
})

// ---- #6 未配对：静默拒绝，不建任务、不出站 -------------------------------------------

await check('an unpaired identity is rejected: no task, no outbound', async () => {
  const { host, transport, calls } = makeHost()
  const { result } = await say(host, 'hello', { externalUserId: 'ou_stranger' })
  const tasks = host.stores.tasks.listTasks()
  const receipts = host.stores.tasks.pendingReceipts()
  host.close()
  return result.result.bypassReason === 'unpaired'
    && result.result.inbox.status === 'rejected'
    && tasks.length === 0
    && receipts.length === 0
    && calls.length === 0
    && transport.sent.length === 0
})

await check('/bind <code> pairs the identity and the next message can start work', async () => {
  const { host } = makeHost()
  const { result: pairResult } = await pair(host)
  const { result } = await say(host, '叫我小王')
  const tasks = host.stores.tasks.listTasks()
  host.close()
  return pairResult.result.bypassReason === 'pairing'
    && pairResult.result.actor !== null
    && result.foreground?.action === 'task-created'
    && tasks.length === 1
    && tasks[0].intent === '叫我小王'
    && tasks[0].status === 'queued'
})

await check('docs/28: unknown slash and project commands answer without creating a task', async () => {
  const { host, transport, calls } = makeHost()
  await pair(host)
  const base = transport.sent.length
  const unknown = await say(host, '/version')
  const list = await say(host, '/projects')
  const use = await say(host, '/use nope')
  await host.pump()
  const texts = transport.sent.slice(base).map((item) => item.payload.text)
  const tasks = host.stores.tasks.listTasks()
  host.close()
  return unknown.result.result.bypassReason === 'unknown-command'
    && unknown.result.result.target.kind === 'hint'
    && unknown.result.foreground === null
    && list.result.result.target.kind === 'project'
    && use.result.result.target.kind === 'project'
    && texts.length === 3
    && texts[0].includes('没有这个命令')
    && (texts[1].includes('可选项目') || texts[1].includes('还没有登记项目'))
    && texts[2].includes('没有找到这个项目')
    && tasks.length === 0
    && calls.length === 0
})

// ---- docs/29: quoting a failed message reports it without creating work ----

await check('docs/29: quoting a failed message with 有问题 is acknowledged without a task', async () => {
  const { host, transport, calls } = makeHost()
  await pair(host)
  const failed = host.stores.gateway.enqueueOutbox({
    topic: 'task.receipt',
    payload: {
      text: '任务 T-X 失败。\n追踪：tr_ABC12345',
      incidentRef: 'tr_ABC12345',
      taskId: 'task_x',
    },
  })
  host.stores.gateway.markOutboxSent(failed.id, 'om_host_failed')
  const base = transport.sent.length
  const { result } = await say(host, '有问题', { replyToMsgId: 'om_host_failed' })
  await host.pump()
  const texts = transport.sent.slice(base).map((item) => item.payload.text)
  const tasks = host.stores.tasks.listTasks()
  const decisions = host.stores.gateway
    .listRouteDecisions()
    .filter((row) => row.triggerId === result.result.inbox.id)
  const decision = decisions.at(-1)
  host.close()
  return result.result.bypassReason === 'incident-report'
    && result.result.target.kind === 'incident'
    && result.foreground === null
    && texts.some((text) => text.includes('已记录，参考号 tr_ABC12345'))
    && decision?.action === 'ack'
    && decision?.reason === 'incident-report:quote tr_ABC12345'
    && tasks.length === 0
    && calls.length === 0
})

// ---- #2 收消息：① 落库 + 前台建任务（不执行 #11） ------------------------------------

await check('a paired text message becomes one R1 task bound to the thread (no execution)', async () => {
  const { host, calls } = makeHost()
  await pair(host)
  const { result } = await say(host, '把日志清理一下')
  const inbox = host.stores.gateway.getInbox(result.result.inbox.id)
  const thread = host.stores.gateway.getThread(result.result.thread.id)
  const bindings = host.stores.tasks.listTaskThreads({ threadId: thread.id, liveOnly: true })
  const task = host.stores.tasks.getTask(result.foreground.taskId)
  host.close()
  return inbox !== null
    && inbox.status === 'routed'
    && thread !== null
    && result.foreground.action === 'task-created'
    && task.riskLevel === 'R1'
    && task.originMsgId === result.result.inbox.msgId
    && bindings.length === 1
    && bindings[0].relation === 'default_owner'
    && bindings[0].anchorMsgId === result.result.inbox.msgId
    // #11: the front stage created work, it did not run it.
    && task.status === 'queued'
    && calls.length === 0
})

// ---- #5 幂等：同 msgId 重放 ----------------------------------------------------------

await check('replaying the same msgId is a duplicate and creates nothing new', async () => {
  const { host, calls } = makeHost()
  await pair(host)
  const first = await say(host, '重复消息')
  const again = await host.ingest({
    channelId: CHANNEL,
    msgId: first.msgId,
    externalUserId: 'ou_owner',
    content: { text: '重复消息' },
    chatId: CHAT,
  })
  const tasks = host.stores.tasks.listTasks()
  host.close()
  return again.result.duplicate === true
    && again.result.bypassReason === 'duplicate'
    && again.foreground === null
    && tasks.length === 1
    && calls.length === 0
})

// ---- #9 连续前台：同一 thread、同一任务，第二条排队 -----------------------------------

await check('a second message in the same chat merges into the live task instead of parking', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '第一步')
  const second = await say(host, '第二步')
  const taskId = first.result.foreground.taskId
  const inputs = host.stores.tasks.pendingInputs(taskId)
  const task = host.stores.tasks.getTask(taskId)
  const tasks = host.stores.tasks.listTasks()
  const threadIds = new Set([
    first.result.result.thread.id,
    second.result.result.thread.id,
  ])
  const outbound = host.stores.gateway.listOutbox({ status: 'pending' }).map((item) => item.payload.text)
  host.close()
  return threadIds.size === 1
    && second.result.result.target.kind === 'task'
    && second.result.result.target.taskId === taskId
    && second.result.result.relay?.enqueued === true
    && second.result.foreground === null
    && tasks.length === 1
    && inputs.length === 0
    && task.intent.includes('第二步')
    && outbound.some((text) => text.includes('已并入任务'))
})

await check('S-BU: ack 落成线程状态，answer 不清、stop 清掉、超时过期', async () => {
  const seen = []
  const replies = [
    { text: '收到，我准备清理日志。', note: 'decision:ack' },
    { text: '日志在 /var/log。', note: 'decision:answer' },
    { text: '好，挂到那件任务上了。', note: 'decision:attach' },
  ]
  let turn = 0
  const foreground = async (input) => {
    seen.push(input.pendingAck ?? null)
    const reply = replies[Math.min(turn, replies.length - 1)]
    turn += 1
    return { action: 'reply', text: reply.text, note: reply.note, threadId: input.result.thread.id }
  }
  const { host } = makeHost({ options: { foreground } })
  await pair(host)
  const first = await say(host, '我要清理日志')
  const threadId = first.result.result.thread.id
  await say(host, '顺便问下日志在哪')
  await say(host, '那就继续那件事吧')
  // 过期：直接写一条 3 小时前的 ack，下一轮不应注入，且会被清掉。
  host.stores.gateway.recordPendingAck({
    threadId,
    text: '旧的确认',
    at: new Date(CLOCK.getTime() - 3 * 60 * 60_000),
  })
  const expired = await say(host, '还在吗')
  const after = host.stores.gateway.getPendingAck(threadId)
  host.close()
  return seen.length === 4
    && seen[0] === null
    && seen[1] === '收到，我准备清理日志。'
    && seen[2] === '收到，我准备清理日志。'
    && seen[3] === null
    && expired.result.foreground?.action === 'reply'
    && after === null
})

// ---- 即时 ack：任务建好就回一条，长任务不至于看起来像死机 -----------------------------

await check('creating a task sends one instant ack before any work runs', async () => {
  const { host, transport, calls } = makeHost()
  await pair(host)
  const { result } = await say(host, '慢任务', { content: { text: '慢任务', externalMsgId: 'om_ack_1' } })
  const taskId = result.foreground.taskId
  const task = host.stores.tasks.getTask(taskId)
  const pending = host.stores.gateway.listOutbox({ status: 'pending' })
  const pumped = await host.pump()
  const ack = transport.sent.find((item) => item.topic === 'say')
  host.close()
  return pending.length === 1
    && pending[0].topic === 'say'
    && pending[0].threadId === result.result.thread.id
    && pending[0].replyToMsgId === 'om_ack_1'
    && String(pending[0].payload.text).includes(task.taskRef)
    && calls.length === 0
    && pumped.dispatch?.sent === 1
    && ack !== undefined
})

await check('H5: a say row carrying kind=image is delivered as media', async () => {
  const { host, transport } = makeHost()
  await pair(host)
  const { result } = await say(host, '你好', { content: { text: '你好', externalMsgId: 'om_media_1' } })
  host.stores.gateway.enqueueOutbox({
    topic: 'say',
    payload: { kind: 'image', filePath: '/tmp/media/generated.png', fileName: 'generated.png', text: '图片已生成' },
    threadId: result.result.thread.id,
    replyToMsgId: 'om_media_1',
  })
  const pumped = await host.pump()
  const media = transport.sent.find((item) => item.payload?.kind === 'image')
  host.close()
  return pumped.dispatch?.sent >= 1
    && media !== undefined
    && media.payload.fileName === 'generated.png'
    && media.payload.text === '图片已生成'
})

await check('a failing transport is logged through the host logger (Slice Q)', async () => {
  const logs = []
  const { host } = makeHost({
    transport: {
      async send() {
        throw new Error('socket hang up')
      },
    },
    options: {
      logger: {
        warn: (message) => logs.push(['warn', message]),
        error: (message) => logs.push(['error', message]),
      },
    },
  })
  await pair(host)
  await say(host, '丢不出去')
  const pumped = await host.pump()
  host.close()
  const warnings = logs.filter(([level]) => level === 'warn').map(([, message]) => message)
  return (pumped.dispatch?.retried ?? 0) >= 1
    && warnings.some((message) => /outbox retry 1\/6/.test(message))
    && logs.every(([level]) => level === 'warn')
})

// ---- 全链路：worker 执行 → Verifier 闸 → 回执 → outbox → transport --------------------

await check('worker executes the queued task, the Verifier passes it and a receipt is written', async () => {
  const { host, calls } = makeHost()
  await pair(host)
  const { result } = await say(host, '执行我')
  const report = await host.runWorkerOnce()
  const task = host.stores.tasks.getTask(result.foreground.taskId)
  const receipts = host.stores.tasks.listReceipts(task.id)
  const verified = host.stores.tasks.listEvents(task.id).find((event) => event.type === 'task.verified')
  host.close()
  return report.outcome === 'succeeded'
    && calls.length === 1
    && task.status === 'succeeded'
    && task.leaseOwner === null
    && receipts.length === 1
    && receipts[0].deliveredAt === null
    && verified?.payload.overall === 'no-assertions'
})

await check('worker options: dailyTokenBudget reaches the worker and blocks the claim', async () => {
  const dbPath = join(dir, 'gate-budget.sqlite')
  const { host } = makeHost({
    options: {
      dbPath,
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: 'R1' }),
      worker: { dailyTokenBudget: 1 },
    },
  })
  await pair(host)
  const { result } = await say(host, '执行我')
  // Today already used more than the configured budget.
  host.stores.tasks.recordUsage(
    result.foreground.taskId,
    { inputTokens: 10, outputTokens: 10, costUsd: 0 },
    CLOCK,
  )
  const report = await host.runWorkerOnce()
  const task = host.stores.tasks.getTask(result.foreground.taskId)
  host.close()
  assert(report.outcome === 'skipped' && report.skipped === 'budget' && task.status === 'queued',
    `unexpected: ${JSON.stringify({ report, status: task.status })}`)
  return true
})

await check('pump announces the receipt and the transport ack closes the loop (#3)', async () => {
  const { host, transport } = makeHost()
  await pair(host)
  const { result } = await say(host, '给我回执')
  await host.runWorkerOnce()
  const pumped = await host.pump()
  const taskId = result.foreground.taskId
  const receipts = host.stores.tasks.listReceipts(taskId)
  const outbox = host.stores.gateway.listOutbox().filter((item) => item.taskId === taskId)
  const delivered = transport.sent.find((item) => item.topic === 'task.receipt')
  host.close()
  return pumped.receipts.enqueued === 1
    // 两条：建任务时的即时 ack + 终态回执
    && pumped.dispatch?.sent === 2
    && outbox.length === 1
    && outbox[0].topic === 'task.receipt'
    && outbox[0].status === 'sent'
    && transport.sent.some((item) => item.topic === 'say')
    && delivered !== undefined
    && receipts[0].deliveredAt !== null
    && receipts[0].externalMsgId === delivered.externalMsgId
})

// ---- #10 回执锚点：回复机器人回执回到原任务 -------------------------------------------

await check('a delivered receipt becomes an anchor subscription on the task thread', async () => {
  const { host, transport } = makeHost()
  await pair(host)
  const { result } = await say(host, '锚点测试')
  await host.runWorkerOnce()
  await host.pump()
  const taskId = result.foreground.taskId
  const receipt = transport.sent.find((item) => item.topic === 'task.receipt')
  const threadId = host.stores.tasks.listTaskThreads({ taskId })[0].threadId
  const anchors = host.stores.tasks.listTaskThreads({ threadId })
    .filter((binding) => binding.relation === 'anchor')
  host.close()
  return receipt !== undefined
    && anchors.length === 1
    && anchors[0].taskId === taskId
    && anchors[0].anchorMsgId === receipt.externalMsgId
})

// L3: the row is marked `sent` before `onSent` runs, so a crash (or a throwing
// hook) must be repaired from that row's message id on the next pump.
await check('L3: a lost settle hook is repaired on the next pump (receipt + anchor)', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '崩溃恢复')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  const receipt = host.stores.tasks.listReceipts(taskId)[0]
  const threadId = host.stores.tasks.listTaskThreads({ taskId })[0].threadId
  // Simulate: delivered, then the process died before `onSent` settled it.
  const row = host.stores.gateway.enqueueOutbox({
    topic: 'task.receipt',
    payload: { receiptId: receipt.id, taskId, round: receipt.round, summary: receipt.summary },
    taskId,
    threadId,
    dedupeKey: `task-receipt:${receipt.id}`,
  })
  host.stores.gateway.markOutboxSent(row.id, 'ext-crash')
  const pumped = await host.pump()
  const after = host.stores.tasks.listReceipts(taskId)[0]
  const anchorsAfter = host.stores.tasks.listTaskThreads({ threadId })
    .filter((binding) => binding.relation === 'anchor')
  await host.pump()
  const anchorsReplayed = host.stores.tasks.listTaskThreads({ threadId })
    .filter((binding) => binding.relation === 'anchor')
  host.close()
  return pumped.receipts.recovered === 1
    && after.deliveredAt !== null
    && after.externalMsgId === 'ext-crash'
    && anchorsAfter.length === 1
    && anchorsAfter[0].anchorMsgId === 'ext-crash'
    && anchorsReplayed.length === 1
})

await check('L3: an exhausted receipt row is reported as stuck by the host pump', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '卡住的回执')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  const receipt = host.stores.tasks.listReceipts(taskId)[0]
  const threadId = host.stores.tasks.listTaskThreads({ taskId })[0].threadId
  const row = host.stores.gateway.enqueueOutbox({
    topic: 'task.receipt',
    payload: { receiptId: receipt.id, taskId, round: receipt.round, summary: receipt.summary },
    taskId,
    threadId,
    dedupeKey: `task-receipt:${receipt.id}`,
  })
  host.stores.gateway.markOutboxFailed(row.id, { error: 'boom', retryable: false })
  const pumped = await host.pump()
  const after = host.stores.tasks.listReceipts(taskId)[0]
  host.close()
  return pumped.receipts.stuck === 1
    && pumped.receipts.recovered === 0
    && after.deliveredAt === null
})

await check('replying in place to the live task message resolves by anchor (#10 live path)', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '原任务')
  const taskId = first.result.foreground.taskId
  const reply = await say(host, '追问一句', { replyToMsgId: first.msgId })
  const inputs = host.stores.tasks.pendingInputs(taskId)
  const task = host.stores.tasks.getTask(taskId)
  host.close()
  return reply.result.result.followUp?.matchedBy === 'anchor'
    && reply.result.result.target.kind === 'task'
    && reply.result.result.target.taskId === taskId
    && reply.result.result.relay?.enqueued === true
    && inputs.length === 0
    && task.intent.includes('追问一句')
})

// ---- AR37：已结束任务的锚点回复必须先过复验 ------------------------------------------

await check('wake 拒绝时由前台接住：不单独发「无权唤醒」提示，直接建新任务', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '跑完就结束')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  const reply = await say(host, '再补一句', { replyToMsgId: receiptMsgId })
  const task = host.stores.tasks.getTask(taskId)
  const texts = host.stores.gateway.listOutbox()
    .map((item) => item.payload.text)
    .filter((text) => typeof text === 'string')
  host.close()
  return receiptMsgId !== null
    && reply.result.result.wake !== null
    && reply.result.result.wake.granted === false
    && reply.result.result.wake.reason === 'no-grant-store'
    && reply.result.result.wake.woken === false
    && reply.result.result.target.kind === 'orchestrator'
    && reply.result.foreground.action === 'task-created'
    && reply.result.foreground.taskId !== taskId
    && !texts.some((text) => text.includes('无权继续'))
    && texts.some((text) => text.includes('已开始处理'))
    && task.status === 'succeeded'
})

await check('a new message in a thread with one finished task does not attempt a wake', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '第一件事')
  const firstId = first.result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const second = await say(host, '第二件事：新任务')
  const texts = host.stores.gateway.listOutbox()
    .map((item) => item.payload.text)
    .filter((text) => typeof text === 'string')
  host.close()
  // 2026-11-27：单条已结束任务的线程里，每条新消息都先回「无权继续任务 X」。
  return second.result.foreground.action === 'task-created'
    && second.result.foreground.taskId !== firstId
    && (second.result.result.wake === undefined || second.result.result.wake === null)
    && second.result.result.followUp?.taskId === null
    && !texts.some((text) => text.includes('继续任务') || text.includes('继续授权'))
})

await check('a not-found wake denial says "no grant" instead of "not allowed"', async () => {
  const grants = createGrantStore(join(dir, 'grants-not-found.sqlite'), { now })
  const { host } = makeHost({ options: { grants } })
  await pair(host)
  const first = await say(host, '跑完就结束')
  const taskId = first.result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  // 空消息由规则前台回一句提示（不建任务），这样延迟的唤醒回执才会真正发出。
  const reply = await say(host, '', { replyToMsgId: receiptMsgId })
  const texts = host.stores.gateway.listOutbox()
    .map((item) => item.payload.text)
    .filter((text) => typeof text === 'string')
  host.close()
  return reply.result.result.wake !== null
    && reply.result.result.wake.granted === false
    && reply.result.result.wake.reason === 'not-found'
    && reply.result.foreground.action === 'reply'
    && texts.some((text) => text.includes('没有可用的继续授权'))
    && !texts.some((text) => text.includes('无权继续'))
})

await check('a granted actor wakes the finished task into round 2 and queues the reply', async () => {
  const grants = createGrantStore(join(dir, 'grants.sqlite'), { now })
  const { host } = makeHost({ options: { grants } })
  const { actor } = await pair(host)
  const { result } = await say(host, '第一轮')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  grants.create({ actorId: actor.id, scope: { actions: ['task.wake'] }, kind: 'forever' })
  const reply = await say(host, '开始第二轮', { replyToMsgId: receiptMsgId })
  const task = host.stores.tasks.getTask(taskId)
  const inputs = host.stores.tasks.pendingInputs(taskId)
  const wakeAck = host.stores.gateway.listOutbox()
    .map((item) => item.payload.text)
    .find((text) => typeof text === 'string' && text.includes('已重新开始')) ?? ''
  host.close()
  grants.close()
  return reply.result.result.wake?.granted === true
    && reply.result.result.wake.woken === true
    && reply.result.result.wake.round === 2
    && wakeAck.includes('第 2 轮')
    && task.status === 'queued'
    && task.round === 2
    && reply.result.result.target.taskId === taskId
    && inputs.length === 0
    && task.intent.includes('开始第二轮')
})

await check('policy version drift blocks the wake and sends the reply back to the foreground', async () => {
  const grants = createGrantStore(join(dir, 'grants-drift.sqlite'), { now })
  const { host } = makeHost({ options: { grants, policyVersion: 2 } })
  const { actor } = await pair(host)
  const { result } = await say(host, '第一轮')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  grants.create({
    actorId: actor.id,
    scope: { actions: ['task.wake'] },
    kind: 'forever',
    policyVersion: 1,
  })
  const reply = await say(host, '版本漂移后不该唤醒', { replyToMsgId: receiptMsgId })
  const task = host.stores.tasks.getTask(taskId)
  const inputs = host.stores.tasks.pendingInputs(taskId)
  host.close()
  grants.close()
  return reply.result.result.wake?.granted === false
    && reply.result.result.wake?.reason === 'policy-version-mismatch'
    && reply.result.result.wake?.woken === false
    && reply.result.result.target.kind === 'orchestrator'
    && task.status === 'succeeded'
    && task.round === 1
    && inputs.length === 0
})

await check('an unversioned grant cannot wake under a versioned policy', async () => {
  const grants = createGrantStore(join(dir, 'grants-unversioned.sqlite'), { now })
  const { host } = makeHost({ options: { grants, policyVersion: 3 } })
  const { actor } = await pair(host)
  const { result } = await say(host, '第一轮')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  grants.create({ actorId: actor.id, scope: { actions: ['task.wake'] }, kind: 'forever' })
  const reply = await say(host, '没有版本号的授权不该唤醒', { replyToMsgId: receiptMsgId })
  const task = host.stores.tasks.getTask(taskId)
  const inputs = host.stores.tasks.pendingInputs(taskId)
  host.close()
  grants.close()
  return reply.result.result.wake?.granted === false
    && reply.result.result.wake?.reason === 'policy-version-mismatch'
    && reply.result.result.target.kind === 'orchestrator'
    && task.status === 'succeeded'
    && inputs.length === 0
})

// ---- 控制命令 ------------------------------------------------------------------------

await check('stop cancels the live task; the receipt is the only answer', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '会被停掉')
  const taskId = result.foreground.taskId
  const ctlMsgId = uniqueMsg('ctl')
  const stop = await host.ingest({
    channelId: CHANNEL,
    msgId: ctlMsgId,
    externalUserId: 'ou_owner',
    content: { control: 'stop' },
    chatId: CHAT,
  })
  const task = host.stores.tasks.getTask(taskId)
  const receipts = host.stores.tasks.listReceipts(taskId)
  const acks = () => host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'say' && typeof item.payload.text === 'string'
      && item.payload.text.includes('已停止任务'))
  const firstCount = acks().length
  await host.ingest({
    channelId: CHANNEL,
    msgId: ctlMsgId,
    externalUserId: 'ou_owner',
    content: { control: 'stop' },
    chatId: CHAT,
  })
  const secondCount = acks().length
  await host.pump()
  const receiptsOut = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'task.receipt' && item.taskId === taskId)
  const ref = task?.taskRef ?? taskId.slice(0, 8)
  host.close()
  return stop.result.target.kind === 'control'
    && stop.result.control?.executed === true
    && stop.result.control.action === 'cancel'
    && task.status === 'cancelled'
    && receipts.length === 1
    // 一条指令只回一条：终态回执负责回答，控制 ack 不再重复（2026-11-27 双气泡）。
    && firstCount === 0
    && secondCount === 0
    && receiptsOut.length === 1
    && receiptsOut[0].payload.text.includes(ref)
    && receiptsOut[0].payload.text.includes('已取消')
    && receiptsOut[0].payload.text.includes('已按你的指令停止')
})

await check('control cancel aborts the running attempt before transitioning', () => {
  const dbPath = join(dir, 'control-cancel.sqlite')
  const tasks = createTaskStore(dbPath)
  const task = tasks.createTask({ intent: '会被停掉', riskLevel: 'R1' })
  tasks.claimTask({ owner: 'worker-A', leaseMs: 60_000, now: new Date() })
  const seen = []
  const ports = createHostPorts({
    tasks,
    now: () => new Date(),
    cancelRunning: (taskId) => {
      seen.push('cancelRunning')
      seen.push(`status:${tasks.getTask(taskId)?.status}`)
      return true
    },
  })
  const result = ports.control.control({ taskId: task.id, action: 'cancel' })
  const row = tasks.getTask(task.id)
  tasks.close()
  return seen[0] === 'cancelRunning'
    && seen[1] === 'status:running'
    && result.status === 'cancelled'
    && row.status === 'cancelled'
})

// docs/16 §12.273 (F15)：停止不只是翻状态——被杀掉的尝试写过的文件必须回滚，
// 回执里要写清工作区留下了什么（2026-12-22 实测：停掉的任务把测试跑成了红的）。
await check('F15: stopping a task rolls back the killed attempt and says so', () => {
  const dbPath = join(dir, 'control-cancel-rollback.sqlite')
  const tasks = createTaskStore(dbPath)
  const task = tasks.createTask({ intent: '会留下半成品', riskLevel: 'R1' })
  tasks.claimTask({ owner: 'worker-A', leaseMs: 60_000, now: new Date() })
  const checkpoint = tasks.beginCheckpoint({ taskId: task.id, label: 'attempt-1' })
  const calls = []
  const ports = createHostPorts({
    tasks,
    now: () => new Date(),
    cancelRunning: () => true,
    rollback: {
      rollback(input) {
        calls.push(input)
        return [{ path: 'test.ts', state: 'present' }]
      },
    },
  })
  ports.control.control({ taskId: task.id, action: 'cancel' })
  const receipts = tasks.listReceipts(task.id)
  const events = tasks.listEvents(task.id).filter((event) => event.type === 'task.auto_rollback')
  tasks.close()
  return calls.length === 1
    && calls[0].checkpointId === checkpoint.id
    && receipts.length === 1
    && receipts[0].summary.includes('工作区：已回滚本次尝试写入的 1 个文件')
    && events.length === 1
})

// T-F1 回归固化（2026-12-21）：宿主交给前台的 `cancelRunning` 必须真能中止 attempt。
// 前台侧只有 `TaskPort.cancel`；如果工厂没把 worker 句柄接进端口，行会停在 cancelled
// 而子进程照跑（单 worker 下后续任务全排队）。这里用一个只在 abort 时才 resolve 的
// 执行器：若中止没发生，runWorkerOnce 会一直挂着，用例超时失败。
await check('front-desk port cancel aborts the attempt through the factory handle', async () => {
  let aborted = false
  let started = () => {}
  const startedP = new Promise((resolve) => { started = resolve })
  const executor = (task, hooks) => new Promise((resolve) => {
    started()
    hooks.signal.addEventListener('abort', () => {
      aborted = true
      resolve({ status: 'cancelled', summary: 'aborted by owner' })
    }, { once: true })
  })
  let port = null
  const { host } = makeHost({
    executor,
    options: {
      foregroundFactory: ({ tasks, cancelRunning }) => {
        port = createFrontDeskTaskPort(tasks, { onCancel: cancelRunning })
        return async () => ({ action: 'none', reason: 'not-used' })
      },
    },
  })
  const task = host.stores.tasks.createTask({ intent: '跑一个很久的任务', riskLevel: 'R1' })
  let settled = false
  const run = host.runWorkerOnce().then(() => { settled = true })
  await startedP
  const before = host.stores.tasks.getTask(task.id)?.status
  port.cancel({ taskId: task.id, reason: 'cancelled by owner' })
  await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 1_000))])
  const after = host.stores.tasks.getTask(task.id)
  host.close()
  return before === 'running' && aborted && settled && after.status === 'cancelled'
})

await check('rollback without a checkpoint port fails loudly instead of pretending', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '回滚我')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  const rollback = await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('ctl'),
    externalUserId: 'ou_owner',
    content: { control: 'rollback' },
    chatId: CHAT,
  })
  const inbox = host.stores.gateway.getInbox(rollback.result.inbox.id)
  host.close()
  return rollback.result.target.kind === 'control'
    && rollback.result.target.command === 'rollback'
    && rollback.result.target.taskId === taskId
    && rollback.result.control === null
    && rollback.error === null
    && rollback.result.error === 'control-unavailable'
    && inbox.status === 'failed'
    && inbox.errorCode === 'control-unavailable'
})

await check('status answers with the live status and the next action', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '先暂停再问状态')
  const taskId = result.foreground.taskId
  const claimed = host.stores.tasks.claimTask({ owner: 'test-worker', leaseMs: 60_000, now: new Date() })
  if (claimed === null || claimed.id !== taskId) throw new Error('could not claim the test task')
  host.stores.tasks.transition(taskId, { to: 'paused', reason: 'test-pause' })
  await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('ctl'),
    externalUserId: 'ou_owner',
    content: { control: 'status' },
    chatId: CHAT,
  })
  const task = host.stores.tasks.getTask(taskId)
  const ack = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'say')
    .map((item) => item.payload.text)
    .find((text) => typeof text === 'string' && text.includes('当前状态')) ?? ''
  const ref = task?.taskRef ?? taskId.slice(0, 8)
  host.close()
  return ack.includes(ref)
    && ack.includes('当前状态：已暂停')
    && ack.includes(`继续 ${ref}`)
})

await check('stopping a finished task says why it cannot, instead of silence', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '已经跑完的任务')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('ctl'),
    externalUserId: 'ou_owner',
    content: { control: 'stop' },
    chatId: CHAT,
  })
  const ack = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'say')
    .map((item) => item.payload.text)
    .find((text) => typeof text === 'string' && text.includes('不能停止')) ?? ''
  host.close()
  return ack.includes('已完成')
})

await check('a control command without a task asks for the task number', async () => {
  const { host } = makeHost()
  await pair(host)
  const stop = await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('ctl'),
    externalUserId: 'ou_owner',
    content: { control: 'stop' },
    chatId: CHAT,
  })
  const ack = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'say')
    .map((item) => item.payload.text)
    .find((text) => typeof text === 'string' && text.includes('任务号')) ?? ''
  host.close()
  return stop.result.target.kind === 'control'
    && ack.includes('停止 abc123')
})

await check('rollback without a checkpoint port still answers the owner', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '回滚但它没有端口')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.ingest({
    channelId: CHANNEL,
    msgId: uniqueMsg('ctl'),
    externalUserId: 'ou_owner',
    content: { control: 'rollback' },
    chatId: CHAT,
  })
  const ack = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'say')
    .map((item) => item.payload.text)
    .find((text) => typeof text === 'string' && text.includes('控制通道不可用')) ?? ''
  host.close()
  return ack.includes('回滚命令未执行')
})


// ---- AR13：前台失败必须大声失败 ------------------------------------------------------

await check('a throwing foreground marks the inbox failed with a route decision', async () => {
  const { host } = makeHost({
    options: { foreground: () => { throw new Error('foreground exploded') } },
  })
  await pair(host)
  const { result } = await say(host, '让前台炸掉')
  const inbox = host.stores.gateway.getInbox(result.result.inbox.id)
  const decisions = host.stores.gateway.listRouteDecisions({ triggerId: result.result.inbox.id })
  const tasks = host.stores.tasks.listTasks()
  host.close()
  return result.error === 'foreground-unavailable'
    && result.foreground === null
    && inbox.status === 'failed'
    && inbox.errorCode === 'foreground-unavailable'
    && decisions.some((decision) => decision.reason.includes('foreground failed'))
    && tasks.length === 0
})

// ---- Slice CD (P1-3)：发言证据进入审计与出站 -----------------------------------------

await check('CD: a reply carries evidenceRefs into route_decisions and the outbox payload', async () => {
  const evidenceRefs = ['file:/tmp/a.log', 'http:127.0.0.1:8080']
  const { host } = makeHost({
    options: {
      foreground: (input) => ({
        action: 'reply',
        text: '已核验磁盘占用',
        threadId: input.result.thread.id,
        evidenceRefs,
      }),
    },
  })
  await pair(host)
  const { result } = await say(host, '磁盘怎么样')
  const decisions = host.stores.gateway.listRouteDecisions({ triggerId: result.result.inbox.id })
  const sayRow = host.stores.gateway
    .listOutbox({ status: 'pending' })
    .find((item) => item.topic === 'say' && item.payload.text === '已核验磁盘占用')
  host.close()
  return decisions.length === 1
    && decisions[0].reason === 'decision:reply'
    && decisions[0].evidenceRefs.join(',') === evidenceRefs.join(',')
    && sayRow !== undefined
    && Array.isArray(sayRow.payload.evidenceRefs)
    && sayRow.payload.evidenceRefs.join(',') === evidenceRefs.join(',')
})

await check('A1: a foreground outcome promptVersion lands in route_decisions', async () => {
  const promptVersion = 'frontdesk.decision@1:0123456789ab'
  const { host } = makeHost({
    options: {
      foreground: (input) => ({
        action: 'reply',
        text: '好的',
        threadId: input.result.thread.id,
        promptVersion,
        note: 'decision:answer',
      }),
    },
  })
  await pair(host)
  const { result } = await say(host, '在吗')
  const decisions = host.stores.gateway.listRouteDecisions({ triggerId: result.result.inbox.id })
  host.close()
  return decisions.length === 1 && decisions[0].promptVersion === promptVersion
})

await check('CE: a turn that does nothing still records one disposition', async () => {
  const { host } = makeHost({
    options: { foreground: () => ({ action: 'none', reason: 'no-action' }) },
  })
  await pair(host)
  const { result } = await say(host, '随便看看')
  const decisions = host.stores.gateway.listRouteDecisions({ triggerId: result.result.inbox.id })
  host.close()
  return decisions.length === 1
    && decisions[0].action === 'ignore'
    && decisions[0].reason === 'ignored:no-action'
})

// ---- G2：Verifier 闸收紧后的两条终态 -------------------------------------------------

await check('a failing assertion turns an executor success into a failed task', async () => {
  const { host } = makeHost()
  await pair(host)
  const { result } = await say(host, '我会失败')
  const taskId = result.foreground.taskId
  for (const prepared of prepareAssertions([{ kind: 'file_exists', path: join(dir, 'never.txt') }])) {
    host.stores.tasks.addAssertion(taskId, prepared)
  }
  const report = await host.runWorkerOnce()
  const task = host.stores.tasks.getTask(taskId)
  const receipt = host.stores.tasks.listReceipts(taskId)[0]
  host.close()
  return report.outcome === 'failed'
    && task.status === 'failed'
    && receipt.summary.includes('assertion')
})

await check('R3 without a snapshot port is refused before the executor runs', async () => {
  const { host, calls } = makeHost()
  const task = host.stores.tasks.createTask({ intent: '需要快照', riskLevel: 'R3' })
  const report = await host.runWorkerOnce()
  const row = host.stores.tasks.getTask(task.id)
  host.close()
  return report.skipped === 'snapshot-refused'
    && report.outcome === 'failed'
    && row.status === 'failed'
    && calls.length === 0
})

// ---- 非文本消息：前台回复而不是丢消息 ------------------------------------------------

await check('a non-text message gets a reply instead of being dropped', async () => {
  const { host, transport } = makeHost()
  await pair(host)
  const { result } = await say(host, null, { content: { file_key: 'fk_1' } })
  const outbox = host.stores.gateway.listOutbox({ status: 'pending' })
  await host.pump()
  const sent = transport.sent.find((item) => item.topic === 'say')
  host.close()
  return result.foreground?.action === 'reply'
    && outbox.length === 1
    && outbox[0].topic === 'say'
    && sent !== undefined
    && typeof sent.payload.text === 'string'
    && sent.payload.text.length > 0
})

// ---- 切片 G：审批卡片闭环（发卡 → 点按钮 → ③ 决策 → patch 卡片） -----------------------

/** Same database file as the host: `schema_migrations(module)` keeps them apart. */
function makeApprovalHost(suffix) {
  const dbPath = join(dir, `approval-${suffix}.sqlite`)
  const approvals = createApprovalStore(dbPath)
  const made = makeHost({ options: { dbPath, approvals } })
  return { ...made, approvals }
}

async function clickCard(host, { approvalId, decision, nonce, msgId }) {
  return host.ingest({
    channelId: CHANNEL,
    msgId: msgId ?? uniqueMsg('card'),
    externalUserId: 'ou_owner',
    kind: 'card_action',
    content: { approval_id: approvalId, decision, nonce },
    chatId: CHAT,
  })
}

await check('审批 1: requestApproval posts a card, and R3 needs two explicit clicks', async () => {
  const { host, transport, approvals } = makeApprovalHost('closed')
  await pair(host)
  const said = await say(host, '帮我重启 nginx')
  const threadId = said.result.result.thread.id

  const issued = host.requestApproval({
    level: 'R3',
    summary: '重启 nginx',
    impact: { host: 'web-1' },
    threadId,
    chatId: CHAT,
    channelId: CHANNEL,
  })

  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')
  const stored = approvals.get(issued.approvalId)
  const cardRecorded = stored?.externalMsgId === card?.externalMsgId

  // Slice S-G: a planned approval carries the accepted range baseline and the
  // explore mode, so the card can show the plan instead of only the intent.
  const planned = host.requestApproval({
    level: 'R2',
    summary: '做一个自动整理邮件的小工具',
    impact: { taskId: 't_plan' },
    plan: ['读取最近 7 天邮件', '按发件人归类', '输出待办清单'],
    mode: 'explore',
    threadId,
    chatId: CHAT,
    channelId: CHANNEL,
  })
  await host.pump()
  const plannedCard = transport.sent.find(
    (item) => item.topic === 'approval.card' && item.payload.approvalId === planned.approvalId,
  )
  const planRendered = plannedCard?.payload.plan?.length === 3
    && plannedCard.payload.plan[1] === '按发件人归类'
    && plannedCard.payload.mode === 'explore'

  // First click: recorded, not decided. No decision patch is sent.
  const first = await clickCard(host, {
    approvalId: issued.approvalId,
    decision: 'approve',
    nonce: card.payload.nonce,
  })
  const staged = approvals.get(issued.approvalId)
  const confirmRows = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.confirm' && item.payload.approvalId === issued.approvalId)
  const settledEarly = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.update' && item.payload.approvalId === issued.approvalId)

  await host.pump()
  const confirmCard = transport.sent.find((item) => item.topic === 'approval.confirm')

  // Second click: the dedicated `confirm` decision settles it.
  const second = await clickCard(host, {
    approvalId: issued.approvalId,
    decision: 'confirm',
    nonce: card.payload.nonce,
  })
  const decided = approvals.get(issued.approvalId)
  const pending = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.update' && item.payload.approvalId === issued.approvalId)

  await host.pump()
  const patched = transport.sent.find((item) => item.topic === 'approval.update')
  host.close()

  return card !== undefined
    && card.payload.kind === 'approval_card'
    && card.payload.approvalId === issued.approvalId
    && typeof card.payload.nonce === 'string' && card.payload.nonce.length > 0
    && stored !== null
    && cardRecorded
    && first.result.inbox.status === 'done'
    && first.result.approval.ok === false
    && first.result.approval.code === 'confirm-required'
    && staged.status === 'pending'
    && staged.confirmStage === 1
    && staged.nonceConsumedAt === null
    && settledEarly.length === 0
    && confirmRows.length === 1
    && confirmRows[0].payload.kind === 'approval_confirm'
    && confirmRows[0].payload.nonce === card.payload.nonce
    && confirmRows[0].payload.externalMsgId === card.externalMsgId
    && confirmCard !== undefined
    && second.result.approval.ok === true
    && decided.status === 'approved'
    && decided.nonceConsumedAt !== null
    && decided.decidedBy !== null
    && pending.length === 1
    && pending[0].payload.kind === 'approval_result'
    && pending[0].payload.externalMsgId === card.externalMsgId
    && patched !== undefined
    && patched.externalMsgId === card.externalMsgId
    && planRendered
})

await check('审批 2: a second click is refused and never issues a second patch', async () => {
  const { host, transport, approvals } = makeApprovalHost('repeat')
  await pair(host)
  const said = await say(host, '再重启一次')
  const issued = host.requestApproval({
    level: 'R2',
    summary: '重启 nginx',
    threadId: said.result.result.thread.id,
    chatId: CHAT,
    channelId: CHANNEL,
  })
  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')

  const first = await clickCard(host, {
    approvalId: issued.approvalId,
    decision: 'reject',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('card_first'),
  })
  const second = await clickCard(host, {
    approvalId: issued.approvalId,
    decision: 'reject',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('card_second'),
  })
  const rows = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.update' && item.payload.approvalId === issued.approvalId)
  await host.pump()
  const patches = transport.sent.filter((item) => item.topic === 'approval.update')
  const decisions = host.stores.gateway.listRouteDecisions({ triggerId: second.result.inbox.id })
  host.close()

  return first.result.approval.ok === true
    && second.result.inbox.status === 'failed'
    && second.result.approval.ok === false
    && second.result.approval.code !== 'ok'
    && approvals.get(issued.approvalId).status === 'rejected'
    && rows.length === 1
    && patches.length === 1
    && decisions.length === 1
    && decisions[0].action === 'answer'
})

await check('审批 3: without an approval store, issuing a card refuses loudly (AR13)', async () => {
  const { host, transport } = makeHost()
  await pair(host)
  const said = await say(host, '帮我重启 nginx')
  let thrown = null
  try {
    host.requestApproval({ level: 'R3', summary: 'x', threadId: said.result.result.thread.id })
  } catch (error) {
    thrown = error
  }
  await host.pump()
  const outcomes = transport.sent.filter((item) => item.topic === 'approval.card')
  host.close()
  return thrown instanceof Error
    && thrown.message.includes('approval-unavailable')
    && outcomes.length === 0
})

// ---- 切片 I：审批闸（R2/R3 创建即挂起 → 批准后执行 / 拒绝则暂停） -----------------------

/** Same DB file for host + ③; the rule foreground is pinned to `risk`. */
function makeGatedHost(suffix, { risk = 'R2', withApprovals = true } = {}) {
  const dbPath = join(dir, `gate-${suffix}.sqlite`)
  const approvals = withApprovals ? createApprovalStore(dbPath) : null
  const made = makeHost({
    options: {
      dbPath,
      ...approvals === null ? {} : { approvals },
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: risk }),
    },
  })
  return { ...made, approvals }
}

await check('审批 4: an R2 task is held for approval, carded, and never runs before the click', async () => {
  const { host, transport, calls } = makeGatedHost('hold')
  await pair(host)
  const said = await say(host, '重启 nginx')
  const taskId = said.result.foreground.taskId
  const report = await host.runWorkerOnce()
  const row = host.stores.tasks.getTask(taskId)
  const card = host.stores.gateway.listOutbox().find((item) => item.topic === 'approval.card')
  const ack = host.stores.gateway.listOutbox()
    .find((item) => item.topic === 'say' && String(item.payload.text).includes('确认卡片'))
  const held = host.stores.tasks.listEvents(taskId).find((item) => item.type === 'task.waiting_approval')
  host.close()

  return row.status === 'waiting_approval'
    && report.outcome === 'skipped'
    && calls.length === 0
    && transport.sent.length === 0
    && card !== undefined
    && card.payload.level === 'R2'
    && card.payload.summary === '重启 nginx'
    && card.payload.impact.taskId === taskId
    && ack !== undefined
    && held?.payload.from === 'queued'
})

await check('审批 5: approving re-queues the task and the next worker tick executes it', async () => {
  const { host, transport, calls } = makeGatedHost('approve')
  await pair(host)
  const said = await say(host, '重启 nginx')
  const taskId = said.result.foreground.taskId
  // R2 completion needs executable criteria (17 §8.4).
  const marker = join(dir, 'gate-marker.txt')
  writeFileSync(marker, 'ok')
  for (const prepared of prepareAssertions([{ kind: 'file_exists', path: marker }])) {
    host.stores.tasks.addAssertion(taskId, prepared)
  }

  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')
  const click = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'approve',
    nonce: card.payload.nonce,
  })
  const queued = host.stores.tasks.getTask(taskId)
  const report = await host.runWorkerOnce()
  const done = host.stores.tasks.getTask(taskId)
  const resumes = host.stores.tasks.listEvents(taskId).filter((item) => item.type === 'task.resumed')
  host.close()

  return click.result.approval.ok === true
    && click.result.approval.taskId === taskId
    && click.result.approval.taskStatus === 'queued'
    && queued.status === 'queued'
    && report.taskId === taskId
    && done.status === 'succeeded'
    && calls.length === 1
    && resumes.length === 1
    && resumes[0].payload.approvalId === card.payload.approvalId
})

await check('审批 6: rejecting leaves the task paused and the worker never runs it', async () => {
  const { host, transport, calls } = makeGatedHost('reject')
  await pair(host)
  const said = await say(host, '重启 nginx')
  const taskId = said.result.foreground.taskId
  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')
  const click = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'reject',
    nonce: card.payload.nonce,
  })
  const report = await host.runWorkerOnce()
  const row = host.stores.tasks.getTask(taskId)
  const paused = host.stores.tasks.listEvents(taskId).filter((item) => item.type === 'task.paused').pop()
  host.close()

  return click.result.approval.ok === true
    && click.result.approval.taskId === taskId
    && click.result.approval.taskStatus === 'paused'
    && row.status === 'paused'
    && report.outcome === 'skipped'
    && calls.length === 0
    && paused?.payload.reason === 'approval-rejected'
})

await check('审批 7: a second approve click never resumes the task twice', async () => {
  const { host, transport, calls } = makeGatedHost('double')
  await pair(host)
  const said = await say(host, '重启 nginx')
  const taskId = said.result.foreground.taskId
  // R2 completion needs executable criteria (17 §8.4).
  const marker = join(dir, 'gate-double-marker.txt')
  writeFileSync(marker, 'ok')
  for (const prepared of prepareAssertions([{ kind: 'file_exists', path: marker }])) {
    host.stores.tasks.addAssertion(taskId, prepared)
  }
  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')

  const first = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'approve',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('card_first'),
  })
  const second = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'approve',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('card_second'),
  })
  await host.runWorkerOnce()
  const resumes = host.stores.tasks.listEvents(taskId).filter((item) => item.type === 'task.resumed')
  const row = host.stores.tasks.getTask(taskId)
  host.close()

  return first.result.approval.ok === true
    && second.result.approval.ok === false
    && resumes.length === 1
    && calls.length === 1
    && row.status === 'succeeded'
})

await check('审批 8: R1 keeps the autonomous path (no card, runs on the next tick)', async () => {
  const { host, transport, calls } = makeGatedHost('r1', { risk: 'R1' })
  await pair(host)
  const said = await say(host, '看看时间')
  const taskId = said.result.foreground.taskId
  const report = await host.runWorkerOnce()
  const row = host.stores.tasks.getTask(taskId)
  const card = host.stores.gateway.listOutbox().find((item) => item.topic === 'approval.card')
  host.close()

  return report.taskId === taskId
    && row.status === 'succeeded'
    && calls.length === 1
    && card === undefined
    && !transport.sent.some((item) => item.topic === 'approval.card')
})

await check('审批 9: without an approval store an R2 task is cancelled, never executed (AR13)', async () => {
  const { host, calls } = makeGatedHost('failclosed', { withApprovals: false })
  await pair(host)
  const said = await say(host, '重启 nginx')
  const taskId = said.result.foreground.taskId
  const row = host.stores.tasks.getTask(taskId)
  const receipts = host.stores.tasks.pendingReceipts()
  const report = await host.runWorkerOnce()
  const ack = host.stores.gateway.listOutbox()
    .find((item) => item.topic === 'say' && String(item.payload.text).includes('拒绝执行'))
  host.close()

  return row.status === 'cancelled'
    && receipts.length === 1
    && receipts[0].taskId === taskId
    && receipts[0].summary.includes('未挂载审批模块')
    && report.outcome === 'skipped'
    && calls.length === 0
    && ack !== undefined
})

// ---- 切片 CH (O1)：/expert 只对新任务生效 ---------------------------------------------

await check('O1: /expert dsh 建任务时剥离命令并写入 expert', async () => {
  const dbPath = join(dir, 'rule-expert.sqlite')
  const { host } = makeHost({
    options: {
      dbPath,
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: 'R1' }),
    },
  })
  await pair(host)
  const said = await say(host, '/expert dsh 把 X 修好')
  const task = host.stores.tasks.getTask(said.result.foreground.taskId)
  host.close()
  return said.result.foreground.action === 'task-created'
    && task.expert === 'dsh'
    && task.intent === '把 X 修好'
})

await check('O1: /expert without a body replies with the usage and creates no task', async () => {
  const dbPath = join(dir, 'rule-expert-usage.sqlite')
  const { host } = makeHost({
    options: {
      dbPath,
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: 'R1' }),
    },
  })
  await pair(host)
  const said = await say(host, '/expert dsh')
  const tasks = host.stores.tasks.listTasks()
  host.close()
  return said.result.foreground.action === 'reply'
    && said.result.foreground.text.includes('用法：/expert')
    && tasks.length === 0
})

// ---- 切片 K：确定性风险升级（R1 → R3）+ 模板断言（service_active） ----------------------

await check('审批 10: 「重启 demo 服务」被规则层升到 R3、带 unit_restarted + service_active，批准后执行并复验通过', async () => {
  const dbPath = join(dir, 'gate-escalate.sqlite')
  const approvals = createApprovalStore(dbPath)
  const { host, transport, calls } = makeHost({
    options: {
      dbPath,
      approvals,
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: 'R1' }),
      snapshot: { capture: async () => ({ snapshotId: 'snap-escalate' }) },
      worker: {
        verify: {
          cwd: dir,
          serviceStatus: async (unit) => (unit === 'dsh-wfxm-managed-demo.service' ? 'active' : 'unknown'),
          unitState: async (unit) => (unit === 'dsh-wfxm-managed-demo.service'
            ? { activeState: 'active', activeEnteredAtMs: Date.now() }
            : { activeState: 'unknown', activeEnteredAtMs: null }),
        },
      },
    },
  })
  await pair(host)
  const said = await say(host, '重启 demo 服务')
  const taskId = said.result.foreground.taskId
  const created = host.stores.tasks.getTask(taskId)
  const assertions = host.stores.tasks.listAssertions(taskId)
  const heldReport = await host.runWorkerOnce()
  const callsBeforeApproval = calls.length
  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')
  const staged = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'approve',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('escalate_first'),
  })
  const heldAfterFirst = host.stores.tasks.getTask(taskId)
  const heldCalls = calls.length
  const click = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'confirm',
    nonce: card.payload.nonce,
    msgId: uniqueMsg('escalate_confirm'),
  })
  const report = await host.runWorkerOnce()
  const done = host.stores.tasks.getTask(taskId)
  const snapshot = host.stores.tasks.listEvents(taskId).find((item) => item.type === 'task.snapshot')
  host.close()

  return said.result.foreground.note === 'risk-escalated:svc-start:dsh-wfxm-managed-demo.service'
    && created.riskLevel === 'R3'
    && created.status === 'waiting_approval'
    && assertions.length === 2
    && assertions[0].kind === 'unit_restarted'
    && assertions[1].kind === 'service_active'
    && assertions.every((item) => item.spec.unit === 'dsh-wfxm-managed-demo.service')
    && heldReport.outcome === 'skipped'
    && callsBeforeApproval === 0
    && card !== undefined
    && card.payload.level === 'R3'
    && staged.result.approval.code === 'confirm-required'
    && heldAfterFirst.status === 'waiting_approval'
    && heldCalls === 0
    && click.result.approval.ok === true
    && click.result.approval.taskStatus === 'queued'
    && report.outcome === 'succeeded'
    && done.status === 'succeeded'
    && calls.length === 1
    && snapshot !== undefined
})

// ---- 切片 L：看详情（只读） ----------------------------------------------------------

await check('审批 11: 看详情回显 intent / 风险 / 判据，且不消耗 nonce、不放行任务', async () => {
  const dbPath = join(dir, 'gate-details.sqlite')
  const approvals = createApprovalStore(dbPath)
  const { host, transport } = makeHost({
    options: {
      dbPath,
      approvals,
      foregroundFactory: ({ tasks }) => createRuleForeground({ tasks, defaultRiskLevel: 'R1' }),
      worker: {
        verify: {
          cwd: dir,
          serviceStatus: async (unit) => (unit === 'dsh-wfxm-managed-demo.service' ? 'active' : 'unknown'),
        },
      },
    },
  })
  await pair(host)
  const said = await say(host, '重启 demo 服务')
  const taskId = said.result.foreground.taskId
  const created = host.stores.tasks.getTask(taskId)

  await host.pump()
  const card = transport.sent.find((item) => item.topic === 'approval.card')
  const click = await clickCard(host, {
    approvalId: card.payload.approvalId,
    decision: 'details',
  })
  const rows = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.detail')
  const record = approvals.get(card.payload.approvalId)

  await host.pump()
  const sent = transport.sent.find((item) => item.topic === 'approval.detail')
  const after = host.stores.tasks.getTask(taskId)
  const report = await host.runWorkerOnce()
  host.close()

  return click.result.inbox.status === 'done'
    && click.result.approval === null
    && click.result.details.ok === true
    && click.result.details.detail.approvalId === card.payload.approvalId
    && click.result.details.detail.level === 'R3'
    && click.result.details.detail.summary.length > 0
    && click.result.details.detail.task.taskRef === created.taskRef
    && click.result.details.detail.task.intent === created.intent
    && click.result.details.detail.task.riskLevel === 'R3'
    && click.result.details.detail.task.assertions.length === 2
    && click.result.details.detail.task.assertions[0].kind === 'unit_restarted'
    && click.result.details.detail.task.assertions[1].kind === 'service_active'
    && click.result.details.detail.task.assertions.every(
      (item) => item.spec.unit === 'dsh-wfxm-managed-demo.service',
    )
    && rows.length === 1
    && rows[0].payload.kind === 'approval_detail'
    && sent !== undefined
    && sent.payload.approvalId === card.payload.approvalId
    && record.status === 'pending'
    && record.nonceConsumedAt === null
    && record.confirmStage === 0
    && after.status === 'waiting_approval'
    && report.outcome === 'skipped'
})

// ---- 审批过期清扫：不点按钮也必须释放任务，别把线程占死 ----------------------------

await check('审批 12: a never-clicked approval expires, fails its task and patches the card', async () => {
  // Real clock on both sides: the TTL is the one thing this test must let pass.
  const dbPath = join(dir, 'approval-expired.sqlite')
  const approvals = createApprovalStore(dbPath)
  const { host } = makeHost({ options: { dbPath, approvals, now: () => new Date() } })
  await pair(host)
  const said = await say(host, '帮我重启 nginx')
  const threadId = said.result.result.thread.id
  const taskId = said.result.foreground.taskId
  const beforeApproval = host.stores.tasks.getTask(taskId)
  if (beforeApproval?.status === 'queued') {
    host.stores.tasks.holdForApproval({ taskId, reason: 'risk:R3' })
  }

  const issued = host.requestApproval({
    level: 'R3',
    summary: '重启 nginx',
    impact: { unit: 'nginx.service' },
    taskId,
    threadId,
    chatId: CHAT,
    channelId: CHANNEL,
    ttlMs: 1_000,
  })
  await host.pump()
  const cardId = approvals.get(issued.approvalId)?.externalMsgId ?? null
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  const swept = await host.pump()

  const record = approvals.get(issued.approvalId)
  const task = host.stores.tasks.getTask(taskId)
  const receipts = host.stores.tasks.listReceipts(taskId)
  const updates = host.stores.gateway.listOutbox()
    .filter((item) => item.topic === 'approval.update' && item.payload.approvalId === issued.approvalId)
  const ref = task?.taskRef ?? taskId.slice(0, 8)
  const failedReceipt = receipts.find((item) => item.outcome === 'failed')
  const waitingReceipt = receipts.find((item) => item.outcome === 'waiting_approval')
  host.close()
  return swept.expired === 1
    && record?.status === 'expired'
    && task?.status === 'failed'
    && cardId !== null
    && updates.length === 1
    && updates[0].payload.decision === 'expired'
    && updates[0].payload.externalMsgId === cardId
    && updates[0].payload.text.includes(ref)
    && updates[0].payload.text.includes('未执行任何操作')
    && waitingReceipt !== undefined
    && failedReceipt?.summary === '审批在答复前过期，任务未执行'
})

// ---- 长任务可见（Slice R）：pump 按里程碑提醒，且只提醒一次 --------------------------

await check('pump delivers one task.progress notice, then dedupes on the next tick', async () => {
  let clock = new Date('2026-11-10T10:00:00.000Z')
  const { host, transport } = makeHost({ options: { now: () => new Date(clock) } })
  await pair(host)
  const { result } = await say(host, '部署演示服务')
  const taskId = result.foreground.taskId
  const task = host.stores.tasks.getTask(taskId)
  host.stores.tasks.claimTask({ owner: 'w1', leaseMs: 600_000, now: clock })
  clock = new Date(clock.getTime() + 2 * 60_000)
  const first = await host.pump()
  const second = await host.pump()
  const rows = host.stores.gateway.listOutbox().filter((row) => row.topic === 'task.progress')
  const delivered = transport.sent.filter((item) => item.topic === 'task.progress')
  host.close()
  return task !== null
    && first.progress?.enqueued === 1
    && second.progress?.enqueued === 0
    && second.progress?.skippedDuplicate === 1
    && rows.length === 1
    && delivered.length === 1
    && delivered[0].payload.taskRef === task.taskRef
    && /2 分钟/.test(delivered[0].payload.text)
})

await check('a task finished before the milestone never gets a progress notice', async () => {
  let clock = new Date('2026-11-10T10:00:00.000Z')
  const { host, transport } = makeHost({ options: { now: () => new Date(clock) } })
  await pair(host)
  const { result } = await say(host, '立即完成的任务')
  await host.runWorkerOnce()
  clock = new Date(clock.getTime() + 2 * 60_000)
  const pumped = await host.pump()
  const rows = host.stores.gateway.listOutbox().filter((row) => row.topic === 'task.progress')
  const delivered = transport.sent.filter((item) => item.topic === 'task.progress')
  const task = host.stores.tasks.getTask(result.foreground.taskId)
  host.close()
  return task.status === 'succeeded'
    && pumped.progress?.scanned === 0
    && rows.length === 0
    && delivered.length === 0
})

await check('a running task without a live thread is skipped and stays quiet', async () => {
  let clock = new Date('2026-11-10T10:00:00.000Z')
  const { host, transport } = makeHost({ options: { now: () => new Date(clock) } })
  const task = host.stores.tasks.createTask({ intent: '没有线程的任务', riskLevel: 'R1' })
  host.stores.tasks.claimTask({ owner: 'w2', leaseMs: 600_000, now: clock })
  clock = new Date(clock.getTime() + 2 * 60_000)
  const pumped = await host.pump()
  const rows = host.stores.gateway.listOutbox().filter((row) => row.topic === 'task.progress')
  const status = host.stores.tasks.getTask(task.id)?.status
  host.close()
  return status === 'running'
    && pumped.progress?.skippedNoThread === 1
    && pumped.progress?.enqueued === 0
    && rows.length === 0
    && transport.sent.filter((item) => item.topic === 'task.progress').length === 0
})

await check('watchdog pause aborts the live attempt before moving the row to paused', async () => {
  // Task events are stamped with wall time, so anchor the pinned clock ahead of
  // it and jump 16 minutes; silence is measured from the real `task.started`.
  let clock = new Date(Date.now() + 60_000)
  let started = null
  let statusAtAbort = null
  let hostRef = null
  const { host } = makeHost({
    options: {
      now: () => new Date(clock),
      progress: { stallMs: 15 * 60_000, pauseOnStall: true },
      executor: (task, hooks) => new Promise((resolve) => {
        started = task.id
        hooks.signal?.addEventListener('abort', () => {
          // The row must still be `running` here: abort is the first of the two
          // writes, so a paused row would mean the transition ran first.
          statusAtAbort = hostRef.stores.tasks.getTask(task.id)?.status ?? null
          resolve({ status: 'failed', failure: 'conflict', summary: 'aborted by watchdog' })
        }, { once: true })
      }),
    },
  })
  hostRef = host
  await pair(host)
  const { result } = await say(host, '一直不发事件的卡住任务')
  const taskId = result.foreground.taskId
  const running = host.runWorkerOnce()
  for (let i = 0; i < 200 && started === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  clock = new Date(clock.getTime() + 16 * 60_000)
  const pumped = await host.pump()
  const afterPump = host.stores.tasks.getTask(taskId)
  const report = await running
  host.close()
  return started === taskId
    && pumped.progress?.stalled.length === 1
    && statusAtAbort === 'running'
    && afterPump.status === 'paused'
    && report.outcome === 'skipped'
    && report.skipped === 'paused'
})

await check('a failed watchdog pause transition is logged and swallowed', async () => {
  let clock = new Date(Date.now() + 60_000)
  const warnings = []
  const { host } = makeHost({
    options: {
      now: () => new Date(clock),
      progress: { stallMs: 15 * 60_000, pauseOnStall: true },
      logger: { warn: (message) => warnings.push(message) },
    },
  })
  await pair(host)
  const { result } = await say(host, '检测后已经结束的任务')
  const taskId = result.foreground.taskId
  host.stores.tasks.claimTask({ owner: host.worker.owner, leaseMs: 600_000, now: clock })
  clock = new Date(clock.getTime() + 16 * 60_000)
  const original = host.stores.tasks.transition
  host.stores.tasks.transition = () => {
    throw new Error('task already finished')
  }
  let threw = false
  let pumped = null
  try {
    pumped = await host.pump()
  } catch {
    threw = true
  } finally {
    host.stores.tasks.transition = original
  }
  const status = host.stores.tasks.getTask(taskId)?.status
  const ok = !threw
    && pumped?.progress?.stalled.length === 1
    && status === 'running'
    && warnings.some((message) => /watchdog pause skipped/.test(message))
  host.close()
  return ok
})

// ---- Slice AO：补充指令打断重跑，而不是静默入库 ---------------------------------------

await check('a supplement steers the running task and acks the restart', async () => {
  const { host } = makeHost({
    options: {
      foregroundFactory: ({ tasks }) => (input) => {
        const threadId = input.result.thread?.id ?? null
        if (threadId === null) return { action: 'none', reason: 'no-thread' }
        const live = tasks.listTaskThreads({ threadId, liveOnly: true })
          .map((binding) => tasks.getTask(binding.taskId))
          .find((task) => task !== null && task.status === 'running')
        if (live === undefined || live === null) return { action: 'none', reason: 'no-live' }
        const queued = tasks.enqueueInput({ taskId: live.id, inboxId: input.result.inbox.id })
        return { action: 'input-queued', taskId: live.id, inputId: queued.id }
      },
    },
  })
  await pair(host)
  const first = await say(host, '初始化线程')
  const threadId = first.result.result.thread.id
  const task = host.stores.tasks.createTask({ intent: '统计大文件', riskLevel: 'R1' })
  host.stores.tasks.bindThread({ taskId: task.id, threadId, relation: 'default_owner' })
  host.stores.tasks.claimTask({ owner: 'w1', leaseMs: 60_000, now: now() })

  const second = await say(host, '只统计 /var')
  const steered = host.stores.tasks.getTask(task.id)
  const outbound = host.stores.gateway.listOutbox().map((item) => item.payload.text)
  host.close()
  return second.result.result.target.kind === 'task'
    && steered.status === 'queued'
    && steered.intent.includes('只统计 /var')
    && outbound.some((text) => text.includes('已按补充指令重新开始'))
})

await check('Slice AS: the desk predicate reaches ingest', async () => {
  const seen = []
  const { host } = makeHost({
    options: {
      deskCommandCheck: (text) => {
        seen.push(text)
        return text.includes('提醒')
      },
    },
  })
  await pair(host)
  await say(host, '统计大文件')
  host.stores.tasks.claimTask({ owner: 'w1', leaseMs: 60_000, now: now() })

  await say(host, '取消第 1 条提醒')
  host.close()
  // 行为本身由 gateway 的 Slice AS 用例覆盖；这里只证明宿主把开关接进了 ingest。
  return seen.filter((text) => text === '取消第 1 条提醒').length === 1
})

await check('an identical repeat does not steer the live task', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '第一步')
  const taskId = first.result.foreground.taskId
  const before = host.stores.tasks.getTask(taskId)
  const second = await say(host, '第一步')
  const after = host.stores.tasks.getTask(taskId)
  const outbound = host.stores.gateway.listOutbox().map((item) => item.payload.text)
  host.close()
  return second.result.result.duplicate === true
    && after.intent === before.intent
    && !outbound.some((text) => text.includes('已按补充指令重新开始'))
})

// ---- Slice AR：任务问人 → pump 追问一次 → 回复后继续 ----------------------------------

await check('a waiting_input task is asked once, and the reply requeues it', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '把报告写到指定目录')
  const threadId = first.result.result.thread.id
  const taskId = first.result.foreground.taskId

  host.stores.tasks.claimTask({ owner: 'w1', leaseMs: 60_000, now: now() })
  host.stores.tasks.parkForInput({ taskId, question: '目标目录是哪个？' })

  await host.pump()
  const asked = host.stores.gateway.listOutbox()
    .filter((item) => typeof item.payload.text === 'string' && item.payload.text.includes('需要补充信息'))
  const secondPump = await host.pump()

  const parked = host.stores.tasks.getTask(taskId)
  const reply = await say(host, '/tmp/report')
  const resumed = host.stores.tasks.getTask(taskId)
  const outbound = host.stores.gateway.listOutbox().map((item) => item.payload.text)
  host.close()
  return asked.length === 1
    && asked[0].payload.text.includes('目标目录是哪个？')
    && secondPump.inputRequests === 0
    && parked.status === 'waiting_input'
    && reply.result.result.target.kind === 'task'
    && resumed.status === 'queued'
    && resumed.intent.includes('/tmp/report')
    && outbound.some((text) => typeof text === 'string' && text.includes('已按补充指令重新开始'))
})

await check('15 §9.6: 等输入的任务不再吞掉无关新请求，先提示回答或停止', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '把报告写到指定目录')
  const taskId = first.result.foreground.taskId
  host.stores.tasks.claimTask({ owner: 'w1', leaseMs: 60_000, now: now() })
  host.stores.tasks.parkForInput({ taskId, question: '目标目录是哪个？' })
  await host.pump()

  const second = await say(host, '帮我重启 demo 服务')
  const parked = host.stores.tasks.getTask(taskId)
  const inputs = host.stores.tasks.pendingInputs(taskId)
  const tasks = host.stores.tasks.listTasks().length
  const outbound = host.stores.gateway.listOutbox().map((item) => item.payload.text)
  host.close()
  return second.result.foreground.action === 'reply'
    && second.result.foreground.note === 'waiting-input-not-supplement'
    && parked.status === 'waiting_input'
    && parked.intent === '把报告写到指定目录'
    && inputs.length === 0
    && tasks === 1
    && !outbound.some((text) => typeof text === 'string' && text.includes('已按补充指令重新开始'))
})

await check('15 §9.6: 排队中的任务不吞「另起一件互不相关的事」', async () => {
  const { host } = makeHost()
  await pair(host)
  const first = await say(host, '把报告写到指定目录')
  const taskId = first.result.foreground.taskId
  const before = host.stores.tasks.getTask(taskId)
  const second = await say(host, '另起一件互不相关的事：统计一下磁盘占用')
  const after = host.stores.tasks.getTask(taskId)
  const inputs = host.stores.tasks.pendingInputs(taskId)
  const outbound = host.stores.gateway.listOutbox().map((item) => item.payload.text)
  host.close()
  return before.status === 'queued'
    && second.result.foreground.action === 'reply'
    && second.result.foreground.note === 'queued-not-supplement'
    && after.intent === '把报告写到指定目录'
    && inputs.length === 0
    && outbound.some((text) => typeof text === 'string' && text.includes('还在排队'))
})

// ---- Slice AS：长回执外溢与执行产物出站 ------------------------------------------------
const spillDir = join(dir, 'outbox-files')

await check('AS 1: a receipt over the spill threshold is written to a file and sent as kind=file', async () => {
  const secret = 'sk-1234567890abcdefghij'
  const summary = `部署日志 ${secret} ${'x'.repeat(120)}`
  const { host, transport } = makeHost({
    executor: () => ({ status: 'succeeded', summary }),
    options: { spill: { dir: spillDir, thresholdChars: 50 } },
  })
  await pair(host)
  const { result } = await say(host, '给我一份长回执')
  await host.runWorkerOnce()
  await host.pump()
  const row = host.stores.gateway
    .listOutbox()
    .find((item) => item.topic === 'task.receipt' && item.taskId === result.foreground.taskId)
  const payload = row.payload
  const delivered = transport.sent.find((item) => item.topic === 'task.receipt')
  const path = join(spillDir, `receipt-${payload.receiptId}.md`)
  const fileBody = existsSync(path) ? readFileSync(path, 'utf8') : ''
  host.close()
  return payload.kind === 'file'
    && payload.filePath === path
    && fileBody.startsWith('部署日志')
    // H7: the spill file is redacted before it ever hits disk.
    && !fileBody.includes(secret)
    && payload.text.includes('见附件')
    && payload.summary.startsWith('部署日志')
    && delivered !== undefined
})

await check('AS 2: short receipts stay inline and no file is written', async () => {
  const { host } = makeHost({
    executor: () => ({ status: 'succeeded', summary: '短回执' }),
    options: { spill: { dir: join(dir, 'outbox-files-short'), thresholdChars: 50 } },
  })
  await pair(host)
  await say(host, '短一点')
  await host.runWorkerOnce()
  await host.pump()
  const rows = host.stores.gateway.listOutbox().filter((item) => item.topic === 'task.receipt')
  host.close()
  return rows.length === 1
    && rows[0].payload.kind === undefined
    && !existsSync(join(dir, 'outbox-files-short', `receipt-${rows[0].payload.receiptId}.md`))
})

await check('AS 3: produced files are queued to the task thread once, images as kind=image', async () => {
  const artifacts = join(dir, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  const imagePath = join(artifacts, 'shot.png')
  const logPath = join(artifacts, 'run.log')
  writeFileSync(imagePath, 'IMG')
  writeFileSync(logPath, 'LOG')
  const { host } = makeHost({
    executor: () => ({
      status: 'succeeded',
      summary: '产物见附件',
      attachments: [
        { path: imagePath, name: 'shot.png' },
        { path: logPath, name: 'run.log' },
      ],
    }),
  })
  await pair(host)
  const { result } = await say(host, '截图给我')
  await host.runWorkerOnce()
  await host.pump()
  const first = host.stores.gateway.listOutbox().filter((item) => item.topic === 'task.artifact')
  await host.pump()
  const second = host.stores.gateway.listOutbox().filter((item) => item.topic === 'task.artifact')
  const threadId = second[0]?.threadId ?? null
  host.close()
  return first.length === 2
    && second.length === 2
    && second[0].taskId === result.foreground.taskId
    && threadId !== null
    && second.find((item) => item.payload.fileName === 'shot.png')?.payload.kind === 'image'
    && second.find((item) => item.payload.fileName === 'run.log')?.payload.kind === 'file'
})

// L3: a later round that rewrites the same path must be delivered too; only a
// replay of the same round is deduplicated away.
await check('L3: the same artifact path is delivered again in a later round', async () => {
  const grants = createGrantStore(join(dir, 'grants-artifacts.sqlite'), { now })
  const artifacts = join(dir, 'artifacts-rounds')
  mkdirSync(artifacts, { recursive: true })
  const reportPath = join(artifacts, 'report.md')
  writeFileSync(reportPath, 'v1')
  const { host } = makeHost({
    executor: () => ({
      status: 'succeeded',
      summary: '产物已更新',
      attachments: [{ path: reportPath, name: 'report.md' }],
    }),
    options: { grants },
  })
  const { actor } = await pair(host)
  const { result } = await say(host, '第一轮产物')
  const taskId = result.foreground.taskId
  await host.runWorkerOnce()
  await host.pump()
  const receiptMsgId = host.stores.tasks.listReceipts(taskId)[0].externalMsgId
  grants.create({ actorId: actor.id, scope: { actions: ['task.wake'] }, kind: 'forever' })
  const reply = await say(host, '第二轮', { replyToMsgId: receiptMsgId })
  await host.runWorkerOnce()
  await host.pump()
  const rows = host.stores.gateway.listOutbox().filter((item) => item.topic === 'task.artifact')
  const round1 = host.stores.gateway.findOutboxByDedupe(`task-artifact:${taskId}:1:${reportPath}`)
  const round2 = host.stores.gateway.findOutboxByDedupe(`task-artifact:${taskId}:2:${reportPath}`)
  host.close()
  grants.close()
  return reply.result.result.wake?.woken === true
    && rows.length === 2
    && round1 !== null
    && round2 !== null
    && round1.id !== round2.id
})

// ---- AR32 / AR33：组合根里不许出现表名、SQL 或渠道协议名 ------------------------------

await check('plugins/host/src contains no SQL, table names or channel protocol nouns', () => {
  const sources = readdirSync(join(pkgRoot, 'src'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file, text: readFileSync(join(pkgRoot, 'src', file), 'utf8') }))
  const forbidden = /\b(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|CREATE\s+TABLE)\b|feishu|lark|open_id|chat_id|msg_id|app_id/i
  const hits = sources.filter((source) => forbidden.test(source.text) && !source.text.includes('Feishu-shaped'))
    .map((source) => source.file)
  return sources.length >= 3 && hits.length === 0
})

// ---- teardown -----------------------------------------------------------------------

// ---- 提醒（Slice AT / J5）：pump 到点投递一次 -----------------------------------------

await check('pump fires due reminders once and advances a daily one', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const { host, transport } = makeHost({ options: { reminders } })
  await pair(host)
  const { result } = await say(host, '你好')
  const threadId = result.result.thread?.id ?? null
  const once = reminders.create({
    threadId,
    text: '交水电费',
    dueAt: '2026-11-10T09:00:00Z',
    now: new Date('2026-11-10T08:00:00Z'),
  })
  const daily = reminders.create({
    threadId,
    text: '吃药',
    dueAt: '2026-11-09T01:00:00Z',
    repeat: 'daily',
    now: new Date('2026-11-10T00:00:00Z'),
  })
  const first = await host.pump()
  const second = await host.pump()
  const texts = transport.sent.map((item) => item.payload?.text ?? '')
  const ok = first.reminders === 2
    && second.reminders === 0
    && texts.filter((text) => text === '提醒：交水电费').length === 1
    && reminders.get(once.id)?.status === 'done'
    && reminders.get(daily.id)?.status === 'pending'
    && reminders.get(daily.id)?.dueAt === '2026-11-11T01:00:00.000Z'
  host.close()
  reminders.close()
  return ok
})

await check('S-R: a conditional reminder defers once when the calendar is busy', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  let clockMs = Date.parse('2026-11-10T13:00:00.000Z')
  // 只有到点那一刻「在开会」；顺延之后不再忙。
  const busy = new Set([clockMs])
  const { host, transport } = makeHost({
    options: { reminders, now: () => new Date(clockMs), calendarBusyAt: (ms) => busy.has(ms) },
  })
  await pair(host)
  const { result } = await say(host, '你好')
  const item = reminders.create({
    threadId: result.result.thread?.id ?? null,
    text: '给妈妈打电话',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'calendar-busy', fallbackAt: '2026-11-10T13:30:00.000Z' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const deferredPump = await host.pump()
  const deferred = reminders.get(item.id)
  clockMs = Date.parse('2026-11-10T13:30:00.000Z')
  const laterPump = await host.pump()
  const after = reminders.get(item.id)
  const texts = transport.sent.map((entry) => entry.payload?.text ?? '')
  host.close()
  reminders.close()
  return deferredPump.reminders === 0
    && deferred?.status === 'pending'
    && deferred.dueAt === '2026-11-10T13:30:00.000Z'
    && deferred.fallbackUsed === true
    && laterPump.reminders === 1
    && after?.status === 'done'
    && texts.filter((text) => text === '提醒：给妈妈打电话').length === 1
})

await check('S-R: a conditional reminder fires on time when the calendar is free', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const clockMs = Date.parse('2026-11-10T13:00:00.000Z')
  const { host, transport } = makeHost({
    options: { reminders, now: () => new Date(clockMs), calendarBusyAt: () => false },
  })
  await pair(host)
  const { result } = await say(host, '你好')
  const item = reminders.create({
    threadId: result.result.thread?.id ?? null,
    text: '给妈妈打电话',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'calendar-busy', fallbackAt: '2026-11-10T13:30:00.000Z' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const pump = await host.pump()
  const after = reminders.get(item.id)
  const texts = transport.sent.map((entry) => entry.payload?.text ?? '')
  host.close()
  reminders.close()
  return pump.reminders === 1
    && after?.status === 'done'
    && after.dueAt === '2026-11-10T13:00:00.000Z'
    && after.fallbackUsed === false
    && texts.filter((text) => text === '提醒：给妈妈打电话').length === 1
})

await check('S-AJ: a weather conditional reminder fires when the forecast matches', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const clockMs = Date.parse('2026-11-10T13:00:00.000Z')
  const asked = []
  const { host, transport } = makeHost({
    options: {
      reminders,
      now: () => new Date(clockMs),
      weatherLookup: async (location) => {
        asked.push(location)
        return [{ date: '2026-11-10', weather: '小雨', precipProbability: 80 }]
      },
    },
  })
  await pair(host)
  const { result } = await say(host, '你好')
  const item = reminders.create({
    threadId: result.result.thread?.id ?? null,
    text: '带伞',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-10' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const report = await host.pump()
  const after = reminders.get(item.id)
  const texts = transport.sent.map((entry) => entry.payload?.text ?? '')
  host.close()
  reminders.close()
  return report.reminders === 1
    && after?.status === 'done'
    && after.fallbackUsed === false
    && asked.length === 1 && asked[0] === '北京'
    && texts.filter((text) => text === '提醒：带伞').length === 1
})

await check('S-AJ: a weather conditional reminder is skipped when the forecast disagrees', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const clockMs = Date.parse('2026-11-10T13:00:00.000Z')
  const { host, transport } = makeHost({
    options: {
      reminders,
      now: () => new Date(clockMs),
      weatherLookup: async () => [{ date: '2026-11-10', weather: '晴', precipProbability: 5 }],
    },
  })
  await pair(host)
  const { result } = await say(host, '你好')
  const item = reminders.create({
    threadId: result.result.thread?.id ?? null,
    text: '带伞',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-10' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const report = await host.pump()
  const after = reminders.get(item.id)
  const texts = transport.sent.map((entry) => entry.payload?.text ?? '')
  host.close()
  reminders.close()
  return report.reminders === 0
    && after?.status === 'done'
    && after.fallbackUsed === true
    && !texts.includes('提醒：带伞')
})

await check('S-AJ: an undecidable weather condition degrades to a normal reminder', async () => {
  const clockMs = Date.parse('2026-11-10T13:00:00.000Z')
  const withoutPort = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const noPort = makeHost({ options: { reminders: withoutPort, now: () => new Date(clockMs) } })
  await pair(noPort.host)
  const firstThread = (await say(noPort.host, '你好')).result.result.thread?.id ?? null
  const first = withoutPort.create({
    threadId: firstThread,
    text: '带伞',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-10' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const noPortReport = await noPort.host.pump()
  const noPortTexts = noPort.transport.sent.map((entry) => entry.payload?.text ?? '')
  const firstStatus = withoutPort.get(first.id)?.status ?? null
  noPort.host.close()
  withoutPort.close()

  const failing = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const failingHost = makeHost({
    options: {
      reminders: failing,
      now: () => new Date(clockMs),
      weatherLookup: async () => { throw new Error('network down') },
    },
  })
  await pair(failingHost.host)
  const secondThread = (await say(failingHost.host, '你好')).result.result.thread?.id ?? null
  const second = failing.create({
    threadId: secondThread,
    text: '带伞',
    dueAt: '2026-11-10T13:00:00.000Z',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-10' },
    now: new Date('2026-11-10T12:00:00.000Z'),
  })
  const failingReport = await failingHost.host.pump()
  const failingTexts = failingHost.transport.sent.map((entry) => entry.payload?.text ?? '')
  const secondStatus = failing.get(second.id)?.status ?? null
  failingHost.host.close()
  failing.close()

  return noPortReport.reminders === 1
    && firstStatus === 'done'
    && noPortTexts.filter((text) => text === '提醒：带伞').length === 1
    && failingReport.reminders === 1
    && secondStatus === 'done'
    && failingTexts.filter((text) => text === '提醒：带伞').length === 1
})

await check('a reminder for a missing thread is dropped without guessing a chat', async () => {
  const reminders = createReminderStore(join(dir, `reminders-${hostSeq + 1}.sqlite`))
  const { host, transport } = makeHost({ options: { reminders } })
  const item = reminders.create({
    threadId: 'thread-gone',
    text: '孤儿提醒',
    dueAt: '2026-11-10T09:00:00Z',
    now: new Date('2026-11-10T08:00:00Z'),
  })
  const report = await host.pump()
  const ok = report.reminders === 0
    && transport.sent.length === 0
    && reminders.get(item.id)?.status === 'done'
  host.close()
  reminders.close()
  return ok
})

// ---- Slice AV: 启动恢复（changes 半应用台账） ---------------------------------

await check('AV 1: startup recovery keeps a change whose task already succeeded', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const changes = createChangeStore(dbPath)
  const { host } = makeHost({ dbPath, options: { changes } })
  const task = host.stores.tasks.createTask({ intent: '已完成但没记账', riskLevel: 'R1' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: task.id })
  host.stores.tasks.transition(task.id, { to: 'succeeded', summary: 'already finished' })
  changes.begin({ taskId: task.id, target: '/srv/app' })

  const report = await host.recoverChanges()
  const row = changes.getByTask(task.id)
  const ok = report.kept === 1
    && report.rolledBack === 0
    && report.failed === 0
    && row?.status === 'kept'
    && host.stores.tasks.getTask(task.id).status === 'succeeded'
  host.close()
  changes.close()
  return ok
})

await check('AV 2: a failed task is rolled back through the preimage port, not by guessing', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const changes = createChangeStore(dbPath)
  const rolled = []
  const { host } = makeHost({
    dbPath,
    options: {
      changes,
      rollback: {
        rollback(input) {
          rolled.push(input)
          return []
        },
      },
    },
  })
  const task = host.stores.tasks.createTask({ intent: '改坏了一半', riskLevel: 'R2' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: task.id })
  host.stores.tasks.transition(task.id, { to: 'failed', summary: 'executor failed' })
  changes.begin({ taskId: task.id, target: '/srv/app' })
  changes.markFailed(task.id, 'executor failed')

  const report = await host.recoverChanges()
  const row = changes.getByTask(task.id)
  const ok = report.rolledBack === 1
    && rolled.length === 1
    && rolled[0].taskId === task.id
    && row?.status === 'rolled_back'
    && row?.rollbackStatus === 'done'
  host.close()
  changes.close()
  return ok
})

await check('AV 3: a recorded snapshot restores the workspace instead of replaying preimages', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const changes = createChangeStore(dbPath)
  const restored = []
  const rolled = []
  const { host } = makeHost({
    dbPath,
    options: {
      changes,
      restoreWorkspace: (snapshotId, taskId) => {
        restored.push({ snapshotId, taskId })
      },
      rollback: {
        rollback(input) {
          rolled.push(input)
          return []
        },
      },
    },
  })
  const task = host.stores.tasks.createTask({ intent: 'R3 半应用', riskLevel: 'R3' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: task.id })
  host.stores.tasks.transition(task.id, { to: 'failed', summary: 'boom' })
  changes.begin({ taskId: task.id, target: '/srv/app', snapshotId: 'snap_av_host' })

  const report = await host.recoverChanges()
  const ok = report.rolledBack === 1
    && restored.length === 1
    && restored[0].snapshotId === 'snap_av_host'
    && restored[0].taskId === task.id
    && rolled.length === 0
    && changes.getByTask(task.id)?.status === 'rolled_back'
  host.close()
  changes.close()
  return ok
})

await check('AV 4: a rollback that cannot run is recorded as failed and warned, never retried in-process', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const changes = createChangeStore(dbPath)
  const warns = []
  const { host } = makeHost({
    dbPath,
    options: {
      changes,
      restoreWorkspace: () => {
        throw new Error('restic locator cannot be restored')
      },
      logger: { warn: (message) => warns.push(message) },
    },
  })
  const task = host.stores.tasks.createTask({ intent: '快照还不了', riskLevel: 'R3' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: task.id })
  host.stores.tasks.transition(task.id, { to: 'failed', summary: 'boom' })
  changes.begin({ taskId: task.id, target: '/srv/app', snapshotId: 'restic:abc:/srv/app' })

  const report = await host.recoverChanges()
  const row = changes.getByTask(task.id)
  const second = await host.recoverChanges()
  const ok = report.failed === 1
    && row?.rollbackStatus === 'failed'
    && row?.detail.includes('restic locator cannot be restored')
    && warns.some((message) => message.includes('rollback failed'))
    && second.failed === 0
  host.close()
  changes.close()
  return ok
})

await check('AV 5: without a change store recovery is a quiet no-op', async () => {
  const { host } = makeHost()
  const report = await host.recoverChanges()
  host.close()
  return report.kept === 0 && report.rolledBack === 0 && report.failed === 0
})

await check('AV 6: serve restores half-applied work before the worker re-queues anything', async () => {
  const serveSource = readFileSync(join(pkgRoot, '..', '..', 'scripts', 'serve.mjs'), 'utf8')
  const changesAt = serveSource.indexOf('host.recoverChanges()')
  const workerAt = serveSource.indexOf('host.worker.recover()')
  return changesAt !== -1 && workerAt !== -1 && changesAt < workerAt
})

// ---- H4: IM 全局停止 ----------------------------------------------------------

await check('H4 1: 全局停止 writes the kill file, parks running work and blocks new turns', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const haltFile = join(dir, `halt-${hostSeq}`)
  const reminders = createReminderStore(dbPath)
  const { host, transport } = makeHost({ dbPath, options: { haltFile, reminders } })
  await pair(host)

  const running = host.stores.tasks.createTask({ intent: '长任务', riskLevel: 'R1' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: running.id })
  const thread = (await say(host, '在吗')).result.result.thread
  const due = reminders.create({
    threadId: thread.id,
    text: '到期提醒',
    dueAt: new Date('2026-11-10T09:00:00.000Z').toISOString(),
    repeat: 'none',
  })

  const ack = await say(host, '全局停止')
  const status = await say(host, '全局状态')
  const gate = await host.runWorkerOnce()
  const before = host.stores.tasks.listTasks().length
  const blocked = await say(host, '帮我重启一下服务')
  const after = host.stores.tasks.listTasks().length
  const pump = await host.pump()
  const stillPending = reminders
    .listDue(new Date('2026-11-10T10:00:00.000Z'))
    .some((item) => item.id === due.id)
  const ackSent = transport.sent.some((delivery) => delivery.payload?.text?.includes('已全局停止'))
  const statusSent = transport.sent.some((delivery) => delivery.payload?.text?.includes('全局状态：stopped'))

  const ok = existsSync(haltFile)
    && host.isHalted()
    && host.stores.tasks.getTask(running.id).status === 'paused'
    && gate.skipped === 'halted'
    && after === before
    && pump.reminders === 0
    && stillPending
    && ackSent
    && statusSent
    && ack.result.result.global?.halted === true
    && status.result.result.global?.halted === true
    && blocked.result.foreground === null
  host.close()
  reminders.close()
  return ok
})

await check('H4 2: 全局恢复 releases the stop but never re-runs paused work', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const haltFile = join(dir, `halt-${hostSeq}`)
  const { host } = makeHost({ dbPath, options: { haltFile } })
  await pair(host)

  const running = host.stores.tasks.createTask({ intent: '被停的任务', riskLevel: 'R1' })
  host.stores.tasks.claimTask({ owner: 'verify', leaseMs: 60_000, taskId: running.id })
  await say(host, '全局停止')
  const resumed = await say(host, '全局恢复')
  const queued = host.stores.tasks.createTask({ intent: '恢复后的新任务', riskLevel: 'R1' })
  const report = await host.runWorkerOnce()

  const ok = !existsSync(haltFile)
    && !host.isHalted()
    && resumed.result.result.global?.halted === false
    && host.stores.tasks.getTask(running.id).status === 'paused'
    && report.taskId === queued.id
    && report.outcome === 'succeeded'
  host.close()
  return ok
})

await check('H4 3: a restart keeps the stop state and does not claim queued work', async () => {
  hostSeq += 1
  const dbPath = join(dir, `host-${hostSeq}.sqlite`)
  const haltFile = join(dir, `halt-${hostSeq}`)
  writeFileSync(haltFile, 'persisted\n')
  const { host } = makeHost({ dbPath, options: { haltFile } })
  const queued = host.stores.tasks.createTask({ intent: '重启后仍排队', riskLevel: 'R1' })
  host.start()
  await new Promise((resolve) => setTimeout(resolve, 60))
  const report = await host.runWorkerOnce()
  const ok = host.isHalted()
    && host.stores.tasks.getTask(queued.id).status === 'queued'
    && report.skipped === 'halted'
  host.stop()
  host.close()
  return ok
})

// ---- Slice BD (J2): 每日摘要 ---------------------------------------------------

const digestConfig = (statePath, produce) => ({
  at: '08:30',
  channelId: CHANNEL,
  statePath,
  produce,
})

await check('BD 1: the daily digest does not fire before AT', async () => {
  let produced = 0
  const statePath = join(dir, `digest-before-${hostSeq + 1}.json`)
  const { host, transport } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:29:00.000Z'),
      mailDigest: digestConfig(statePath, async () => {
        produced += 1
        return '邮件摘要'
      }),
    },
  })
  host.stores.gateway.resolveThread({ channelId: CHANNEL, chatId: CHAT })
  const report = await host.pump()
  const ok = report.digest === false
    && produced === 0
    && transport.sent.length === 0
    && !existsSync(statePath)
  host.close()
  return ok
})

await check('BD 2: the digest fires once at AT and is persisted', async () => {
  let produced = 0
  const statePath = join(dir, `digest-at-${hostSeq + 1}.json`)
  const { host, transport } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:30:00.000Z'),
      mailDigest: digestConfig(statePath, async () => {
        produced += 1
        return '邮件摘要：今天 3 封'
      }),
    },
  })
  const thread = host.stores.gateway.resolveThread({ channelId: CHANNEL, chatId: CHAT })
  const first = await host.pump()
  const again = await host.pump()
  const outbox = host.stores.gateway.findOutboxByDedupe('mail-digest:2026-11-10')
  const texts = transport.sent.map((item) => item.payload?.text ?? '')
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  const ok = first.digest === true
    && again.digest === false
    && produced === 1
    && texts.filter((text) => text === '邮件摘要：今天 3 封').length === 1
    && outbox !== null
    && outbox.threadId === thread.id
    && outbox.topic === 'say'
    && outbox.payload.presentation === 1
    && state.lastDate === '2026-11-10'
  host.close()
  return ok
})

await check('BT 1: DSH_WFXM_PRESENTATION=0 keeps the pre-BT digest payload', async () => {
  const statePath = join(dir, `digest-old-${hostSeq + 1}.json`)
  const { host } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:30:00.000Z'),
      presentation: false,
      mailDigest: digestConfig(statePath, async () => '邮件摘要：今天 3 封'),
    },
  })
  host.stores.gateway.resolveThread({ channelId: CHANNEL, chatId: CHAT })
  const report = await host.pump()
  const outbox = host.stores.gateway.findOutboxByDedupe('mail-digest:2026-11-10')
  const ok = report.digest === true
    && outbox !== null
    && outbox.payload.text === '邮件摘要：今天 3 封'
    && outbox.payload.presentation === undefined
  host.close()
  return ok
})

await check('BD 3: a digest with no target thread stays quiet and does not persist', async () => {
  const statePath = join(dir, `digest-empty-${hostSeq + 1}.json`)
  const { host, transport } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:30:00.000Z'),
      mailDigest: digestConfig(statePath, async () => '邮件摘要'),
    },
  })
  const report = await host.pump()
  const ok = report.digest === false
    && transport.sent.length === 0
    && !existsSync(statePath)
  host.close()
  return ok
})

await check('BD 4: a halted host never sends or persists the digest', async () => {
  const statePath = join(dir, `digest-halt-${hostSeq + 1}.json`)
  const haltFile = join(dir, `digest-halt-${hostSeq + 1}`)
  writeFileSync(haltFile, 'stopped\n')
  const { host, transport } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:30:00.000Z'),
      haltFile,
      mailDigest: digestConfig(statePath, async () => '邮件摘要'),
    },
  })
  host.stores.gateway.resolveThread({ channelId: CHANNEL, chatId: CHAT })
  const report = await host.pump()
  const ok = report.digest === false
    && transport.sent.length === 0
    && !existsSync(statePath)
  host.close()
  return ok
})

await check('BD 5: an IMAP failure is retried later, not persisted', async () => {
  const statePath = join(dir, `digest-fail-${hostSeq + 1}.json`)
  let attempts = 0
  const { host, transport } = makeHost({
    options: {
      now: () => new Date('2026-11-10T00:30:00.000Z'),
      mailDigest: digestConfig(statePath, async () => {
        attempts += 1
        throw new Error('imap down')
      }),
    },
  })
  host.stores.gateway.resolveThread({ channelId: CHANNEL, chatId: CHAT })
  const first = await host.pump()
  const second = await host.pump()
  const ok = first.digest === false
    && second.digest === false
    // 退避期内不重打 IMAP：两次 pump 只尝试一次。
    && attempts === 1
    && transport.sent.length === 0
    && !existsSync(statePath)
  host.close()
  return ok
})

await check('P7-3: 「做 #1」creates a linked task and suppresses repeats', async () => {
  const { host } = makeHost()
  await pair(host)
  const items = [{
    action: '排查近期重试耗尽的任务',
    evidence: '近 7 天重试耗尽 2 个',
    risk: 'R1',
  }]
  const [suggestion] = host.stores.tasks.recordSuggestions({
    day: '2026-11-10', items, now: '2026-11-10T09:00:00.000Z',
  })
  await say(host, '做 #1')
  const tasks = host.stores.tasks.listTasks()
  const task = tasks[0]
  const ack = host.stores.gateway.listOutbox({ status: 'pending' })
    .filter((item) => item.topic === 'say' && String(item.payload.text).includes('已采纳建议'))
    .at(-1)
  const ackText = String(ack?.payload?.text ?? '')

  // 再发一次（用稳定 id）：不重复建任务。
  await say(host, `做 #${suggestion.id}`)
  const taskCount = host.stores.tasks.listTasks().length
  // 第二天日报不再出现已采纳项。
  const nextDay = host.stores.tasks.recordSuggestions({
    day: '2026-11-11', items, now: '2026-11-11T09:00:00.000Z',
  })

  const items2 = [{
    action: '复核长期未引用的事实',
    evidence: '事实体检复核候选 4 条',
    risk: 'R1',
  }]
  const [ignoredTarget] = host.stores.tasks.recordSuggestions({
    day: '2026-11-11', items: items2, now: '2026-11-11T09:00:00.000Z',
  })
  await say(host, '忽略 #1')
  const ignored = host.stores.tasks.listSuggestions({ status: 'ignored' })
  await say(host, 'diag-suggestions', { content: { text: '/diag suggestions', externalMsgId: 'om_sug_diag' } })
  const diagText = String(host.stores.gateway.listOutbox({ status: 'pending' })
    .filter((item) => item.topic === 'say' && String(item.payload.text).includes('最近建议'))
    .at(-1)?.payload?.text ?? '')
  const quiet = host.stores.tasks.recordSuggestions({
    day: '2026-11-12', items: items2, now: '2026-11-12T09:00:00.000Z',
  })
  host.close()
  return tasks.length === 1
    && task.suggestionId === suggestion.id
    && ackText.includes('已采纳建议')
    && ackText.includes(suggestion.id)
    && taskCount === 1
    && nextDay.length === 0
    && ignored.length === 1
    && ignored[0].id === ignoredTarget.id
    && diagText.includes(suggestion.id)
    && diagText.includes('accepted')
    && quiet.length === 0
})

// ---- Slice CB: reply is the single speech path ----------------------------

await check('CB: a stale front-say marker no longer suppresses the reply', async () => {
  let host
  let ticket = null
  const built = makeHost({
    options: {
      foreground: (input) => {
        ticket = input.result.inbox.id
        // What the retired `say` marker used to leave behind.
        host.stores.gateway.appendRouteDecision({
          triggerId: ticket,
          action: 'answer',
          reason: 'front-say:ob_host_1',
        })
        return { action: 'reply', text: '现在走 reply', threadId: input.result.thread?.id ?? '' }
      },
    },
  })
  host = built.host
  await pair(host)
  await say(host, '现在磁盘怎么样')
  const spoken = host.stores.gateway.listOutbox()
    .filter((row) => row.topic === 'say' && row.payload.text === '现在走 reply')
  host.close()
  return ticket !== null && spoken.length === 1
})

await check('CB: a plain reply goes out exactly once', async () => {
  const { host } = makeHost({
    options: {
      foreground: (input) => ({
        action: 'reply',
        text: '普通回复',
        threadId: input.result.thread?.id ?? '',
      }),
    },
  })
  await pair(host)
  await say(host, '你好')
  const spoken = host.stores.gateway.listOutbox()
    .filter((row) => row.topic === 'say' && row.payload.text === '普通回复')
  host.close()
  return spoken.length === 1
})

// ---- Slice BY: todo outcomes render and route ---------------------------------

await check('BY: todo ack / list / done render once and record the route action', async () => {
  let outcome = null
  const { host } = makeHost({
    options: {
      foreground: (input) => ({ ...outcome, threadId: input.result.thread?.id ?? '' }),
    },
  })
  await pair(host)
  const turns = [
    {
      outcome: { action: 'todo-added', todoId: 'td_1', text: '买猫粮', openCount: 2, note: 'probe' },
      text: '已记下待办：「买猫粮」（当前 2 条未完成）。',
      route: 'accept',
      say: '记个待办：买猫粮',
    },
    {
      outcome: {
        action: 'todo-list',
        items: [{ id: 'td_1', text: '买猫粮', createdAt: '2026-11-11T10:00:00.000Z' }],
        note: 'probe',
      },
      text: '当前待办：\n1. 买猫粮',
      route: 'answer',
      say: '看我的待办',
    },
    {
      outcome: { action: 'todo-done', todoId: 'td_1', text: '买猫粮', openCount: 1, note: 'probe' },
      text: '已完成待办：「买猫粮」（还剩 1 条）。',
      route: 'accept',
      say: '完成第 1 条',
    },
  ]
  let ok = true
  for (const turn of turns) {
    outcome = turn.outcome
    const { result } = await say(host, turn.say)
    const decisions = host.stores.gateway.listRouteDecisions({ triggerId: result.result.inbox.id })
    const rendered = host.stores.gateway.listOutbox()
      .filter((row) => row.topic === 'say' && row.payload.text === turn.text)
    ok = ok
      && decisions.some((decision) => decision.action === turn.route)
      && rendered.length === 1
  }
  host.close()
  return ok
})

// ---- F36: desk commands must not feed long-term memory auto-capture ----------

await check('F36: desk-handled turns skip memoryCapture while model turns still capture', async () => {
  const captured = []
  let outcome = {
    action: 'todo-added',
    todoId: 'td_1',
    text: '买猫粮',
    openCount: 1,
    note: 'desk:todo-add',
  }
  const { host } = makeHost({
    options: {
      memoryCapture: {
        captureTurn: (input) => {
          captured.push(input.text)
        },
      },
      foreground: (input) => ({ ...outcome, threadId: input.result.thread?.id ?? '' }),
    },
  })
  await pair(host)
  await say(host, '记一下买猫粮')
  outcome = { action: 'reply', text: '好的', threadId: '' }
  await say(host, '我习惯用深色主题')
  host.close()
  return captured.every((text) => !text.includes('买猫粮'))
    && captured.some((text) => text.includes('深色主题'))
})

rmSync(dir, { recursive: true, force: true })

console.log(`\nhost: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
