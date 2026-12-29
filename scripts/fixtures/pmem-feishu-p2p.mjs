#!/usr/bin/env node
/**
 * Feishu p2p P-MEM smoke (docs/35 §8.10): send as owner → inbox → route → outbox.
 *
 * Manual only: needs `lark-cli` user auth, the running deployment and production DB.
 *
 *   node scripts/fixtures/pmem-feishu-p2p.mjs \\
 *     --chat-id <test-session-oc_…> \\
 *     --env-file /path/to/serve.env
 *
 * Prefer `DSH_WFXM_PMEM_CHAT_ID` or a dedicated p2p test chat — not the owner's
 * primary Feishu session (PMEM can run several minutes).
 *
 * Defaults: project A `dsh-wfxm`, expected root `/home/ailearn/projects/dsh-wfxm`,
 * cross-project probe names agent-rag port; leak check for `8787`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  buildPmemFeishuSteps,
  decideAgentRagSlotWrite,
  judgeAgentRagProjectHit,
  judgeAgentRagProjectRoot,
  judgeAgentRagUserHit,
  judgeConfirmedProposalRow,
  judgePendingProposalRow,
  PMEM_PROJECT_SENTINEL_PORT,
  PMEM_PROPOSAL_CHAIN_SENTINEL,
} from '../lib/pmem-feishu-p2p.mjs'
import { parseSendOutput } from '../l3-live-lib.mjs'

const fixtureRoot = dirname(fileURLToPath(import.meta.url))

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const flag = (name) => args.includes(`--${name}`)

if (flag('help')) {
  console.log([
    'usage: node scripts/fixtures/pmem-feishu-p2p.mjs --chat-id <oc_…> [--env-file serve.env]',
    '       [--db <ops.sqlite>] [--project-a dsh-wfxm] [--project-b agent-rag]',
    '       [--expected-root <path>] [--leak-port 8787] [--no-project-write] [--no-proposal-chain] [--timeout 120] [--gap 2500] [--json]',
  ].join('\n'))
  process.exit(0)
}

function fail(message) {
  console.error(`pmem-feishu-p2p: ${message}`)
  process.exit(2)
}

function loadEnvFile(path) {
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  // lark-cli resolves ~/.lark-cli and ~/.local/share/lark-cli from HOME; agent shells
  // sometimes omit or mis-set it, which surfaces as config not_configured.
  const home = env.HOME?.trim()
  if (home === undefined || home === '') env.HOME = homedir()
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

const envFile = option('env-file', process.env.DSH_WFXM_ENV_FILE ?? '')
const env = loadEnvFile(envFile)
const chatId = option('chat-id', process.env.DSH_WFXM_PMEM_CHAT_ID ?? '')
const projectA = option('project-a', 'dsh-wfxm')
const projectB = option('project-b', 'agent-rag')
const expectedRoot = option('expected-root', '/home/ailearn/projects/dsh-wfxm')
const leakPort = option('leak-port', '8787')
const gapMs = Number(option('gap', '2500'))
const timeoutMs = Number(option('timeout', '120')) * 1000
const jsonOutput = flag('json')
const withProjectScopeWrite = !flag('no-project-write')
const withProposalChain = !flag('no-proposal-chain')

const dataDir = option('data-dir', env.DSH_WFXM_DATA_DIR ?? '')
const dbPath = resolve(option('db', env.DSH_WFXM_DB ?? (dataDir === '' ? '' : join(dataDir, 'ops.sqlite'))))
if (chatId === '') fail('缺少 --chat-id（或 DSH_WFXM_PMEM_CHAT_ID）')
if (!existsSync(dbPath)) fail(`数据库不存在：${dbPath}`)

const steps = buildPmemFeishuSteps({
  projectA,
  projectB,
  expectedRoot,
  leakPort,
  withProjectScopeWrite,
  withProposalChain,
})

function readToken(env) {
  const direct = env.DSH_WFXM_AGENT_RAG_TOKEN?.trim() ?? ''
  if (direct !== '') return direct
  const file = env.DSH_WFXM_AGENT_RAG_TOKEN_FILE?.trim() ?? ''
  if (file === '' || !existsSync(file)) return ''
  return readFileSync(file, 'utf8').trim()
}

async function agentRagRecallSlot(env, { projectId, scope, kind }) {
  const url = (env.DSH_WFXM_AGENT_RAG_URL ?? '').replace(/\/$/, '')
  const token = readToken(env)
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim() ?? 'owner'
  if (url === '' || token === '') {
    return { ok: false, hits: [], detail: 'agent-rag url/token missing' }
  }
  const response = await fetch(`${url}/v1/recall`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      ownerId: owner,
      text: '',
      kinds: [kind],
      limit: 50,
      ...(scope === 'project' && projectId !== null && projectId !== undefined ? { projectId } : {}),
    }),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    return { ok: false, hits: [], detail: `recall HTTP ${response.status}` }
  }
  const payload = await response.json()
  const raw = Array.isArray(payload.hits) ? payload.hits : []
  const hits = raw.map((entry) => {
    const record = typeof entry === 'object' && entry !== null && entry.record != null ? entry.record : entry
    if (typeof record !== 'object' || record === null) return null
    return {
      id: typeof record.id === 'string' ? record.id : '',
      scope: record.scope === 'project' ? 'project' : 'user',
      kind: typeof record.kind === 'string' ? record.kind : '',
      title: typeof record.title === 'string' ? record.title : '',
      text: typeof record.text === 'string' ? record.text : '',
    }
  }).filter((hit) => hit !== null)
  return { ok: true, hits, detail: `${hits.length} slot hits` }
}

async function resolveAgentRagProjectId(env, project) {
  const url = (env.DSH_WFXM_AGENT_RAG_URL ?? '').replace(/\/$/, '')
  const token = readToken(env)
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim() ?? 'owner'
  if (url === '' || token === '' || project === null || project === undefined) return project?.id ?? null
  try {
    const response = await fetch(`${url}/v1/projects/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ ownerId: owner, localPath: project.root_path, name: project.name }),
      signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) return project.id
    const payload = await response.json()
    const resolved = payload?.project?.projectId
    return typeof resolved === 'string' && resolved !== '' ? resolved : project.id
  } catch {
    return project.id
  }
}

async function agentRagRemember(env, { projectId, scope, kind, title, text }) {
  const url = (env.DSH_WFXM_AGENT_RAG_URL ?? '').replace(/\/$/, '')
  const token = readToken(env)
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim() ?? 'owner'
  if (url === '' || token === '') {
    return { ok: false, recordId: null, detail: 'agent-rag url/token missing' }
  }
  // docs/36 §3.5: same slot must not accumulate duplicates on every rerun.
  let slot = { ok: false, hits: [], detail: 'slot lookup skipped' }
  try {
    slot = await agentRagRecallSlot(env, { projectId, scope, kind })
  } catch (error) {
    slot = { ok: false, hits: [], detail: `slot lookup failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  const decision = slot.ok
    ? decideAgentRagSlotWrite(slot.hits, { scope, kind, title, text })
    : { action: 'write', recordId: null }
  if (decision.action === 'reuse') {
    return {
      ok: true,
      recordId: decision.recordId,
      detail: `reused existing record ${decision.recordId}`,
    }
  }
  if (decision.action === 'revise') {
    const response = await fetch(`${url}/v1/revise`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ownerId: owner,
        id: decision.recordId,
        ...(scope === 'project' && projectId !== null && projectId !== undefined ? { projectId } : {}),
        patch: { text },
      }),
      signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return { ok: false, recordId: null, detail: `revise HTTP ${response.status} ${body.slice(0, 120)}` }
    }
    const payload = await response.json()
    const record = payload?.record
    const recordId = typeof record?.id === 'string' ? record.id : null
    return {
      ok: recordId !== null,
      recordId,
      detail: recordId === null ? 'revise response missing record.id' : `revised ${recordId}`,
    }
  }
  const response = await fetch(`${url}/v1/remember`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      ownerId: owner,
      scope,
      kind,
      title,
      text,
      ...(projectId === null || projectId === undefined ? {} : { projectId }),
    }),
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    return { ok: false, recordId: null, detail: `remember HTTP ${response.status} ${body.slice(0, 120)}` }
  }
  const payload = await response.json()
  const record = payload?.record
  const recordId = typeof record?.id === 'string' ? record.id : null
  return {
    ok: recordId !== null,
    recordId,
    detail: recordId === null ? 'remember response missing record.id' : `stored ${recordId}`,
  }
}

async function agentRagRecall(env, { projectId, text }) {
  const url = (env.DSH_WFXM_AGENT_RAG_URL ?? '').replace(/\/$/, '')
  const token = readToken(env)
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim() ?? 'owner'
  if (url === '' || token === '') return { ok: false, hits: [], detail: 'agent-rag url/token missing' }
  const response = await fetch(`${url}/v1/recall`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      ownerId: owner,
      text,
      limit: 8,
      ...(projectId === null || projectId === undefined ? {} : { projectId }),
    }),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    return { ok: false, hits: [], detail: `recall HTTP ${response.status}` }
  }
  const payload = await response.json()
  const raw = Array.isArray(payload.hits) ? payload.hits : []
  const hits = raw.map((entry) => {
    const record = typeof entry === 'object' && entry !== null && entry.record != null ? entry.record : entry
    if (typeof record !== 'object' || record === null) return null
    const text = typeof record.text === 'string' ? record.text : ''
    const scope = record.scope === 'project' ? 'project' : 'user'
    return text === '' ? null : { scope, text }
  }).filter((h) => h !== null)
  return { ok: true, hits, detail: `${hits.length} hits` }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function waitFor(read, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = read()
    if (value !== null && value !== undefined) return value
    await sleep(800)
  }
  return null
}

function send(text) {
  const stdout = execFileSync('lark-cli', [
    'im', '+messages-send', '--as', 'user', '--chat-id', chatId, '--text', text, '--format', 'json',
  ], { encoding: 'utf8', timeout: 45_000, env: { ...env, LD_LIBRARY_PATH: undefined } })
  return parseSendOutput(stdout)
}

const db = new DatabaseSync(dbPath, { readOnly: true })
const projectARow = db.prepare('select id, name, root_path from projects where name = ? limit 1').get(projectA) ?? null
const projectAId = projectARow?.id ?? null
const agentRagProjectId = projectAId === null ? null : await resolveAgentRagProjectId(env, projectARow)
const inboxStmt = db.prepare(
  "select id, msg_id, thread_id from inbox where json_extract(content_json, '$.externalMsgId') = ? order by received_at desc limit 1",
)
const routeStmt = db.prepare(
  'select action, reason, thread_id, prompt_version from route_decisions where trigger_id = ? order by created_at desc limit 1',
)
const receiptStmt = db.prepare(
  'select payload_json from outbox where reply_to_msg_id = ? or (thread_id = ? and created_at >= ?) order by created_at asc limit 8',
)
const liveStmt = db.prepare(
  "select id from tasks where status in ('queued','running','waiting_input','waiting_approval')",
)
const pendingProposalStmt = db.prepare(
  "select id, status, value_json from memory_proposals where status='pending' and value_json like ? and created_at >= ? order by created_at desc limit 1",
)
/** auto-extract 会对相同内容返回 `already-pending`，重跑真机时复用仍在 TTL 内的卡片。 */
const pendingProposalAnyStmt = db.prepare(
  "select id, status, value_json from memory_proposals where status='pending' and value_json like ? order by created_at desc limit 1",
)
const proposalByIdStmt = db.prepare(
  'select id, status, value_json from memory_proposals where id = ? limit 1',
)

function proposalValue(row) {
  if (row === null || row === undefined) return ''
  try {
    const parsed = JSON.parse(row.value_json ?? '')
    return typeof parsed === 'string' ? parsed : String(parsed)
  } catch {
    return typeof row.value_json === 'string' ? row.value_json : ''
  }
}

function proposalRowForJudge(row) {
  if (row === null) return null
  return { id: row.id, status: row.status, value: proposalValue(row) }
}

let proposalIdForChain = null

async function waitIdle() {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (liveStmt.all().length === 0) return true
    await sleep(2000)
  }
  return false
}

const results = []
const sinceMark = new Date().toISOString()

for (const step of steps) {
  if (!(await waitIdle())) {
    results.push({ id: step.id, ok: false, detail: 'thread-busy: prior task still live' })
    break
  }
  await sleep(gapMs)
  const startedAt = new Date().toISOString()

  if (step.agentRagRemember) {
    if (projectAId === null) {
      results.push({ id: step.id, ok: false, detail: `project ${projectA} not in DB` })
      break
    }
    const remember = await agentRagRemember(env, {
      ...step.agentRagRemember,
      projectId: agentRagProjectId,
    })
    const verdict = await Promise.resolve(step.judge({ remember }))
    results.push({
      id: step.id,
      input: 'agent-rag POST /v1/remember',
      ...verdict,
      detail: `${verdict.detail}; ${remember.detail}`,
    })
    if (!verdict.ok) break
    if (step.checkAgentRagAfter && withProjectScopeWrite) {
      await sleep(1500)
      const recalled = await agentRagRecall(env, {
        projectId: agentRagProjectId,
        text: `集成测试哨兵端口 ${PMEM_PROJECT_SENTINEL_PORT}`,
      })
      const ragVerdict = judgeAgentRagProjectHit(recalled.hits, PMEM_PROJECT_SENTINEL_PORT)
      results.push({
        id: `${step.id}-rag`,
        input: 'agent-rag POST /v1/recall (project)',
        ...ragVerdict,
        detail: `${ragVerdict.detail}; ${recalled.detail}`,
      })
    }
    if (step.checkProjectRootAfter && withProjectScopeWrite) {
      await sleep(1500)
      const recalled = await agentRagRecall(env, {
        projectId: agentRagProjectId,
        text: '本项目仓库根目录',
      })
      const ragVerdict = judgeAgentRagProjectRoot(recalled.hits, expectedRoot)
      results.push({
        id: `${step.id}-rag`,
        input: 'agent-rag POST /v1/recall (project root)',
        ...ragVerdict,
        detail: `${ragVerdict.detail}; ${recalled.detail}`,
      })
    }
    continue
  }

  if (step.text === '__PROPOSAL_CONFIRM__' && proposalIdForChain === null) {
    results.push({ id: step.id, ok: false, detail: 'missing proposal id from PMEM-P1-db' })
    break
  }
  const outboundText = step.text === '__PROPOSAL_CONFIRM__'
    ? `记住 ${proposalIdForChain}`
    : step.text
  let sent
  try {
    sent = send(outboundText)
  } catch (error) {
    results.push({ id: step.id, ok: false, detail: `send failed: ${error instanceof Error ? error.message : String(error)}` })
    break
  }
  if (!sent.ok) {
    results.push({ id: step.id, ok: false, detail: `send failed: ${sent.error}` })
    break
  }

  const inbox = await waitFor(() => inboxStmt.get(sent.messageId) ?? null, timeoutMs)
  if (inbox === null) {
    results.push({ id: step.id, ok: false, detail: `no inbox for ${sent.messageId}` })
    continue
  }
  const route = await waitFor(() => routeStmt.get(inbox.id) ?? null, timeoutMs)
  const receipts = []
  if (route !== null) {
    await waitFor(() => {
      const rows = receiptStmt.all(sent.messageId, route.thread_id ?? inbox.thread_id, startedAt)
      const texts = rows.map((row) => {
        try {
          const payload = JSON.parse(row.payload_json)
          return typeof payload.text === 'string' ? payload.text : ''
        } catch {
          return ''
        }
      }).filter((t) => t !== '')
      if (texts.length > 0) receipts.push(...texts)
      return texts.length > 0 ? texts : null
    }, timeoutMs)
  }
  await waitIdle()
  const verdict = await Promise.resolve(step.judge({ receipts, route, inbox }))
  const row = {
    id: step.id,
    input: outboundText,
    ...verdict,
    action: route?.action,
    messageId: sent.messageId,
  }
  results.push(row)
  if (step.captureProposalSentinel) {
    const sentinel = step.captureProposalSentinel
    const pending = await waitFor(() => {
      const fresh = pendingProposalStmt.get(`%${sentinel}%`, startedAt)
      if (fresh !== undefined) return fresh
      return pendingProposalAnyStmt.get(`%${sentinel}%`) ?? null
    }, timeoutMs)
    const rag = judgePendingProposalRow(proposalRowForJudge(pending), sentinel)
    results.push({ id: `${step.id}-db`, input: 'memory_proposals pending', ...rag })
    if (pending?.id) proposalIdForChain = pending.id
  }
  if (step.afterConfirmProposal && proposalIdForChain !== null) {
    await sleep(2000)
    const confirmed = await waitFor(() => {
      const found = proposalByIdStmt.get(proposalIdForChain)
      return found?.status === 'confirmed' ? proposalRowForJudge(found) : null
    }, timeoutMs)
    const dbVerdict = judgeConfirmedProposalRow(confirmed)
    results.push({ id: `${step.id}-db`, input: 'memory_proposals confirmed', ...dbVerdict })
    const recalled = await agentRagRecall(env, {
      projectId: null,
      text: PMEM_PROPOSAL_CHAIN_SENTINEL,
    })
    const ragVerdict = judgeAgentRagUserHit(recalled.hits, PMEM_PROPOSAL_CHAIN_SENTINEL)
    results.push({
      id: `${step.id}-rag`,
      input: 'agent-rag POST /v1/recall (user)',
      ...ragVerdict,
      detail: `${ragVerdict.detail}; ${recalled.detail}`,
    })
  }
  if (step.checkAgentRagAfter && withProjectScopeWrite && projectAId !== null) {
    await sleep(1500)
    const recalled = await agentRagRecall(env, {
      projectId: agentRagProjectId,
      text: `集成测试哨兵端口 ${PMEM_PROJECT_SENTINEL_PORT}`,
    })
    const ragVerdict = judgeAgentRagProjectHit(recalled.hits, PMEM_PROJECT_SENTINEL_PORT)
    results.push({
      id: `${step.id}-rag`,
      input: 'agent-rag POST /v1/recall (project)',
      ...ragVerdict,
      detail: `${ragVerdict.detail}; ${recalled.detail}`,
    })
  }
  if (step.checkProjectRootAfter && withProjectScopeWrite && projectAId !== null) {
    await sleep(1500)
    const recalled = await agentRagRecall(env, {
      projectId: agentRagProjectId,
      text: '本项目仓库根目录',
    })
    const ragVerdict = judgeAgentRagProjectRoot(recalled.hits, expectedRoot)
    results.push({
      id: `${step.id}-rag`,
      input: 'agent-rag POST /v1/recall (project root)',
      ...ragVerdict,
      detail: `${ragVerdict.detail}; ${recalled.detail}`,
    })
  }
}

db.close()

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed

if (jsonOutput) {
  console.log(JSON.stringify({
    ok: failed === 0,
    chatId,
    dbPath,
    fixture: join(fixtureRoot, 'pmem-feishu-p2p.mjs'),
    since: sinceMark,
    passed,
    failed,
    results,
  }, null, 2))
} else {
  for (const row of results) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.id}  ${row.detail ?? ''}`)
  }
  console.log(`\npmem-feishu-p2p: ${passed} passed, ${failed} failed (since ${sinceMark})`)
}

process.exit(failed > 0 ? 1 : 0)
