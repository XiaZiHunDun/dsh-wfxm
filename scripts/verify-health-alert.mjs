/**
 * Health alert verification (docs/16 §12.29): the notifier must fire only when
 * the service is down, stay quiet inside the cooldown, and speak up again when
 * the failure state changes. All dependencies are injected, so this suite never
 * touches systemd, Feishu, or the production DB.
 *
 *   node scripts/verify-health-alert.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildModelText,
  buildText,
  countModelFailures,
  isRootlessServiceRunning,
  modelFailureKind,
  readChatId,
  readState,
  runHealthAlert,
  runModelAlert,
  serviceHint,
  shouldSend,
} from './health-alert.mjs'
import { drainNotifications, notifyDir, readNotifyState, writeNotification } from './lib/notify-spool.mjs'

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    const note = await fn()
    passed += 1
    console.log(`PASS ${name}${note === undefined ? '' : ` — ${note}`}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const stateDir = mkdtempSync(join(tmpdir(), 'dsh-health-'))

await check('告警正文包含状态、主机与排查命令', () => {
  const text = buildText('failed', 'host-a', new Date('2026-11-18T00:00:00Z'))
  assert(text.includes('当前状态：failed'), text)
  assert(text.includes('host-a'), text)
  assert(text.includes('journalctl -u dsh-wfxm'), text)
  return 'failed'
})

await check('S-BJ: 无 root 监督进程没有 journald 单元，排查命令改指 service.mjs logs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-health-rootless-'))
  writeFileSync(join(dir, 'serve.lock'), JSON.stringify({ pid: process.pid }))
  const hint = serviceHint(dir, { DSH_WFXM_RELEASE: '/opt/dsh-wfxm/current' })
  assert.equal(hint, 'node /opt/dsh-wfxm/current/scripts/service.mjs logs')
  assert.equal(serviceHint(join(dir, 'missing')), 'journalctl -u dsh-wfxm -n 50 --no-pager')
  const text = buildText('inactive', 'host-a', new Date('2026-12-18T00:00:00Z'), hint)
  assert(text.includes('请检查：node /opt/dsh-wfxm/current/scripts/service.mjs logs'), text)
  return hint
})


await check('冷却窗口：无记录立即发，30 分钟内不发，过窗再发', () => {
  const now = 1_800_000_000_000
  assert.equal(shouldSend(null, now), true)
  assert.equal(shouldSend({ state: 'failed', sentAtMs: now - 5 * 60_000 }, now), false)
  assert.equal(shouldSend({ state: 'failed', sentAtMs: now - 31 * 60_000 }, now), true)
  return 'ok'
})

await check('健康时不发送', async () => {
  const sent = []
  const result = await runHealthAlert({
    checkService: () => 'active',
    statePath: join(stateDir, 'healthy.state'),
    loadChatId: () => 'oc_1',
    send: async (text, chatId) => sent.push({ text, chatId }),
  })
  assert.equal(result.status, 'healthy')
  assert.equal(sent.length, 0)
  return 'skipped'
})

await check('异常时发送一次并落状态', async () => {
  const sent = []
  const statePath = join(stateDir, 'failed.state')
  const result = await runHealthAlert({
    checkService: () => 'failed',
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text, chatId) => sent.push({ text, chatId }),
  })
  assert.equal(result.status, 'sent')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, 'oc_1')
  assert(readState(statePath).state === 'failed', 'state not persisted')
  return 'sent'
})

await check('同一状态在冷却窗口内不重复发送', async () => {
  const sent = []
  const statePath = join(stateDir, 'cooldown.state')
  const deps = {
    checkService: () => 'failed',
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
  }
  await runHealthAlert({ ...deps, nowMs: 1_800_000_000_000 })
  const second = await runHealthAlert({ ...deps, nowMs: 1_800_000_000_000 + 60_000 })
  assert.equal(second.status, 'cooldown')
  assert.equal(sent.length, 1)
  return 'cooldown'
})

await check('失败状态变化时即使处于窗口内也会再发', async () => {
  const sent = []
  const statePath = join(stateDir, 'changed.state')
  await runHealthAlert({
    checkService: () => 'failed',
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
    nowMs: 1_800_000_000_000,
  })
  const second = await runHealthAlert({
    checkService: () => 'inactive',
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
    nowMs: 1_800_000_000_000 + 60_000,
  })
  assert.equal(second.status, 'sent')
  assert.equal(sent.length, 2)
  return 'state-change'
})

await check('聊天 id 从 threads 表读取', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const dbPath = join(stateDir, 'threads.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE threads (chat_id TEXT, channel_id TEXT)')
  db.exec("INSERT INTO threads VALUES ('oc_last', 'feishu')")
  db.close()
  assert.equal(readChatId(dbPath), 'oc_last')
  assert.equal(readChatId(join(stateDir, 'missing.sqlite')), null)
  return 'oc_last'
})

await check('门禁通知：落 spool → 发送一次并记状态，重复轮次不重发', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const dir = notifyDir(root)
  const statePath = join(root, 'notify.state')
  const file = writeNotification({
    dir,
    kind: 'release-gate',
    text: '阻断 A',
    now: new Date('2026-11-27T01:02:03Z'),
  })
  assert(file !== null && existsSync(file), 'notification not written')

  const sent = []
  const deps = {
    dir,
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text, chatId) => sent.push({ text, chatId }),
  }
  const first = await drainNotifications(deps)
  assert.equal(first.status, 'sent')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, '阻断 A')
  assert.equal(sent[0].chatId, 'oc_1')

  const second = await drainNotifications(deps)
  assert.equal(second.status, 'up-to-date')
  assert.equal(sent.length, 1)
  assert.deepEqual(readNotifyState(statePath).handled, [file.split('/').pop()])

  writeNotification({ dir, text: '阻断 B', now: new Date('2026-11-27T01:03:04Z') })
  const third = await drainNotifications(deps)
  assert.equal(third.status, 'sent')
  assert.equal(sent.length, 2)
  assert.equal(sent[1].text, '阻断 B')
  rmSync(root, { recursive: true, force: true })
  return '1 → 0 → 1'
})

await check('门禁通知：没有 chat 时保留待发，chat 出现后补发', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const dir = notifyDir(root)
  const statePath = join(root, 'notify.state')
  writeNotification({ dir, text: '等 chat' })

  const sent = []
  const base = { dir, statePath, send: async (text) => sent.push(text) }
  const none = await drainNotifications({ ...base, loadChatId: () => null })
  assert.equal(none.status, 'no-chat')
  assert.equal(sent.length, 0)
  assert.deepEqual(readNotifyState(statePath).handled, [])

  const later = await drainNotifications({ ...base, loadChatId: () => 'oc_1' })
  assert.equal(later.status, 'sent')
  assert.equal(sent.length, 1)
  rmSync(root, { recursive: true, force: true })
  return 'no-chat → sent'
})

await check('门禁通知：发送失败不标记，下一轮重试', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const dir = notifyDir(root)
  const statePath = join(root, 'notify.state')
  writeNotification({ dir, text: '重试我' })

  let attempts = 0
  const sent = []
  const send = async (text) => {
    attempts += 1
    if (attempts === 1) throw new Error('feishu down')
    sent.push(text)
  }
  const first = await drainNotifications({ dir, statePath, loadChatId: () => 'oc_1', send })
  assert.equal(first.status, 'send-failed')
  assert.equal(sent.length, 0)
  assert.deepEqual(readNotifyState(statePath).handled, [])

  const second = await drainNotifications({ dir, statePath, loadChatId: () => 'oc_1', send })
  assert.equal(second.status, 'sent')
  assert.equal(sent.length, 1)
  rmSync(root, { recursive: true, force: true })
  return 'retried'
})

await check('门禁通知：坏文件标记处理，不无限重试', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const dir = notifyDir(root)
  const statePath = join(root, 'notify.state')
  writeNotification({ dir, text: '先把目录建出来' })
  writeFileSync(join(dir, '20260101T000000000Z-1-gate.json'), '{not json')

  const sent = []
  const result = await drainNotifications({
    dir,
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
  })
  assert.equal(result.status, 'sent')
  assert.equal(sent.length, 1)
  assert.equal(readNotifyState(statePath).handled.length, 2)
  const again = await drainNotifications({
    dir,
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
  })
  assert.equal(again.status, 'up-to-date')
  assert.equal(sent.length, 1)
  rmSync(root, { recursive: true, force: true })
  return 'bad file skipped'
})

await check('rootless serve.lock with a live pid counts as active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-health-lock-'))
  const lock = join(dir, 'serve.lock')
  writeFileSync(lock, JSON.stringify({ pid: process.pid }))
  assert.equal(isRootlessServiceRunning(dir), true)
  writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647 }))
  assert.equal(isRootlessServiceRunning(dir), false)
  rmSync(dir, { recursive: true, force: true })
  return 'live/dead pid'
})

// ---- 切片 S-AY：模型失败告警 ----------------------------------------------------

await check('模型失败 reason：稳定码归一，其他 fallback 不误计', () => {
  assert.equal(modelFailureKind('orchestrator-fallback: model-quota'), 'model-quota')
  assert.equal(
    modelFailureKind('orchestrator-fallback: model-timeout; context:trimmed:history'),
    'model-timeout',
  )
  assert.equal(modelFailureKind('orchestrator-fallback: decision-failed: boom'), 'model-error')
  return 'model-* only'
})

await check('模型失败计数：只数窗口内 model-*，按稳定码分组', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const dbPath = join(stateDir, 'model-count.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE route_decisions (reason TEXT, created_at TEXT)')
  const insert = db.prepare('INSERT INTO route_decisions VALUES (?, ?)')
  insert.run('orchestrator-fallback: model-quota', '2026-12-18T00:05:00.000Z')
  insert.run('orchestrator-fallback: model-quota', '2026-12-18T00:06:00.000Z')
  insert.run('orchestrator-fallback: model-timeout', '2026-12-18T00:07:00.000Z')
  insert.run('orchestrator-fallback: decision-failed: boom', '2026-12-18T00:07:30.000Z')
  insert.run('orchestrator-fallback: model-quota', '2026-12-18T00:20:00.000Z')
  db.close()

  const summary = countModelFailures(dbPath, {
    sinceIso: '2026-12-18T00:00:00.000Z',
    untilIso: '2026-12-18T00:10:00.000Z',
  })
  assert.equal(summary.total, 3, JSON.stringify(summary))
  assert.equal(summary.kinds['model-quota'], 2)
  assert.equal(summary.kinds['model-timeout'], 1)
  assert.equal(countModelFailures(join(stateDir, 'missing.sqlite'), {
    sinceIso: '2026-12-18T00:00:00.000Z',
    untilIso: '2026-12-18T00:10:00.000Z',
  }), null)
  return '3 / 2+1'
})

await check('模型告警正文：窗口、次数、稳定码与明细提示', () => {
  const text = buildModelText(
    { total: 5, kinds: { 'model-quota': 5 } },
    'host-a',
    new Date('2026-12-18T00:10:00Z'),
    10 * 60_000,
    3,
  )
  assert(text.includes('最近 10 分钟'), text)
  assert(text.includes('失败 5 次'), text)
  assert(text.includes('model-quota ×5'), text)
  assert(text.includes('orchestrator-fallback: model-'), text)
  return 'quota ×5'
})

await check('模型告警：低于阈值不发，达到阈值发一次并落状态，冷却内不重发', async () => {
  const sent = []
  const statePath = join(stateDir, 'model-alert.state')
  const base = {
    statePath,
    loadChatId: () => 'oc_1',
    send: async (text, chatId) => sent.push({ text, chatId }),
    target: 'host-a',
    windowMs: 10 * 60_000,
    threshold: 3,
    cooldownMs: 30 * 60_000,
  }
  const below = await runModelAlert({
    ...base,
    nowMs: 1_800_000_000_000,
    countFailures: () => ({ total: 2, kinds: { 'model-quota': 2 } }),
  })
  assert.equal(below.status, 'below-threshold')
  assert.equal(sent.length, 0)

  const summary = { total: 3, kinds: { 'model-quota': 3 } }
  const first = await runModelAlert({
    ...base,
    nowMs: 1_800_000_000_000,
    countFailures: () => summary,
  })
  assert.equal(first.status, 'sent')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, 'oc_1')
  assert.equal(readState(statePath).count, 3)

  const second = await runModelAlert({
    ...base,
    nowMs: 1_800_000_000_000 + 60_000,
    countFailures: () => summary,
  })
  assert.equal(second.status, 'cooldown')
  assert.equal(sent.length, 1)
  return '2 → 3 → cooldown'
})

await check('模型告警：没有 DB 或没有 chat 时不发送', async () => {
  const sent = []
  const noDb = await runModelAlert({
    countFailures: () => null,
    statePath: join(stateDir, 'model-nodb.state'),
    loadChatId: () => 'oc_1',
    send: async (text) => sent.push(text),
    nowMs: 1_800_000_000_000,
  })
  assert.equal(noDb.status, 'no-db')

  const noChat = await runModelAlert({
    countFailures: () => ({ total: 9, kinds: { 'model-quota': 9 } }),
    statePath: join(stateDir, 'model-nochat.state'),
    loadChatId: () => null,
    send: async (text) => sent.push(text),
    nowMs: 1_800_000_000_000,
    threshold: 3,
  })
  assert.equal(noChat.status, 'no-chat')
  assert.equal(sent.length, 0)
  assert.equal(readState(join(stateDir, 'model-nochat.state')), null)
  return 'no-db / no-chat'
})

rmSync(stateDir, { recursive: true, force: true })
console.log(`\n通过 ${passed}，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
