#!/usr/bin/env node
/**
 * L3 live regression over Feishu (docs/34 §5.7, slice S-AO).
 *
 * Replays a deterministic, tier-stratified sample of the 150-case corpus through
 * the *running* deployment as the owner, then correlates every message with the
 * database instead of the log:
 *
 *   sent message_id (om_…) → inbox.content_json.externalMsgId → inbox.id
 *   inbox.id → route_decisions.trigger_id → action / reason / prompt_version
 *   inbox.msg_id → tasks.origin_msg_id → task status
 *   om_… / thread_id → outbox receipts
 *
 * This is why the first L3 run was hard to audit: it matched `serve.log` by the
 * send `message_id`, but the log carries the event id. Everything here is keyed
 * off the DB, so a turn is either found or explicitly reported as `no-route`.
 *
 * Usage:
 *   node scripts/l3-live.mjs --chat-id <oc_…> [--env-file <serve.env>] [--sample 21]
 *                            [--ids L01,L23] [--exclude L08] [--tiers A,P,X,T] [--seed 7]
 *                            [--db <ops.sqlite>] [--timeout 90] [--gap 1200]
 *                            [--wait-tasks] [--no-wait-idle] [--idle-timeout 180]
 *                            [--json] [--dry-run]
 *
 * Defaults: sample 21 (≈8 A / 6 T / 6 P / 1 X), seed 7, timeout 90s per turn,
 * 1.2s gap between sends, task rows without `approvalLayer` first. Sending is
 * serial; A/P/X go before T so a live task never sees the next sentence as a
 * supplement.
 *
 * **Idle wait**: the host anchors any new message to the single live task
 * ("anchored to single-live task"), so a run that keeps sending while a task is
 * alive measures `attach`, not routing. Before every send the runner waits until
 * no task is queued/running/waiting (up to `--idle-timeout`); if the thread stays
 * busy it stops and reports the rest as `thread-busy` instead of producing
 * misleading PASS rows. `--no-wait-idle` is only for dedicated test deployments.
 *
 * Manual only: needs `lark-cli` user auth, the production DB and the network.
 * Register in `scripts/verify-all.mjs` as `manual`, never in CI.
 *
 * `--exclude` is the safety valve for the live deployment: corpus rows that would
 * delete or pollute real data (e.g. `L08` cancels existing reminders) must be
 * excluded by the operator. They stay covered by the offline suites.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  evaluateCase,
  parseSendOutput,
  selectCases,
  SETTLED_TASK_STATUSES,
} from './l3-live-lib.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const CORPUS = join(repoRoot, 'plugins', 'orchestrator', 'fixtures', 'intake-cases.json')

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const flag = (name) => args.includes(`--${name}`)
const list = (name) => {
  const value = option(name, '')
  return value === '' ? [] : value.split(',').map((item) => item.trim()).filter((item) => item !== '')
}

if (flag('help')) {
  console.log('usage: node scripts/l3-live.mjs --chat-id <oc_…> [--env-file <serve.env>] [--sample 21] [--ids …] [--exclude …] [--tiers …] [--seed 7] [--db …] [--timeout 90] [--gap 1200] [--wait-tasks] [--json] [--dry-run] [--smoke]')
  process.exit(0)
}

const envFile = option('env-file', process.env.DSH_WFXM_ENV_FILE ?? '')
const chatId = option('chat-id', process.env.DSH_WFXM_L3_CHAT_ID ?? '')
const sample = Number(option('sample', '21'))
const ids = list('ids')
const exclude = list('exclude')
const tiers = list('tiers')
const seed = option('seed', '7')
const timeoutSeconds = Number(option('timeout', '90'))
const taskTimeoutSeconds = Number(option('task-timeout', '120'))
const idleTimeoutSeconds = Number(option('idle-timeout', '180'))
const gapMs = Number(option('gap', '1200'))
const waitTasks = flag('wait-tasks')
const idleWait = !flag('no-wait-idle')
const dryRun = flag('dry-run')
const jsonOutput = flag('json')
/**
 * `--smoke`: one deterministic, side-effect-free turn for post-release
 * acceptance. It reuses the whole send → inbox → route → receipt pipeline so a
 * failed deploy shows up as `no-route` / `attached` instead of a silent message.
 */
const smoke = flag('smoke')

function fail(message) {
  console.error(`l3-live: ${message}`)
  process.exit(2)
}

if (!dryRun && chatId === '') {
  fail('缺少 --chat-id（或 DSH_WFXM_L3_CHAT_ID）')
}
if (!Number.isFinite(sample) || sample <= 0) fail('--sample 必须为正整数')
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) fail('--timeout 必须为正数')

/** Minimal KEY=VALUE parser: `serve.env` has no interpolation or exports. */
function loadEnvFile(path) {
  const env = { ...process.env }
  if (path === '') return env
  if (!existsSync(path)) fail(`env 文件不存在：${path}`)
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    env[key] = value
  }
  return env
}

const env = loadEnvFile(envFile)
const dataDir = option('data-dir', env.DSH_WFXM_DATA_DIR ?? '')
const dbPath = resolve(option('db', env.DSH_WFXM_DB ?? (dataDir === '' ? '' : join(dataDir, 'ops.sqlite'))))
if (!dryRun && dbPath === '') fail('缺少 --db 或 DSH_WFXM_DB / DSH_WFXM_DATA_DIR')
if (!dryRun && !existsSync(dbPath)) fail(`数据库不存在：${dbPath}`)

const corpus = JSON.parse(readFileSync(CORPUS, 'utf8'))
const cases = smoke
  ? [{ id: 'SMOKE-1', domain: 'ops/status', tier: 'A', input: '状态' }]
  : selectCases(corpus.cases, {
  sample,
  ids,
  exclude,
  tiers,
  seed: Number(seed),
  preferNoApproval: !flag('allow-approval'),
})

if (cases.length === 0) fail('没有选中任何用例（检查 --ids / --tiers）')

if (dryRun) {
  console.log(`选中 ${cases.length} 条（seed=${seed}）${envFile === '' ? '' : `，env=${envFile}`}`)
  for (const row of cases) console.log(`${row.id}\t${row.tier}\t${row.input}`)
  process.exit(0)
}

const db = new DatabaseSync(dbPath, { readOnly: true })
const inboxStmt = db.prepare(
  "select id, msg_id, thread_id from inbox where json_extract(content_json, '$.externalMsgId') = ? order by received_at desc limit 1",
)
const routeStmt = db.prepare(
  'select action, reason, thread_id, prompt_version from route_decisions where trigger_id = ? order by created_at desc limit 1',
)
const taskStmt = db.prepare('select id, status, intent from tasks where origin_msg_id = ?')
const liveStmt = db.prepare(
  "select id, status from tasks where status in ('queued','running','waiting_input','waiting_approval')",
)
const receiptStmt = db.prepare(
  'select payload_json from outbox where reply_to_msg_id = ? or (thread_id = ? and created_at >= ?) order by created_at asc limit 6',
)

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function waitFor(read, timeoutMs, intervalMs = 800) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== null && value !== undefined) return value
    await sleep(intervalMs)
  }
  return null
}

/** True when no user task can swallow the next message as a supplement. */
async function waitIdle() {
  const deadline = Date.now() + idleTimeoutSeconds * 1000
  while (Date.now() < deadline) {
    if (liveStmt.all().length === 0) return true
    await sleep(2000)
  }
  return false
}

/** Send one sentence as the owner and return its `om_…` message id. */
function send(text) {
  try {
    const stdout = execFileSync('lark-cli', [
      'im', '+messages-send',
      '--as', 'user',
      '--chat-id', chatId,
      '--text', text,
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'] })
    return parseSendOutput(stdout)
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    const parsed = parseSendOutput(stdout)
    if (parsed.ok) return parsed
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function receiptsFor(messageId, threadId, since) {
  const rows = receiptStmt.all(messageId, threadId, since)
  return rows
    .map((row) => {
      try {
        const payload = JSON.parse(row.payload_json)
        return typeof payload.text === 'string' ? payload.text : ''
      } catch {
        return ''
      }
    })
    .filter((text) => text !== '')
}

/** Run one case: send, poll the DB, evaluate, never throw. */
async function runCase(row) {
  const startedAt = new Date().toISOString()
  const sent = send(row.input)
  if (!sent.ok) {
    return { id: row.id, tier: row.tier, input: row.input, ok: false, code: 'send-failed', detail: sent.error, startedAt }
  }

  const inbox = await waitFor(
    () => inboxStmt.get(sent.messageId) ?? null,
    timeoutSeconds * 1000,
  )
  if (inbox === null) {
    return { id: row.id, tier: row.tier, input: row.input, ok: false, code: 'no-inbox', detail: `未在 ${timeoutSeconds}s 内收到 ${sent.messageId}`, startedAt }
  }

  const route = await waitFor(
    () => routeStmt.get(inbox.id) ?? null,
    timeoutSeconds * 1000,
  )
  if (route === null) {
    return { id: row.id, tier: row.tier, input: row.input, ok: false, code: 'no-route', detail: `inbox ${inbox.id} 没有 route_decision`, startedAt }
  }

  let tasks = taskStmt.all(inbox.msg_id)
  if (waitTasks && route.action === 'accept') {
    const settled = await waitFor(() => {
      const rows = taskStmt.all(inbox.msg_id)
      if (rows.length === 0) return null
      return rows.every((task) => SETTLED_TASK_STATUSES.includes(task.status)) ? rows : null
    }, taskTimeoutSeconds * 1000, 1500)
    if (settled !== null) tasks = settled
  }

  const receipts = receiptsFor(sent.messageId, route.thread_id ?? inbox.thread_id, startedAt)
  const verdict = evaluateCase(row, { route, tasks })
  return {
    id: row.id,
    tier: row.tier,
    input: row.input,
    ok: verdict.ok,
    code: verdict.code,
    detail: verdict.detail,
    action: route.action,
    reason: route.reason,
    promptVersion: route.prompt_version ?? null,
    taskStatuses: tasks.map((task) => task.status),
    receipt: receipts[receipts.length - 1] ?? '',
    startedAt,
  }
}

const results = []
console.log(`l3-live: 选中 ${cases.length} 条（seed=${seed}，chat=${chatId}）`)
for (let index = 0; index < cases.length; index += 1) {
  const row = cases[index]
  // A live task makes the host anchor the next message to it, so wait first.
  if (idleWait && !(await waitIdle())) {
    for (const rest of cases.slice(index)) {
      const detail = `线程仍有未收敛任务，等待 ${idleTimeoutSeconds}s 后停止发送`
      results.push({ id: rest.id, tier: rest.tier, input: rest.input, ok: false, code: 'thread-busy', detail })
      console.log(`FAIL  ${rest.id} ${rest.tier}  thread-busy  未发送（线程忙）`)
    }
    break
  }
  const result = await runCase(row)
  results.push(result)
  const mark = result.ok ? 'PASS' : 'FAIL'
  console.log(`${mark}  ${result.id} ${row.tier}  ${result.code}  ${result.detail}`)
  if (!result.ok) {
    console.log(`      input: ${result.input}`)
    if (result.receipt !== '') console.log(`      receipt: ${result.receipt.replace(/\n/g, ' / ').slice(0, 160)}`)
  }
  await sleep(gapMs)
}
db.close()

const failed = results.filter((item) => !item.ok)
const silent = results.filter((item) => item.code === 'silent-execute')
const summary = {
  sampled: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  silentExecute: silent.length,
  seed,
  chatId,
  results,
}

if (jsonOutput) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log('')
  console.log(`l3-live: ${summary.passed}/${summary.sampled} passed · ${summary.failed} failed · silent-execute=${summary.silentExecute}`)
  if (failed.length > 0) {
    console.log('失败项：')
    for (const item of failed) console.log(`- ${item.id} ${item.tier} ${item.code}: ${item.detail}`)
  }
}

process.exit(failed.length === 0 ? 0 : 1)
