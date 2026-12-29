import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DatabaseConstructor from 'better-sqlite3'
import {
  MEMORY_TOOL_RISK,
  MemoryError,
  DESK_MEMORY_LIMIT,
  apply,
  checkFacts,
  createAgentRagProvider,
  createLocalMemoryProvider,
  createMemoryProvider,
  createMemoryReadPort,
  createMemoryStore,
  createPathProbe,
  createProjectLookupPort,
  readMemoryProviderConfig,
  formatFactHealth,
  formatPendingProposals,
  gateFact,
  prepareFact,
  projectMemoryContext,
  registerMemoryTools,
  reconcileAgentRagConfirmedProposals,
  resolveMemoryProposal,
  formatAgentRagProposalReconcile,
  checkAgentRagOpsHealth,
  formatAgentRagOpsHealth,
  createAgentRagRecordStateProbe,
  fetchAgentRagAuditRun,
  fetchAgentRagSlotConflicts,
  memoryDbPath,
  assembleTaskMemoryView,
  finalizeTaskMemoryContext,
  resolveDeskRecordIdsForTask,
  wrapMemoryReadPortWithLedger,
  takePendingDeskMemoryRecordIds,
  extractDocConclusions,
} from '../lib/index.js'
// Cross-module acceptance only: the real port must satisfy ①'s resolver (11 §5.3.1).
import { resolveProject } from '@dsh-wfxm/gateway'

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

const dir = mkdtempSync(join(tmpdir(), 'knowledge-'))
const dbPath = join(dir, 'ops.sqlite')
const existingPath = mkdtempSync(join(tmpdir(), 'knowledge-path-'))
const missingPath = join(dir, 'does-not-exist')

const now = new Date('2026-11-09T08:00:00.000Z')
const store = createMemoryStore(dbPath)

const envFact = (overrides = {}) => ({
  subject: 'dsh-wfxm',
  predicate: 'package-manager',
  value: 'pnpm',
  kind: 'environment',
  source: 'observed',
  evidence: { probe: 'package-manager', value: 'pnpm' },
  ...overrides,
})

await check('memoryDbPath follows AUDIT_DB → DSH_WFXM_DB → DATA_DIR → DSH_HOME', () => {
  const keys = ['DSH_WFXM_AUDIT_DB', 'DSH_WFXM_DB', 'DSH_WFXM_DATA_DIR', 'DSH_HOME']
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  try {
    for (const key of keys) delete process.env[key]
    process.env.DSH_WFXM_AUDIT_DB = '/tmp/audit.sqlite'
    assert.equal(memoryDbPath(), '/tmp/audit.sqlite')
    delete process.env.DSH_WFXM_AUDIT_DB
    process.env.DSH_WFXM_DB = '/tmp/biz.sqlite'
    assert.equal(memoryDbPath(), '/tmp/biz.sqlite')
    delete process.env.DSH_WFXM_DB
    process.env.DSH_WFXM_DATA_DIR = '/tmp/wfxm-data'
    assert.equal(memoryDbPath(), join('/tmp/wfxm-data', 'ops.sqlite'))
    return true
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})

await check('migration creates projects, memory_facts, memory_edges', () => {
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name)
  const version = db
    .prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE module = ?')
    .get('memory')
  db.close()
  return names.includes('projects')
    && names.includes('memory_facts')
    && names.includes('memory_edges')
    && names.includes('project_aliases')
    && names.includes('memory_proposals')
    && names.includes('session_turns')
    && names.includes('session_turns_fts')
    && names.includes('capabilities')
    && names.includes('capability_audit')
    && names.includes('capability_proposals')
    && names.includes('memory_turn_ledger')
    && names.includes('schema_migrations')
    && version.version === 12
})

await check('migration is idempotent on reopen', () => {
  const again = createMemoryStore(dbPath)
  const ok = again.listProjects().length === 0
  again.close()
  return ok
})

await check('projects upsert / get / archive', () => {
  const created = store.upsertProject({ name: 'dsh-wfxm', rootPath: '/home/ailearn/projects/dsh-wfxm' })
  const updated = store.upsertProject({
    name: 'dsh-wfxm',
    rootPath: '/srv/dsh-wfxm',
    defaultExpert: 'ops',
    verifyCmd: 'pnpm verify',
  })
  const byName = store.getProjectByName('dsh-wfxm')
  const archived = store.archiveProject(created.id)
  const visible = store.listProjects().some((project) => project.id === created.id)
  const all = store.listProjects({ includeArchived: true }).some((project) => project.id === created.id)
  return created.id === updated.id
    && updated.rootPath === '/srv/dsh-wfxm'
    && byName?.defaultExpert === 'ops'
    && byName?.verifyCmd === 'pnpm verify'
    && archived
    && visible === false
    && all
})

await check('environment fact without evidence is rejected', () => {
  try {
    prepareFact({ ...envFact(), evidence: null }, now)
    return false
  } catch (error) {
    return error instanceof MemoryError && error.code === 'evidence-required'
  }
})

await check('preference fact needs no evidence', () => {
  const { fact } = prepareFact({
    subject: 'owner',
    predicate: 'reply-style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  }, now)
  return fact.kind === 'preference' && fact.evidence === null
})

await check('scope=project requires projectId', () => {
  try {
    prepareFact({ ...envFact(), scope: 'project' }, now)
    return false
  } catch (error) {
    return error instanceof MemoryError && error.code === 'missing-project'
  }
})

await check('inferred needs confidence in (0, 1]', () => {
  let missing = false
  let outOfRange = false
  try {
    prepareFact({ ...envFact(), source: 'inferred' }, now)
  } catch (error) {
    missing = error instanceof MemoryError && error.code === 'confidence-required'
  }
  try {
    prepareFact({ ...envFact(), source: 'inferred', confidence: 1.5 }, now)
  } catch (error) {
    outOfRange = error instanceof MemoryError && error.code === 'invalid-confidence'
  }
  return missing && outOfRange
})

await check('probe output is truncated to 200 chars', () => {
  const long = 'x'.repeat(500)
  const { fact } = prepareFact(envFact({ evidence: { probe: 'package-manager', value: long } }), now)
  return fact.evidence.value.length === 200
})

await check('secrets in value and evidence are masked before storage', () => {
  // 运行时拼接假 key，避免源码里出现完整形态被 secret scanning 拦下。
  const fakeKey = 'sk-' + 'abcdefghijklmnopqrstuvwx'
  const { fact, redactions } = prepareFact(envFact({
    value: `token ${fakeKey}`,
    evidence: { probe: 'package-manager', value: 'Authorization: Bearer abcdefghijklmnopqrstuvwx' },
  }), now)
  return redactions.length >= 2
    && !fact.value.includes(fakeKey)
    && fact.value.includes('[redacted:api-key:')
    && !fact.evidence.value.includes('abcdefghijklmnopqrstuvwx')
})

await check('fingerprint is derived when omitted', () => {
  const { fact } = prepareFact(envFact(), now)
  return typeof fact.evidence.fingerprint === 'string' && fact.evidence.fingerprint.length === 16
})

const first = store.insertFact(prepareFact(envFact(), now).fact)
const second = store.insertFact(prepareFact(envFact({ value: 'npm' }), now).fact)

await check('supersede keeps history and hides the old row', () => {
  const ok = store.supersedeFact(first.id, second.id)
  const live = store.liveFacts({ subject: 'dsh-wfxm' })
  const old = store.getFact(first.id)
  return ok
    && live.length === 1
    && live[0].id === second.id
    && old?.supersededBy === second.id
})

await check('superseding an already superseded row is a no-op', () => {
  return store.supersedeFact(first.id, second.id) === false
})

await check('liveFacts filters by predicate and limit', () => {
  const project = store.upsertProject({ name: 'p2', rootPath: '/tmp/p2' })
  store.insertFact(prepareFact(envFact({
    scope: 'project',
    projectId: project.id,
    subject: 'p2',
    predicate: 'path',
    value: '/tmp/p2',
    evidence: { probe: 'path', value: '/tmp/p2' },
  }), now).fact)
  const byPredicate = store.liveFacts({ predicate: 'path' })
  const byProject = store.liveFacts({ projectId: project.id })
  const limited = store.liveFacts({ limit: 1 })
  return byPredicate.length === 1
    && byProject.length === 1
    && limited.length === 1
})

await check('touchInjected records the injection and skips superseded rows', () => {
  const stamp = '2026-11-09T09:00:00.000Z'
  const touched = store.touchInjected([second.id, first.id], stamp)
  return touched === 1
    && store.getFact(second.id)?.lastInjectedAt === stamp
    && store.getFact(first.id)?.lastInjectedAt === null
})

await check('gate accepts when the probe agrees', async () => {
  const fact = prepareFact(envFact({ value: '/tmp', evidence: { probe: 'path', value: '/tmp' } }), now).fact
  const result = await gateFact(fact, { probe: createPathProbe() })
  return result.decision === 'accept' && result.verification === 'match'
})

await check('gate rejects a contradiction', async () => {
  const fact = prepareFact(envFact({ value: missingPath, evidence: { probe: 'path', value: missingPath } }), now).fact
  const result = await gateFact(fact, { probe: createPathProbe() })
  return result.decision === 'reject' && result.verification === 'unverified'
})

await check('gate treats a throwing probe as unverified (fail-soft)', async () => {
  const fact = prepareFact(envFact({ value: '/tmp', evidence: { probe: 'path', value: '/tmp' } }), now).fact
  const result = await gateFact(fact, {
    probe: () => { throw new Error('boom') },
  })
  return result.decision === 'accept-unverified' && result.verification === 'unverified'
})

await check('gate skips predicates outside the whitelist', async () => {
  let called = 0
  const fact = prepareFact(envFact({
    predicate: 'mood',
    evidence: { probe: 'mood', value: 'calm' },
  }), now).fact
  const result = await gateFact(fact, {
    probe: () => { called += 1; return { status: 'match' } },
  })
  return called === 0 && result.decision === 'accept-unverified'
})

await check('gate never probes a preference fact', async () => {
  let called = 0
  const fact = prepareFact({
    subject: 'owner',
    predicate: 'reply-style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  }, now).fact
  const result = await gateFact(fact, { probe: () => { called += 1; return { status: 'mismatch' } } })
  return called === 0 && result.decision === 'accept'
})

await check('health reports conflicts without choosing one', async () => {
  const s = createMemoryStore(join(dir, 'conflict.sqlite'))
  const key = envFact()
  s.insertFact(prepareFact(key, now).fact)
  s.insertFact(prepareFact(key, now).fact)
  const report = await checkFacts({ store: s, now })
  s.close()
  return report.counts.conflict === 2 && report.status === 'warn'
})

await check('health reports orphan facts', async () => {
  const s = createMemoryStore(join(dir, 'orphan.sqlite'))
  s.insertFact(prepareFact(envFact({ scope: 'project', projectId: 'ghost' }), now).fact)
  const report = await checkFacts({ store: s, now })
  s.close()
  return report.counts.orphan === 1
})

await check('health reports expired facts', async () => {
  const s = createMemoryStore(join(dir, 'expired.sqlite'))
  const old = '2026-01-01T00:00:00.000Z'
  s.insertFact(prepareFact(envFact({
    validFrom: old,
    evidence: { probe: 'package-manager', value: 'pnpm', observedAt: old },
  }), new Date('2026-11-09T00:00:00.000Z')).fact)
  const report = await checkFacts({ store: s, now: new Date('2026-11-09T00:00:00.000Z') })
  s.close()
  return report.counts.expired === 1
})

await check('unavailable probes are counted, not reported stale', async () => {
  const s = createMemoryStore(join(dir, 'stale.sqlite'))
  const probe = createPathProbe()
  s.insertFact(prepareFact(envFact({
    subject: 'gone',
    predicate: 'path',
    value: '/tmp',
    evidence: { probe: 'path', value: '/tmp' },
  }), now).fact)
  s.insertFact(prepareFact(envFact({
    subject: 'host',
    predicate: 'port',
    value: '8080',
    evidence: { probe: 'port', value: '8080' },
  }), now).fact)
  const report = await checkFacts({ store: s, now, probe })
  s.close()
  return report.counts.stale === 0
    && report.probeUnavailable === 1
    && report.findings.every((finding) => finding.check !== 'stale')
})

await check('a path fact that disappeared is reported stale', async () => {
  const s = createMemoryStore(join(dir, 'stale2.sqlite'))
  const fact = s.insertFact(prepareFact(envFact({
    subject: 'old-dir',
    predicate: 'path',
    value: existingPath,
    evidence: { probe: 'path', value: existingPath },
  }), now).fact)
  // Point the stored observation at a path that does not exist any more.
  s.close()
  const db = new DatabaseConstructor(join(dir, 'stale2.sqlite'))
  db.prepare('UPDATE memory_facts SET evidence_json = ? WHERE id = ?').run(
    JSON.stringify({ probe: 'path', value: missingPath, observedAt: now.toISOString(), fingerprint: 'x' }),
    fact.id,
  )
  db.close()
  const reopened = createMemoryStore(join(dir, 'stale2.sqlite'))
  const report = await checkFacts({ store: reopened, now, probe: createPathProbe() })
  reopened.close()
  return report.counts.stale === 1
})

await check('health lists facts not injected for 30 days as review candidates', async () => {
  const s = createMemoryStore(join(dir, 'review.sqlite'))
  const old = '2026-09-01T00:00:00.000Z'
  const stale = s.insertFact(prepareFact(envFact({ subject: 'old' }), now).fact)
  const fresh = s.insertFact(prepareFact(envFact({ subject: 'new' }), now).fact)
  s.touchInjected([stale.id], old)
  s.touchInjected([fresh.id], '2026-11-08T00:00:00.000Z')
  const report = await checkFacts({ store: s, now: new Date('2026-11-09T00:00:00.000Z') })
  s.close()
  return report.reviewCandidates.length === 1 && report.reviewCandidates[0].factId === stale.id
})

// --- tools -----------------------------------------------------------------

function makeCtx() {
  const registered = []
  return { ctx: { tools: { register: (tool) => registered.push(tool) } }, registered }
}

const { ctx, registered } = makeCtx()
registerMemoryTools(ctx, { store, probe: createPathProbe(), now: () => now })
const tools = new Map(registered.map((tool) => [tool.name, tool]))

await check('registers seventeen tools with their risk baseline', () => {
  return registered.length === 17
    && tools.has('mem_facts')
    && tools.has('mem_recall')
    && tools.has('mem_feedback')
    && tools.has('mem_remember')
    && tools.has('mem_propose')
    && tools.has('mem_doc_propose')
    && tools.has('mem_proposals')
    && tools.has('mem_resolve')
    && tools.has('mem_health')
    && tools.has('mem_provider_health')
    && tools.has('mem_forgotten')
    && tools.has('mem_restore')
    && tools.has('mem_expire')
    && tools.has('mem_compact')
    && tools.has('mem_forget')
    && tools.has('file_ref')
    && tools.has('session_search')
    && MEMORY_TOOL_RISK.mem_facts === 'R0'
    && MEMORY_TOOL_RISK.mem_recall === 'R0'
    && MEMORY_TOOL_RISK.mem_feedback === 'R0'
    && MEMORY_TOOL_RISK.mem_remember === 'R1'
    && MEMORY_TOOL_RISK.mem_propose === 'R1'
    && MEMORY_TOOL_RISK.mem_doc_propose === 'R1'
    && MEMORY_TOOL_RISK.mem_proposals === 'R0'
    && MEMORY_TOOL_RISK.mem_resolve === 'R1'
    && MEMORY_TOOL_RISK.mem_health === 'R0'
    && MEMORY_TOOL_RISK.mem_provider_health === 'R0'
    && MEMORY_TOOL_RISK.mem_forgotten === 'R0'
    && MEMORY_TOOL_RISK.mem_restore === 'R1'
    && MEMORY_TOOL_RISK.mem_expire === 'R1'
    && MEMORY_TOOL_RISK.mem_compact === 'R1'
    && MEMORY_TOOL_RISK.mem_forget === 'R1'
    && MEMORY_TOOL_RISK.file_ref === 'R0'
    && MEMORY_TOOL_RISK.session_search === 'R0'
})

await check('local mem_remember stores project convention/decision kinds', async () => {
  const local = createMemoryStore(join(dir, 'conv-local.sqlite'))
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now })
  const localTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const convention = await localTools.get('mem_remember').execute({
    subject: 'project',
    predicate: 'test-command',
    value: 'pnpm test',
    kind: 'convention',
    source: 'user-confirmed',
    scope: 'project',
    projectId: projId,
  })
  const decision = await localTools.get('mem_remember').execute({
    subject: 'project',
    predicate: 'storage',
    value: 'sqlite',
    kind: 'decision',
    source: 'user-confirmed',
    scope: 'project',
    projectId: projId,
  })
  let rejectedGlobal = false
  try {
    await localTools.get('mem_remember').execute({
      subject: 'project',
      predicate: 'test-command',
      value: 'pnpm test',
      kind: 'convention',
      source: 'user-confirmed',
    })
  } catch (error) {
    rejectedGlobal = error instanceof MemoryError && /project-scoped/.test(error.message)
  }
  const live = local.liveFacts({ scope: 'project', projectId: projId })
  local.close()
  return convention.written === true
    && decision.written === true
    && live.some((fact) => fact.kind === 'convention' && fact.value === 'pnpm test')
    && live.some((fact) => fact.kind === 'decision' && fact.value === 'sqlite')
    && rejectedGlobal
})

await check('local mem_remember accepts kind=preference (dsh owns it without agent-rag)', async () => {
  const local = createMemoryStore(join(dir, 'pref-local.sqlite'))
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now })
  const localTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const result = await localTools.get('mem_remember').execute({
    subject: 'owner',
    predicate: 'reply-style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  })
  const live = local.liveFacts({ scope: 'global' })
  local.close()
  return result.written === true
    && live.some((fact) => fact.kind === 'preference' && fact.value === 'concise')
})

const stubAgentProvider = {
  name: 'agent-rag',
  context: async () => ({ text: null, recordIds: [] }),
  recall: async () => [],
  remember: async (input) => ({ written: true, recordId: `rag-${input.title}`, reason: 'stub' }),
  feedback: async () => ({ accepted: 1, reason: 'stub' }),
}

await check('agent-rag provider rejects kind=preference on propose/resolve', async () => {
  const local = createMemoryStore(join(dir, 'pref-agent.sqlite'))
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now, provider: stubAgentProvider })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const rejected = async (name) => {
    try {
      await agentTools.get(name).execute({
        subject: 'owner',
        predicate: 'reply-style',
        value: 'concise',
        kind: 'preference',
        source: 'inferred',
        confidence: 0.8,
        reason: 'observing the owner',
      })
      return false
    } catch (error) {
      return error instanceof MemoryError && /agent-rag/.test(error.message)
    }
  }
  const proposeRejected = await rejected('mem_propose')
  const remember = await agentTools.get('mem_remember').execute({
    subject: 'owner',
    predicate: 'reply-style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  })
  local.close()
  return proposeRejected && remember.written === false && remember.decision === 'reject'
})

await check('agent-rag mem_resolve confirm writes project convention proposal as convention kind', async () => {
  const local = createMemoryStore(join(dir, 'conv-resolve-agent.sqlite'))
  const remembered = []
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: 'rag-conv-1', reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: local,
    probe: createPathProbe(),
    now: () => now,
    provider,
  })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = '11111111-1111-1111-1111-111111111111'
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'convention',
      value: '本项目默认监听端口 8081',
      kind: 'environment',
      source: 'inferred',
      scope: 'project',
      projectId: projId,
      confidence: 0.7,
      evidence: {
        probe: 'user-utterance',
        value: '本项目默认监听端口 8081',
        observedAt: now.toISOString(),
        fingerprint: 'test',
      },
    }, now).fact,
    reason: 'auto-capture:implicit-project-convention',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const value = await agentTools.get('mem_resolve').execute({ id: pending.id, decision: 'confirm' })
  const factsLeft = local.liveFacts({ scope: 'project', projectId: projId })
  local.close()
  return value.resolved === true
    && value.status === 'confirmed'
    && value.factId === 'rag-conv-1'
    && remembered.length === 1
    && remembered[0].kind === 'convention'
    && remembered[0].scope === 'project'
    && remembered[0].projectId === projId
    && factsLeft.length === 0
})

await check('memory_turn_ledger stores and resolves desk record ids by msg key', () => {
  const s = createMemoryStore(join(dir, 'turn-ledger.sqlite'))
  const at = now.toISOString()
  s.upsertTurnLedger('msg:inbound-1', ['rec-a', 'rec-b'], at)
  const ids = s.getTurnLedger('msg:inbound-1')
  s.close()
  return ids !== null && ids.length === 2 && ids[0] === 'rec-a' && ids[1] === 'rec-b'
})

await check('resolveDeskRecordIdsForTask prefers in-process pending over sqlite ledger', () => {
  const s = createMemoryStore(join(dir, 'resolve-pending.sqlite'))
  s.upsertTurnLedger('msg:om-pending', ['sqlite-only'], now.toISOString())
  const ids = resolveDeskRecordIdsForTask(s, 'om-pending', ['pending-desk'])
  s.close()
  return ids.length === 1 && ids[0] === 'pending-desk'
})

await check('resolveDeskRecordIdsForTask loads turn ledger when pending buffer empty', () => {
  const s = createMemoryStore(join(dir, 'resolve-sqlite.sqlite'))
  s.upsertTurnLedger('msg:inbound-2', ['rec-x'], now.toISOString())
  const ids = resolveDeskRecordIdsForTask(s, 'inbound-2', [])
  s.close()
  return ids.length === 1 && ids[0] === 'rec-x'
})

await check('reconcile retries confirmed agent-rag proposals missing fact_id', async () => {
  const local = createMemoryStore(join(dir, 'conv-reconcile-agent.sqlite'))
  const remembered = []
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: 'rag-reconcile-1', reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const projId = '22222222-2222-2222-2222-222222222222'
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'convention',
      value: '提交前跑 verify-knowledge',
      kind: 'environment',
      source: 'user-confirmed',
      scope: 'project',
      projectId: projId,
      confidence: null,
      evidence: {
        probe: 'user-utterance',
        value: '提交前跑 verify-knowledge',
        observedAt: now.toISOString(),
        fingerprint: 'reconcile-test',
      },
    }, now).fact,
    reason: 'test orphan',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  local.resolveProposal(pending.id, 'confirmed', { at: now.toISOString() })
  const result = await reconcileAgentRagConfirmedProposals({
    store: local,
    provider,
    probe: createPathProbe(),
    now: () => now,
  })
  const row = local.getProposal(pending.id)
  local.close()
  return result.scanned === 1
    && result.fixed === 1
    && row?.factId === 'rag-reconcile-1'
    && remembered.length === 1
    && remembered[0].kind === 'convention'
})

await check('reconcile retires confirmed proposals whose corpus record is gone', async () => {
  const local = createMemoryStore(join(dir, 'conv-drift-expire.sqlite'))
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async () => ({ written: true, recordId: 'rag-new-1', reason: 'stub' }),
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const projId = '44444444-4444-4444-4444-444444444444'
  const insert = (value, fingerprint) => local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'convention',
      value,
      kind: 'environment',
      source: 'user-confirmed',
      scope: 'project',
      projectId: projId,
      confidence: null,
      evidence: {
        probe: 'user-utterance',
        value,
        observedAt: now.toISOString(),
        fingerprint,
      },
    }, now).fact,
    reason: 'test drift',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const gone = insert('提交前跑 verify-knowledge', 'drift-gone')
  local.resolveProposal(gone.id, 'confirmed', { factId: 'rag-gone-1', at: now.toISOString() })
  const alive = insert('提交前跑 check-style', 'drift-alive')
  local.resolveProposal(alive.id, 'confirmed', { factId: 'rag-alive-1', at: now.toISOString() })
  const result = await reconcileAgentRagConfirmedProposals({
    store: local,
    provider,
    probe: createPathProbe(),
    now: () => now,
    recordState: async (id) => (id === 'rag-alive-1' ? 'exists' : 'absent'),
  })
  const goneRow = local.getProposal(gone.id)
  const aliveRow = local.getProposal(alive.id)
  const hint = formatAgentRagProposalReconcile(result)
  local.close()
  return result.expired === 1
    && result.fixed === 0
    && goneRow?.status === 'expired'
    && goneRow?.resolvedAt !== null
    && aliveRow?.status === 'confirmed'
    && hint?.includes('已标 expired')
})

await check('reconcile keeps proposals when corpus answer is unknown', async () => {
  const local = createMemoryStore(join(dir, 'conv-drift-unknown.sqlite'))
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async () => ({ written: true, recordId: 'rag-new-2', reason: 'stub' }),
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'convention',
      value: '提交前跑 lint',
      kind: 'environment',
      source: 'user-confirmed',
      scope: 'project',
      projectId: '55555555-5555-5555-5555-555555555555',
      confidence: null,
      evidence: {
        probe: 'user-utterance',
        value: '提交前跑 lint',
        observedAt: now.toISOString(),
        fingerprint: 'drift-unknown',
      },
    }, now).fact,
    reason: 'test unknown',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  local.resolveProposal(pending.id, 'confirmed', { factId: 'rag-unknown-1', at: now.toISOString() })
  const result = await reconcileAgentRagConfirmedProposals({
    store: local,
    provider,
    probe: createPathProbe(),
    now: () => now,
    recordState: async () => 'unknown',
  })
  const row = local.getProposal(pending.id)
  local.close()
  return result.expired === 0
    && result.errors.length === 0
    && row?.status === 'confirmed'
})

await check('confirm retires earlier confirmed proposal in the same slot', async () => {
  const local = createMemoryStore(join(dir, 'conv-slot-retire.sqlite'))
  let seq = 0
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async () => {
      seq += 1
      return { written: true, recordId: `rec-${seq}`, reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const insertPreference = (value) => local.insertProposal({
    fact: prepareFact({
      subject: 'owner',
      predicate: 'response_style',
      value,
      kind: 'preference',
      source: 'user-confirmed',
      scope: 'global',
      projectId: null,
      confidence: 0.9,
      evidence: null,
    }, now).fact,
    reason: 'test slot retire',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const first = insertPreference('简洁')
  const second = insertPreference('详细')
  const other = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'convention',
      value: '提交前跑 lint',
      kind: 'environment',
      source: 'user-confirmed',
      scope: 'project',
      projectId: '66666666-6666-6666-6666-666666666666',
      confidence: null,
      evidence: {
        probe: 'user-utterance',
        value: '提交前跑 lint',
        observedAt: now.toISOString(),
        fingerprint: 'slot-other',
      },
    }, now).fact,
    reason: 'test other slot',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const deps = { store: local, provider, probe: createPathProbe(), now: () => now }
  await resolveMemoryProposal(deps, { id: first.id, decision: 'confirm' })
  await resolveMemoryProposal(deps, { id: other.id, decision: 'confirm' })
  await resolveMemoryProposal(deps, { id: second.id, decision: 'confirm' })
  const firstRow = local.getProposal(first.id)
  const secondRow = local.getProposal(second.id)
  const otherRow = local.getProposal(other.id)
  local.close()
  return firstRow?.status === 'expired'
    && firstRow?.resolvedAt !== null
    && secondRow?.status === 'confirmed'
    && secondRow?.factId === 'rec-3'
    && otherRow?.status === 'confirmed'
})

await check('proposal confirm reuses live local fact with same normalized value', async () => {
  const local = createMemoryStore(join(dir, 'conv-live-dedupe.sqlite'))
  const at = new Date('2026-12-29T00:00:00.000Z')
  const liveFact = local.insertFact(prepareFact({
    subject: 'owner',
    predicate: 'response_style',
    value: '回复简短一点',
    kind: 'preference',
    source: 'inferred',
    scope: 'global',
    projectId: null,
    confidence: 0.8,
    evidence: null,
  }, at).fact)
  const proposal = local.insertProposal({
    fact: prepareFact({
      subject: 'owner',
      predicate: 'response_style',
      value: '回复简短一点。',
      kind: 'preference',
      source: 'inferred',
      scope: 'global',
      projectId: null,
      confidence: 0.8,
      evidence: null,
    }, at).fact,
    reason: 'test cross-channel live duplicate',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const result = await resolveMemoryProposal({ store: local, now: () => at }, {
    id: proposal.id,
    decision: 'confirm',
  })
  const live = local.liveFacts({ scope: 'global', subject: 'owner', predicate: 'response_style' })
  const row = local.getProposal(proposal.id)
  local.close()
  return result.resolved
    && result.status === 'confirmed'
    && result.factId === liveFact.id
    && result.reason === 'already-live'
    && live.length === 1
    && row?.status === 'confirmed'
    && row.factId === liveFact.id
})

await check('reconcile retires older confirmed proposals in the same slot', async () => {
  const local = createMemoryStore(join(dir, 'conv-slot-dedupe.sqlite'))
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async () => ({ written: true, recordId: 'rec-dedupe', reason: 'stub' }),
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const insert = (value) => local.insertProposal({
    fact: prepareFact({
      subject: 'owner',
      predicate: 'response_style',
      value,
      kind: 'preference',
      source: 'user-confirmed',
      scope: 'global',
      projectId: null,
      confidence: 0.9,
      evidence: null,
    }, now).fact,
    reason: 'test reconcile dedupe',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const older = insert('简洁')
  local.resolveProposal(older.id, 'confirmed', { factId: 'r-old', at: '2026-12-20T00:00:00.000Z' })
  const newer = insert('详细')
  local.resolveProposal(newer.id, 'confirmed', { factId: 'r-new', at: '2026-12-21T00:00:00.000Z' })
  const result = await reconcileAgentRagConfirmedProposals({
    store: local,
    provider,
    probe: createPathProbe(),
    now: () => now,
    recordState: async () => 'exists',
  })
  const olderRow = local.getProposal(older.id)
  const newerRow = local.getProposal(newer.id)
  local.close()
  return result.deduped === 1
    && result.expired === 0
    && olderRow?.status === 'expired'
    && newerRow?.status === 'confirmed'
})

await check('agent-rag mem_remember writes probed environment to provider', async () => {
  const local = createMemoryStore(join(dir, 'env-remember-agent.sqlite'))
  const remembered = []
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: 'rag-env-1', reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: local,
    probe: createPathProbe(),
    now: () => now,
    provider,
  })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = '33333333-3333-3333-3333-333333333333'
  const value = await agentTools.get('mem_remember').execute({
    subject: 'workspace',
    predicate: 'path',
    value: existingPath,
    kind: 'environment',
    source: 'observed',
    scope: 'project',
    projectId: projId,
    probe: 'path',
  })
  const factsLeft = local.liveFacts({ scope: 'project', projectId: projId })
  local.close()
  return value.written === true
    && value.factId === 'rag-env-1'
    && remembered.length === 1
    && remembered[0].kind === 'environment'
    && remembered[0].facts?.probe === 'path'
    && remembered[0].facts?.verification === 'match'
    && factsLeft.length === 0
})

await check('agent-rag mem_resolve confirm writes preference proposal to provider', async () => {
  const local = createMemoryStore(join(dir, 'pref-resolve-agent.sqlite'))
  const remembered = []
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: 'rag-resolved-1', reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: local,
    probe: createPathProbe(),
    now: () => now,
    provider,
  })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'owner',
      predicate: 'response_style',
      value: '飞书测试代号 proposal-chain-beta',
      kind: 'preference',
      source: 'inferred',
      confidence: 0.7,
    }, now).fact,
    reason: 'auto-capture:test',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const value = await agentTools.get('mem_resolve').execute({ id: pending.id, decision: 'confirm' })
  local.close()
  return value.resolved === true
    && value.status === 'confirmed'
    && value.factId === 'rag-resolved-1'
    && remembered.length === 1
    && remembered[0].scope === 'user'
    && remembered[0].text.includes('proposal-chain-beta')
})

await check('agent-rag mem_remember rejects kind=preference (docs/36 L3 task write gate)', async () => {
  const local = createMemoryStore(join(dir, 'pref-reject.sqlite'))
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async () => ({ written: false, recordId: null, reason: 'should-not-call' }),
    feedback: async () => ({ accepted: 0, reason: 'stub' }),
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now, provider })
  const tools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const result = await tools.get('mem_remember').execute({
    subject: 'owner',
    predicate: 'package_manager',
    value: 'pnpm',
    kind: 'preference',
    source: 'user-confirmed',
  })
  local.close()
  return result.written === false
    && result.decision === 'reject'
    && /mem_remember/.test(result.reason)
})

await check('mem_remember writes a verified path fact', async () => {
  const value = await tools.get('mem_remember').execute({
    subject: 'workspace',
    predicate: 'path',
    value: existingPath,
    kind: 'environment',
    source: 'observed',
    probe: 'path',
  })
  const stored = store.getFact(value.factId)
  return value.written
    && value.decision === 'accept'
    && stored?.evidence.verification === 'match'
})

await check('mem_remember rejects a contradiction and keeps the old fact', async () => {
  const previous = store.liveFacts({ subject: 'workspace' })[0]
  const value = await tools.get('mem_remember').execute({
    subject: 'workspace',
    predicate: 'path',
    value: missingPath,
    kind: 'environment',
    source: 'observed',
    probe: 'path',
    supersedes: previous.id,
  })
  const stillLive = store.liveFacts({ subject: 'workspace' })
  return value.written === false
    && value.decision === 'reject'
    && stillLive.length === 1
    && stillLive[0].id === previous.id
})

await check('mem_remember supersedes an explicit target', async () => {
  const previous = store.liveFacts({ subject: 'workspace' })[0]
  const value = await tools.get('mem_remember').execute({
    subject: 'workspace',
    predicate: 'path',
    value: existingPath,
    kind: 'environment',
    source: 'user-confirmed',
    probe: 'path',
    supersedes: previous.id,
  })
  const previousRow = store.getFact(previous.id)
  return value.written && value.superseded && previousRow.supersededBy === value.factId
})

await check('mem_remember raises for an invalid supersede target', async () => {
  try {
    await tools.get('mem_remember').execute({
      subject: 'workspace',
      predicate: 'path',
      value: existingPath,
      kind: 'environment',
      source: 'observed',
      probe: 'path',
      supersedes: 'not-a-fact',
    })
    return false
  } catch (error) {
    return error instanceof MemoryError && error.code === 'invalid-fact'
  }
})

await check('mem_facts returns only live facts', async () => {
  const value = await tools.get('mem_facts').execute({ subject: 'workspace' })
  return value.total === 1
    && value.facts[0].verification === 'match'
    && store.liveFacts({ subject: 'workspace' }).length === 1
})

await check('mem_health returns the five-class report', async () => {
  const value = await tools.get('mem_health').execute({})
  return typeof value.checkedAt === 'string'
    && value.scanned === store.liveFacts().length
    && value.counts.conflict === 0
    && Array.isArray(value.reviewCandidates)
    && value.agentRagCorpus === null
})

// ---- G5 proposals (Slice CF) ------------------------------------------------

let demoProposalId = null

await check('mem_propose files a pending proposal without writing a fact', async () => {
  const value = await tools.get('mem_propose').execute({
    subject: 'proposal-demo',
    predicate: 'path',
    value: existingPath,
    kind: 'environment',
    source: 'observed',
    probe: 'path',
    reason: 'the workspace moved this week',
  })
  demoProposalId = value.proposalId
  return value.status === 'pending'
    && value.proposalId !== null
    && value.alreadyPending === false
    && store.liveFacts({ subject: 'proposal-demo' }).length === 0
    && store.getProposal(value.proposalId)?.status === 'pending'
})

await check('mem_propose returns duplicate for an identical live fact', async () => {
  const live = store.insertFact(prepareFact({
    subject: 'proposal-dup',
    predicate: 'note',
    value: 'same',
    kind: 'environment',
    source: 'observed',
    evidence: { probe: 'note', value: 'same' },
  }, now).fact)
  const value = await tools.get('mem_propose').execute({
    subject: 'proposal-dup',
    predicate: 'note',
    value: 'same',
    kind: 'environment',
    source: 'observed',
    probe: 'note',
    reason: 'same value again',
  })
  return value.status === 'duplicate'
    && value.proposalId === null
    && value.existingFactId === live.id
    && store.listProposals({ status: 'pending' }).every((item) => item.subject !== 'proposal-dup')
})

await check('mem_propose flags a conflict and suggests supersede', async () => {
  const old = store.insertFact(prepareFact({
    subject: 'proposal-conflict',
    predicate: 'path',
    value: '/srv/old',
    kind: 'environment',
    source: 'observed',
    evidence: { probe: 'path', value: '/srv/old' },
  }, now).fact)
  const value = await tools.get('mem_propose').execute({
    subject: 'proposal-conflict',
    predicate: 'path',
    value: existingPath,
    kind: 'environment',
    source: 'observed',
    probe: 'path',
    reason: 'the workspace moved',
  })
  const proposal = store.getProposal(value.proposalId)
  return value.status === 'conflict'
    && value.supersedes === old.id
    && value.existingValue === '/srv/old'
    && proposal?.supersedes === old.id
})

await check('a second conflicting value is refused until the owner cleans up', async () => {
  for (const value of ['/srv/a', '/srv/b']) {
    store.insertFact(prepareFact({
      subject: 'proposal-two',
      predicate: 'path',
      value,
      kind: 'environment',
      source: 'observed',
      evidence: { probe: 'path', value },
    }, now).fact)
  }
  const value = await tools.get('mem_propose').execute({
    subject: 'proposal-two',
    predicate: 'path',
    value: '/srv/c',
    kind: 'environment',
    source: 'observed',
    probe: 'path',
    reason: 'third value',
  })
  return value.status === 'conflict'
    && value.proposalId === null
    && store.listProposals({ status: 'pending' }).every((item) => item.subject !== 'proposal-two')
})

await check('mem_proposals lists pending proposals with their reason', async () => {
  const value = await tools.get('mem_proposals').execute({})
  const listed = value.proposals.find((item) => item.id === demoProposalId)
  return value.total >= 1
    && listed !== undefined
    && listed.subject === 'proposal-demo'
    && listed.reason.includes('workspace')
    && listed.ageDays === 0
})

await check('mem_resolve confirm writes the fact and closes the proposal', async () => {
  const value = await tools.get('mem_resolve').execute({ id: demoProposalId, decision: 'confirm' })
  const proposal = store.getProposal(demoProposalId)
  const stored = store.getFact(value.factId)
  return value.resolved
    && value.status === 'confirmed'
    && stored?.value === existingPath
    && proposal?.status === 'confirmed'
    && proposal.factId === value.factId
    && store.liveFacts({ subject: 'proposal-demo' }).length === 1
})

await check('mem_resolve confirm supersedes the conflicting fact', async () => {
  const conflict = store.listProposals({ status: 'pending' })
    .find((item) => item.subject === 'proposal-conflict')
  const value = await tools.get('mem_resolve').execute({ id: conflict.id, decision: 'confirm' })
  const old = store.getFact(conflict.supersedes)
  return value.resolved
    && value.superseded === true
    && old?.supersededBy === value.factId
    && store.liveFacts({ subject: 'proposal-conflict' }).length === 1
})

await check('mem_resolve reject writes nothing', async () => {
  const created = await tools.get('mem_propose').execute({
    subject: 'proposal-reject',
    predicate: 'tone',
    value: 'formal',
    kind: 'environment',
    source: 'observed',
    probe: 'tone',
    reason: 'maybe',
  })
  const value = await tools.get('mem_resolve').execute({ id: created.proposalId, decision: 'reject' })
  return value.resolved
    && value.status === 'rejected'
    && store.liveFacts({ subject: 'proposal-reject' }).length === 0
    && store.getProposal(created.proposalId)?.status === 'rejected'
})

await check('extractDocConclusions reads conclusion sections, markers, skips fences and dedupes', async () => {
  const sample = [
    '# ADR-001',
    '## 决策',
    '- 采用 record_id 与 SQLite WAL 作为唯一正本。',
    '- 记忆正文不进入 agent-rag。',
    '- 采用 record_id 与 SQLite WAL 作为唯一正本。',
    '## 说明',
    '- 这一条不在结论区。',
    '约定：所有工具风险等级必须登记。',
    'Decision: 文档正文留在 git。',
    '```',
    '结论：fence 内不算。',
    '```',
  ].join('\n')
  const out = extractDocConclusions({ path: 'docs/adr.md', content: sample })
  return out.length === 4
    && out[0].text === '采用 record_id 与 SQLite WAL 作为唯一正本。'
    && out[0].kind === 'decision'
    && out[0].line === 3
    && out[0].locator === 'docs/adr.md:3'
    && out[1].text === '记忆正文不进入 agent-rag。'
    && out[2].kind === 'convention'
    && out[3].kind === 'decision'
    && !out.some((item) => item.text.includes('fence') || item.text.includes('不在结论区'))
})

await check('mem_doc_propose files tagged project proposals and reruns are duplicates', async () => {
  const docDir = mkdtempSync(join(tmpdir(), 'knowledge-doc-'))
  const docFile = join(docDir, 'adr.md')
  writeFileSync(docFile, [
    '## 决策',
    '- 采用 SQLite WAL 作为唯一正本。',
    '- 记忆正文不进入 agent-rag。',
    '约定：所有工具风险等级必须登记。',
  ].join('\n'))
  const docStore = createMemoryStore(join(docDir, 'ops.sqlite'))
  const project = docStore.upsertProject({ name: 'doc-demo', rootPath: docDir })
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: docStore,
    probe: createPathProbe(),
    now: () => now,
  })
  const docTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const first = await docTools.get('mem_doc_propose').execute({
    path: docFile,
    projectId: project.name,
  })
  const pending = docStore.listProposals({ status: 'pending', limit: 50 })
  const rerun = await docTools.get('mem_doc_propose').execute({
    path: docFile,
    projectId: project.name,
  })
  const pendingAfter = docStore.listProposals({ status: 'pending', limit: 50 })
  const wal = pending.find((item) => item.value.includes('SQLite WAL'))
  docStore.close()
  rmSync(docDir, { recursive: true, force: true })
  return first.extracted === 3
    && first.proposed === 3
    && first.duplicate === 0
    && pending.length === 3
    && pendingAfter.length === 3
    && rerun.proposed === 0
    && rerun.duplicate === 3
    && wal?.scope === 'project'
    && wal?.projectId === project.name
    && wal?.kind === 'decision'
    && wal?.subject === 'doc-demo'
    && wal?.predicate.startsWith('doc.')
    && wal?.tags.includes('doc:adr.md#L2')
    && wal?.tags.includes('source:doc')
    && wal?.reason.includes('文档结论')
})

await check('mem_doc_propose + mem_resolve forwards doc tags to agent-rag', async () => {
  const docDir = mkdtempSync(join(tmpdir(), 'knowledge-doc-rag-'))
  const docFile = join(docDir, 'adr.md')
  writeFileSync(docFile, '## 决策\n- 文档正文留在 git。\n')
  const local = createMemoryStore(join(docDir, 'ops.sqlite'))
  const remembered = []
  const provider = {
    name: 'agent-rag',
    context: async () => ({ text: null, recordIds: [] }),
    recall: async () => [],
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: 'rag-doc-1', reason: 'stub' }
    },
    feedback: async () => ({ accepted: 1, reason: 'stub' }),
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: local,
    probe: createPathProbe(),
    now: () => now,
    provider,
  })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = '44444444-4444-4444-4444-444444444444'
  const filed = await agentTools.get('mem_doc_propose').execute({
    path: docFile,
    projectId: projId,
  })
  const proposalId = filed.items[0].proposalId
  const resolved = await agentTools.get('mem_resolve').execute({
    id: proposalId,
    decision: 'confirm',
  })
  local.close()
  rmSync(docDir, { recursive: true, force: true })
  return filed.extracted === 1
    && filed.proposed === 1
    && resolved.resolved === true
    && resolved.reason === 'stored in agent-rag'
    && remembered.length === 1
    && remembered[0].scope === 'project'
    && remembered[0].projectId === projId
    && remembered[0].kind === 'decision'
    && remembered[0].text === '文档正文留在 git。'
    && remembered[0].tags?.includes('source:doc')
    && remembered[0].tags?.some((tag) => tag.startsWith('doc:') && tag.includes('#L2'))
})

await check('an expired proposal cannot be confirmed', async () => {
  const expired = store.insertProposal({
    fact: prepareFact({
      subject: 'proposal-expired',
      predicate: 'tone',
      value: 'short',
      kind: 'environment',
      source: 'observed',
      evidence: { probe: 'tone', value: 'short' },
    }, now).fact,
    reason: 'too old',
    expiresAt: '2026-11-01T00:00:00.000Z',
    supersedes: null,
  })
  const value = await tools.get('mem_resolve').execute({ id: expired.id, decision: 'confirm' })
  return value.resolved === false
    && value.status === 'expired'
    && store.liveFacts({ subject: 'proposal-expired' }).length === 0
})

await check('local mem_resolve confirms a legacy preference proposal', async () => {
  const legacy = store.insertProposal({
    fact: prepareFact({
      subject: 'legacy-preference',
      predicate: 'tone',
      value: 'short',
      kind: 'preference',
      source: 'user-confirmed',
    }, now).fact,
    reason: 'created before the ownership move',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const value = await tools.get('mem_resolve').execute({ id: legacy.id, decision: 'confirm' })
  return value.resolved === true
    && value.status === 'confirmed'
    && store.getProposal(legacy.id)?.status === 'confirmed'
    && store.liveFacts({ subject: 'legacy-preference' }).some((fact) => fact.kind === 'preference')
})

await check('pending proposals survive a reopen and stay out of facts', () => {
  const path = join(dir, 'proposal-reopen.sqlite')
  const first = createMemoryStore(path)
  const proposal = first.insertProposal({
    fact: prepareFact({
      subject: 'persisted',
      predicate: 'note',
      value: 'v',
      kind: 'environment',
      source: 'observed',
      evidence: { probe: 'note', value: 'v' },
    }, now).fact,
    reason: 'persist me',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  first.close()
  const again = createMemoryStore(path)
  const row = again.getProposal(proposal.id)
  const facts = again.liveFacts({ subject: 'persisted' })
  again.close()
  return row?.status === 'pending' && facts.length === 0
})

await check('createAgentRagRecordStateProbe uses GET /v1/history and is tri-state', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method })
    const text = String(url)
    if (text.includes('id=rec-1')) {
      return new Response(JSON.stringify({ history: [{ id: 'rec-1' }] }), { status: 200 })
    }
    if (text.includes('id=rec-2')) {
      return new Response(JSON.stringify({ history: [] }), { status: 200 })
    }
    if (text.includes('id=rec-3')) {
      return new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
    }
    return new Response('not json', { status: 200 })
  }
  const probe = createAgentRagRecordStateProbe({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  const yes = await probe('rec-1')
  const no = await probe('rec-2')
  const down = await probe('rec-3')
  const garbage = await probe('rec-4')
  return yes === 'exists'
    && no === 'absent'
    && down === 'unknown'
    && garbage === 'unknown'
    && calls.length === 4
    && calls[0].method === 'GET'
    && calls[0].url.includes('/v1/history')
})

await check('fetchAgentRagSlotConflicts calls GET /v1/audit/conflicts', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push(String(url))
    return new Response(JSON.stringify({
      scanned: 4,
      groups: [{ kind: 'preference', title: 'tone', recordIds: ['a', 'b'] }],
    }), { status: 200 })
  }
  const out = await fetchAgentRagSlotConflicts({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  return out.groupCount === 1
    && out.samples[0]?.includes('preference')
    && calls.length === 1
    && calls[0].includes('/v1/audit/conflicts')
})

await check('fetchAgentRagAuditRun calls POST /v1/audit/run and maps counts', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({
      status: 'warn',
      scanned: 5,
      counts: { conflict: 1, expired: 0, 'no-source': 0, orphan: 1, stale: 1 },
      findings: [
        { check: 'conflict', recordId: 'r1', title: 'tone' },
        { check: 'orphan', recordId: 'r2', title: 'orphan' },
      ],
    }), { status: 200 })
  }
  const out = await fetchAgentRagAuditRun({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  return out !== null
    && out.status === 'warn'
    && out.scanned === 5
    && out.findings === 2
    && out.counts.conflict === 1
    && out.counts.orphan === 1
    && out.counts.stale === 1
    && out.samples[0] === 'conflict:tone'
    && calls.length === 1
    && calls[0].url.includes('/v1/audit/run')
    && calls[0].method === 'POST'
    && calls[0].body.ownerId === 'owner-1'
})

await check('formatAgentRagProposalReconcile summarizes fixed, orphans, and errors', () => {
  const quiet = formatAgentRagProposalReconcile({ scanned: 0, fixed: 0, stillOrphaned: 0, errors: [] })
  const fixed = formatAgentRagProposalReconcile({ scanned: 1, fixed: 1, stillOrphaned: 0, errors: [] })
  const orphan = formatAgentRagProposalReconcile({ scanned: 2, fixed: 0, stillOrphaned: 2, errors: ['p1: gate'] })
  return quiet === null
    && fixed === 'G5 对账：已补写 1 条 confirmed 提案到 agent-rag'
    && orphan?.includes('仍有 2 条')
    && orphan?.includes('G5 对账错误')
})

await check('formatPendingProposals is quiet when empty and renders the reply hint', () => {
  const quiet = formatPendingProposals([], now)
  const busy = formatPendingProposals([{
    id: 'mp-1',
    subject: 'owner',
    predicate: 'tone',
    value: 'short',
    createdAt: '2026-11-07T08:00:00.000Z',
  }], now)
  return quiet === null
    && /记忆提案：1 条待确认（最早 2 天）/.test(busy)
    && /mp-1 owner\.tone = short/.test(busy)
    && /回复「记住 <id>」或「不记 <id>」/.test(busy)
})

await check('formatFactHealth: quiet hosts return null; findings/candidates/probes render', () => {
  const quiet = formatFactHealth({
    checkedAt: now.toISOString(),
    scanned: 0,
    status: 'ok',
    counts: { conflict: 0, expired: 0, 'no-source': 0, orphan: 0, stale: 0 },
    findings: [],
    reviewCandidates: [],
    probeUnavailable: 0,
  })
  const busy = formatFactHealth({
    checkedAt: now.toISOString(),
    scanned: 3,
    status: 'warn',
    counts: { conflict: 1, expired: 1, 'no-source': 0, orphan: 0, stale: 0 },
    findings: [
      { check: 'conflict', factId: 'f1', subject: 'gateway', predicate: 'port', detail: '' },
      { check: 'expired', factId: 'f2', subject: 'host', predicate: 'unit', detail: '' },
    ],
    reviewCandidates: [{
      factId: 'f3',
      subject: 'old',
      predicate: 'note',
      lastInjectedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      ageDays: 40,
    }],
    probeUnavailable: 2,
  })
  return quiet === null
    && /扫描 3 条：冲突 1 \/ 过期 1 \/ 无来源 0 \/ 孤儿 0 \/ 失效 0/.test(busy)
    && /- 冲突：gateway\.port（f1）/.test(busy)
    && /- 复核候选 1 条（>30 天未被引用）/.test(busy)
    && /探针不可用 2 条，未计失效/.test(busy)
    && /只提示，不自动取代。/.test(busy)
})

// ---- cross-project boundary (08 §七 #3: 项目事实隔离、偏好共享) --------------

await check('a preference cannot be project-scoped or carry projectId', () => {
  const base = {
    subject: 'owner',
    predicate: 'reply-style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  }
  try {
    prepareFact({ ...base, scope: 'project', projectId: 'proj_a' }, now)
    return false
  } catch (error) {
    if (!(error instanceof MemoryError && error.code === 'invalid-fact')) return false
  }
  try {
    prepareFact({ ...base, projectId: 'proj_a' }, now)
    return false
  } catch (error) {
    return error instanceof MemoryError && error.code === 'invalid-fact'
  }
})

await check('a project read returns global preferences plus its own facts, never another project', () => {
  const boundary = createMemoryStore(join(dir, 'boundary.sqlite'))
  const put = (input) => boundary.insertFact(prepareFact(input, now).fact)
  put({
    subject: 'owner',
    predicate: 'reply-style',
    value: 'short',
    kind: 'preference',
    source: 'user-confirmed',
  })
  put({ ...envFact(), scope: 'project', projectId: 'proj_a', subject: 'deploy', predicate: 'script' })
  put({ ...envFact(), scope: 'project', projectId: 'proj_b', subject: 'deploy', predicate: 'script' })

  const forA = boundary.liveFacts({ forProject: 'proj_a' })
  const exactA = boundary.liveFacts({ projectId: 'proj_a' })
  const noContext = boundary.liveFacts({ scope: 'global' })
  boundary.close()

  const keysOf = (rows) => rows.map((row) => `${row.scope}:${row.projectId ?? '-'}:${row.subject}`).sort()
  return JSON.stringify(keysOf(forA)) === JSON.stringify(['global:-:owner', 'project:proj_a:deploy'])
    && JSON.stringify(keysOf(exactA)) === JSON.stringify(['project:proj_a:deploy'])
    && JSON.stringify(keysOf(noContext)) === JSON.stringify(['global:-:owner'])
})

await check('mem_facts defaults to global and refuses a project scope without projectId', async () => {
  const globalOnly = await tools.get('mem_facts').execute({})
  const missing = await tools.get('mem_facts').execute({ scope: 'project' }).then(
    () => null,
    (error) => error,
  )
  return globalOnly.facts.every((fact) => fact.scope === 'global')
    && missing instanceof MemoryError
    && missing.code === 'missing-project'
})

// ---- project aliases (11 §5.3.1 片 1) ---------------------------------------

await check('an alias resolves case-insensitively and belongs to one project', () => {
  const s = createMemoryStore(join(dir, 'alias.sqlite'))
  const a = s.upsertProject({ name: 'dsh-wfxm', rootPath: '/srv/dsh-wfxm' })
  const b = s.upsertProject({ name: 'WFXM', rootPath: '/srv/WFXM' })
  s.addProjectAlias({ projectId: a.id, alias: 'Ops' })
  s.addProjectAlias({ projectId: a.id, alias: '管家' })

  const hit = s.resolveProjectAlias('ops')
  const byName = s.resolveProjectAlias('wfxm')
  const aliases = s.listProjectAliases(a.id)
  s.close()
  return hit?.id === a.id
    && byName?.id === b.id
    && aliases.length === 2
    && aliases.every((row) => row.projectId === a.id)
})

await check('re-adding the same alias is idempotent; another project is a conflict', () => {
  const s = createMemoryStore(join(dir, 'alias2.sqlite'))
  const a = s.upsertProject({ name: 'alpha', rootPath: '/srv/alpha' })
  const b = s.upsertProject({ name: 'beta', rootPath: '/srv/beta' })
  const first = s.addProjectAlias({ projectId: a.id, alias: 'a' })
  const again = s.addProjectAlias({ projectId: a.id, alias: 'A' })
  const conflict = (() => {
    try {
      s.addProjectAlias({ projectId: b.id, alias: 'a' })
      return null
    } catch (error) {
      return error
    }
  })()
  const shadow = (() => {
    try {
      s.addProjectAlias({ projectId: a.id, alias: 'beta' })
      return null
    } catch (error) {
      return error
    }
  })()
  const count = s.listProjectAliases(a.id).length
  s.close()
  return first.createdAt === again.createdAt
    && count === 1
    && conflict instanceof MemoryError
    && conflict.code === 'conflict'
    && shadow instanceof MemoryError
    && shadow.code === 'conflict'
})

await check('aliases reject empty input and missing projects, and can be removed', () => {
  const s = createMemoryStore(join(dir, 'alias3.sqlite'))
  const a = s.upsertProject({ name: 'gamma', rootPath: '/srv/gamma' })
  const empty = (() => {
    try {
      s.addProjectAlias({ projectId: a.id, alias: '  ' })
      return null
    } catch (error) {
      return error
    }
  })()
  const missing = (() => {
    try {
      s.addProjectAlias({ projectId: 'nope', alias: 'g' })
      return null
    } catch (error) {
      return error
    }
  })()
  s.addProjectAlias({ projectId: a.id, alias: 'g' })
  const removed = s.removeProjectAlias({ projectId: a.id, alias: 'G' })
  const after = s.resolveProjectAlias('g')
  const byName = s.resolveProjectAlias('gamma')
  s.close()
  return empty instanceof MemoryError
    && empty.code === 'invalid-fact'
    && missing instanceof MemoryError
    && missing.code === 'not-found'
    && removed === true
    && after === null
    && byName?.name === 'gamma'
})

await check('an archived project stops matching but keeps its alias rows', () => {
  const s = createMemoryStore(join(dir, 'alias4.sqlite'))
  const a = s.upsertProject({ name: 'delta', rootPath: '/srv/delta' })
  const b = s.upsertProject({ name: 'epsilon', rootPath: '/srv/epsilon' })
  s.addProjectAlias({ projectId: a.id, alias: 'd' })
  s.archiveProject(a.id)

  const byAlias = s.resolveProjectAlias('d')
  const byName = s.resolveProjectAlias('delta')
  const choices = s.listProjectChoices()
  const kept = s.listProjectAliases(a.id)
  s.close()
  return byAlias === null
    && byName === null
    && choices.length === 1
    && choices[0].id === b.id
    && kept.length === 1
})

await check('a v1 memory database upgrades to the latest schema', () => {
  const upgradePath = join(dir, 'memory-upgrade.sqlite')
  const first = createMemoryStore(upgradePath)
  first.close()

  // Rebuild `projects` in its v1 shape and pretend only v1 was applied. The
  // v1 memory tables (facts/edges) are still intact, so the reopen exercises
  // exactly the v2 (aliases) + v3 (isolation columns) expand steps.
  const raw = new DatabaseConstructor(upgradePath)
  raw.exec(`
    DROP TABLE project_aliases;
    DROP TABLE projects;
    CREATE TABLE projects (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL UNIQUE,
      root_path      TEXT NOT NULL,
      rules_doc      TEXT,
      default_expert TEXT,
      created_at     TEXT NOT NULL,
      archived_at    TEXT
    );
    INSERT INTO projects(id, name, root_path, rules_doc, default_expert, created_at, archived_at)
      VALUES ('p-zeta', 'zeta', '/srv/zeta', NULL, NULL, datetime('now'), NULL);
    -- A real v1 database predates capability_proposals. Dropping it keeps the
    -- replay honest: 008 recreates the table, then 009 adds its two columns.
    DROP TABLE capability_proposals;
    DELETE FROM schema_migrations WHERE module = 'memory' AND version > 1;
  `)
  raw.close()

  const reopened = createMemoryStore(upgradePath)
  const version = new DatabaseConstructor(upgradePath, { readonly: true })
    .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'memory'")
    .get()
  const upgraded = reopened.getProject('p-zeta')
  reopened.addProjectAlias({ projectId: 'p-zeta', alias: 'z' })
  const hit = reopened.resolveProjectAlias('z')
  reopened.close()
  return version.version === 12
    && upgraded?.vcs === 'none'
    && upgraded?.mergeMode === 'manual'
    && upgraded?.verifyCmd === null
    && hit?.id === 'p-zeta'
})

// ---- assembly point (11 §5.3.1 片 3, 13 §2.2) -------------------------------

await check('⑥ real port answers ① resolver: explicit / single / ask', () => {
  const s = createMemoryStore(join(dir, 'port.sqlite'))
  const alpha = s.upsertProject({ name: 'alpha', rootPath: '/srv/alpha' })
  const beta = s.upsertProject({ name: 'beta', rootPath: '/srv/beta' })
  s.addProjectAlias({ projectId: alpha.id, alias: 'a' })
  const port = createProjectLookupPort(s)

  const noSignal = resolveProject({ port })
  const byAlias = resolveProject({ port, explicitAlias: 'A' })
  const byName = resolveProject({ port, explicitAlias: 'beta' })
  const unknown = resolveProject({ port, explicitAlias: 'zzz' })
  const sticky = resolveProject({ port, stickyProjectId: beta.id })
  s.close()

  const single = createMemoryStore(join(dir, 'port-single.sqlite'))
  single.upsertProject({ name: 'only', rootPath: '/srv/only' })
  const onlyOne = resolveProject({ port: createProjectLookupPort(single) })
  single.close()

  return noSignal.matchedBy === 'asked'
    && noSignal.candidates.length === 2
    && byAlias.projectId === alpha.id
    && byAlias.matchedBy === 'explicit'
    && byAlias.name === 'alpha'
    && byName.projectId === beta.id
    && byName.matchedBy === 'explicit'
    && unknown.projectId === null
    && unknown.candidates.length === 2
    && sticky.projectId === beta.id
    && sticky.matchedBy === 'sticky'
    && onlyOne.matchedBy === 'single'
    && onlyOne.name === 'only'
})

await check('an archived project disappears from the port', () => {
  const s = createMemoryStore(join(dir, 'port-archived.sqlite'))
  const a = s.upsertProject({ name: 'keep', rootPath: '/srv/keep' })
  const b = s.upsertProject({ name: 'gone', rootPath: '/srv/gone' })
  s.addProjectAlias({ projectId: b.id, alias: 'g' })
  s.archiveProject(b.id)

  const port = createProjectLookupPort(s)
  const choices = port.listProjects()
  const byAlias = port.resolveAlias('g')
  const byName = port.resolveAlias('gone')
  const resolved = resolveProject({ port })
  s.close()
  return choices.length === 1
    && choices[0].projectId === a.id
    && byAlias === null
    && byName === null
    && resolved.matchedBy === 'single'
    && resolved.projectId === a.id
})

const seedFact = (s, input) => s.insertFact(prepareFact(input, now).fact)
const contextKeys = (facts) =>
  facts.map((fact) => `${fact.scope}:${fact.projectId ?? '-'}:${fact.subject}`).sort()

await check('a turn context is global facts plus its own project, never another', () => {
  const s = createMemoryStore(join(dir, 'context.sqlite'))
  const alpha = s.upsertProject({ name: 'alpha', rootPath: '/srv/alpha' })
  const beta = s.upsertProject({ name: 'beta', rootPath: '/srv/beta' })
  seedFact(s, {
    subject: 'owner',
    predicate: 'reply-style',
    value: 'short',
    kind: 'preference',
    source: 'user-confirmed',
  })
  seedFact(s, {
    subject: 'host',
    predicate: 'os',
    value: 'debian-12',
    kind: 'environment',
    source: 'observed',
    scope: 'global',
    evidence: { probe: 'os', value: 'debian-12' },
  })
  seedFact(s, { ...envFact(), scope: 'project', projectId: alpha.id, subject: 'alpha-deploy' })
  seedFact(s, { ...envFact(), scope: 'project', projectId: beta.id, subject: 'beta-deploy' })

  const forAlpha = projectMemoryContext(s, { projectId: alpha.id })
  const noContext = projectMemoryContext(s)
  s.close()
  return JSON.stringify(contextKeys(forAlpha.facts))
    === JSON.stringify(['global:-:host', 'global:-:owner', `project:${alpha.id}:alpha-deploy`])
    && forAlpha.project?.name === 'alpha'
    && JSON.stringify(contextKeys(noContext.facts))
    === JSON.stringify(['global:-:host', 'global:-:owner'])
    && noContext.project === null
})

await check('an unknown or archived project is refused, never silently global', () => {
  const s = createMemoryStore(join(dir, 'context-refused.sqlite'))
  const gone = s.upsertProject({ name: 'gone', rootPath: '/srv/gone' })
  s.archiveProject(gone.id)
  const unknown = (() => {
    try {
      projectMemoryContext(s, { projectId: 'nope' })
      return null
    } catch (error) {
      return error
    }
  })()
  const archived = (() => {
    try {
      projectMemoryContext(s, { projectId: gone.id })
      return null
    } catch (error) {
      return error
    }
  })()
  s.close()
  return unknown instanceof MemoryError
    && unknown.code === 'not-found'
    && archived instanceof MemoryError
    && archived.code === 'not-found'
})

await check('the fingerprint tracks the fact set and touch records the injection', () => {
  const s = createMemoryStore(join(dir, 'context-fingerprint.sqlite'))
  const alpha = s.upsertProject({ name: 'alpha', rootPath: '/srv/alpha' })
  const first = seedFact(s, { ...envFact(), scope: 'project', projectId: alpha.id })

  const before = projectMemoryContext(s, { projectId: alpha.id })
  const again = projectMemoryContext(s, { projectId: alpha.id })
  const injected = projectMemoryContext(s, { projectId: alpha.id, touch: true, at: now })
  const afterTouch = s.getFact(first.id)
  seedFact(s, { ...envFact(), scope: 'project', projectId: alpha.id, subject: 'second' })
  const grown = projectMemoryContext(s, { projectId: alpha.id })
  s.close()

  return before.fingerprint.length === 16
    && before.fingerprint === again.fingerprint
    && injected.injectedAt === now.toISOString()
    && afterTouch.lastInjectedAt === now.toISOString()
    && grown.fingerprint !== before.fingerprint
})

// ---- Slice BR: memory provider (local default + agent-rag HTTP) --------------

await check('provider config defaults to local and rejects a half-configured agent-rag', () => {
  const local = readMemoryProviderConfig({})
  let threw = false
  try {
    readMemoryProviderConfig({ DSH_WFXM_MEMORY_PROVIDER: 'agent-rag' })
  } catch (error) {
    threw = error instanceof Error && /DSH_WFXM_AGENT_RAG_URL/.test(error.message)
  }
  let invalid = false
  try {
    readMemoryProviderConfig({ DSH_WFXM_MEMORY_PROVIDER: 'cloud' })
  } catch {
    invalid = true
  }
  return local.provider === 'local' && local.agentRag === null && threw && invalid
})

await check('local provider renders facts with ids and recall ranks matches', async () => {
  const s = createMemoryStore(join(dir, 'provider-local.sqlite'))
  const release = seedFact(s, {
    ...envFact(),
    subject: 'release-branch',
    predicate: 'policy',
    value: 'always release',
  })
  seedFact(s, { ...envFact(), subject: 'disk', predicate: 'usage', value: '42%' })
  const provider = createLocalMemoryProvider({ store: s })
  const block = await provider.context({})
  const hits = await provider.recall({ text: 'release branch' })
  s.close()
  return block.text?.includes('[user]') === true
    && block.text.includes('release-branch')
    && block.recordIds.length === 2
    && block.recordIds.includes(release.id)
    && hits.length === 1
    && hits[0].id === release.id
    && hits[0].title === 'release-branch.policy'
})

await check('local provider remember/feedback keep the local contract', async () => {
  const s = createMemoryStore(join(dir, 'provider-remember.sqlite'))
  const provider = createLocalMemoryProvider({ store: s })
  const stored = await provider.remember({
    scope: 'user',
    kind: 'preference',
    title: 'reply-style',
    text: '先结论后细节',
  })
  const feedback = await provider.feedback({ recordIds: [stored.recordId], action: 'adopted' })
  const live = s.liveFacts({ scope: 'global' })
  s.close()
  return stored.written === true
    && stored.recordId !== null
    && live.some((fact) => fact.kind === 'preference' && fact.value === '先结论后细节')
    && feedback.accepted === 0
    && /no recall scoring/.test(feedback.reason)
})

await check('管家只读端口：全局 ∪ 本项目、带来源、只读且有条数上限', () => {
  const s = createMemoryStore(join(dir, 'desk-read.sqlite'))
  const alpha = s.upsertProject({ name: 'alpha', rootPath: '/srv/alpha' })
  const beta = s.upsertProject({ name: 'beta', rootPath: '/srv/beta' })
  const global = seedFact(s, {
    ...envFact(),
    scope: 'global',
    subject: 'release-branch',
    predicate: 'policy',
    value: 'always release',
  })
  seedFact(s, {
    ...envFact(),
    scope: 'project',
    projectId: alpha.id,
    subject: 'release-branch',
    predicate: 'channel',
    value: 'nightly',
  })
  seedFact(s, {
    ...envFact(),
    scope: 'project',
    projectId: beta.id,
    subject: 'release-branch',
    predicate: 'channel',
    value: 'beta-only',
  })
  for (let index = 0; index < 6; index += 1) {
    seedFact(s, { ...envFact(), scope: 'project', projectId: alpha.id, subject: `note-${index}` })
  }
  const port = createMemoryReadPort(s)
  const globalOnly = port.search('release-branch', null)
  const scoped = port.search('release-branch', alpha.id)
  const capped = port.search('', alpha.id)
  s.close()
  return globalOnly.length === 1
    && globalOnly[0].text === 'release-branch / policy = always release'
    && globalOnly[0].source === `environment:${global.id.slice(0, 8)}`
    && globalOnly[0].at === global.createdAt.slice(0, 10)
    && scoped.some((fact) => fact.text === 'release-branch / channel = nightly')
    && !scoped.some((fact) => fact.text.includes('beta-only'))
    && capped.length === DESK_MEMORY_LIMIT
    && Object.keys(port).join(',') === 'search'
})

await check('mem_health includes agent-rag corpus fields when provider=agent-rag', async () => {
  const local = createMemoryStore(join(dir, 'mem-health-rag.sqlite'))
  seedFact(local, {
    subject: 'owner',
    predicate: 'style',
    value: 'brief',
    kind: 'preference',
    source: 'user-confirmed',
  })
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, {
    store: local,
    probe: createPathProbe(),
    now: () => now,
    provider: stubAgentProvider,
    env: {
      DSH_WFXM_MEMORY_PROVIDER: 'agent-rag',
      DSH_WFXM_AGENT_RAG_URL: 'http://rag.local',
      DSH_WFXM_AGENT_RAG_TOKEN: 'tok',
      DSH_WFXM_AGENT_RAG_OWNER: 'owner-1',
    },
    fetchImpl: async (url) => {
      if (String(url).includes('/v1/audit/conflicts')) {
        return new Response(JSON.stringify({ scanned: 3, groups: [] }), { status: 200 })
      }
      if (String(url).includes('/v1/audit/run')) {
        return new Response(JSON.stringify({
          status: 'ok',
          scanned: 3,
          counts: { conflict: 0, expired: 0, 'no-source': 0, orphan: 0, stale: 0 },
          findings: [],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ history: [] }), { status: 200 })
    },
  })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const value = await agentTools.get('mem_health').execute({})
  local.close()
  const tool = agentTools.get('mem_health')
  const rendered = tool.output.render({}, value)
  const text = rendered[0]?.text ?? ''
  return value.status === 'warn'
    && value.agentRagCorpus !== null
    && value.agentRagCorpus.localPreferenceSplit === 1
    && value.agentRagCorpus.proposalDrift === 0
    && value.agentRagCorpus.activeSlotConflictGroups === 0
    && value.agentRagCorpus.audit !== null
    && value.agentRagCorpus.audit.status === 'ok'
    && value.agentRagCorpus.audit.findings === 0
    && text.includes('0 slot conflict group(s)')
})

await check('checkAgentRagOpsHealth flags local split corpus and proposal fact_id drift', async () => {
  const local = createMemoryStore(join(dir, 'ops-health.sqlite'))
  seedFact(local, {
    subject: 'owner',
    predicate: 'tone',
    value: 'brief',
    kind: 'preference',
    source: 'user-confirmed',
  })
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'package-manager',
      value: 'pnpm',
      kind: 'environment',
      source: 'user-confirmed',
      scope: 'project',
      projectId: '22222222-2222-2222-2222-222222222222',
      confidence: null,
      evidence: {
        probe: 'user-utterance',
        value: 'use pnpm',
        observedAt: now.toISOString(),
        fingerprint: 'ops-health',
      },
    }, now).fact,
    reason: 'test',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  local.resolveProposal(pending.id, 'confirmed', {
    factId: 'rag-missing-1',
    at: now.toISOString(),
  })
  const report = await checkAgentRagOpsHealth({
    store: local,
    recordState: async (id) => {
      if (id === 'rag-present-1') return 'exists'
      // corpus down / old agent-rag: must not be counted as drift
      if (id === 'rag-unknown-1') return 'unknown'
      return 'absent'
    },
  })
  const text = formatAgentRagOpsHealth(report)
  local.close()
  return report.localSplitCount === 1
    && report.proposalDriftCount === 1
    && text?.includes('preference')
    && text?.includes('无记录')
})

await check('accept-path task context omits desk ledger facts from text but merges inject ids', async () => {
  const s = createMemoryStore(join(dir, 'accept-dedup.sqlite'))
  const keep = seedFact(s, {
    subject: 'owner',
    predicate: 'style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  })
  const drop = seedFact(s, {
    subject: 'host',
    predicate: 'os',
    value: 'linux',
    kind: 'environment',
    source: 'observed',
    scope: 'global',
    evidence: { probe: 'os', value: 'linux' },
  })
  const msgId = 'om-accept-dedup-1'
  const ledgerPort = wrapMemoryReadPortWithLedger({
    search() {
      return [{ text: 'linux env', source: `fact:${drop.id.slice(0, 8)}`, recordId: drop.id }]
    },
  }, { persistTurnLedger: s })
  await ledgerPort.search('env', null, { ledgerKey: `msg:${msgId}` })
  takePendingDeskMemoryRecordIds()
  const deskIds = resolveDeskRecordIdsForTask(s, msgId, [])
  const provider = createLocalMemoryProvider({ store: s })
  const block = await assembleTaskMemoryView(provider, {
    goal: '整理日报',
    projectId: null,
    omitRecordIds: deskIds,
  })
  const finalized = finalizeTaskMemoryContext(block, deskIds)
  s.close()
  return deskIds.length === 1 && deskIds[0] === drop.id
    && block.recordIds.length === 1 && block.recordIds[0] === keep.id
    && block.text.includes('concise')
    && !block.text.includes('linux')
    && finalized !== null
    && finalized.recordIds.join(',') === `${drop.id},${keep.id}`
})

await check('local provider context omits desk ledger ids from text and recordIds', async () => {
  const s = createMemoryStore(join(dir, 'context-omit.sqlite'))
  const keep = seedFact(s, {
    subject: 'owner',
    predicate: 'style',
    value: 'concise',
    kind: 'preference',
    source: 'user-confirmed',
  })
  const drop = seedFact(s, {
    subject: 'host',
    predicate: 'os',
    value: 'linux',
    kind: 'environment',
    source: 'observed',
    scope: 'global',
    evidence: { probe: 'os', value: 'linux' },
  })
  const provider = createLocalMemoryProvider({ store: s })
  const block = await provider.context({ omitRecordIds: [drop.id] })
  s.close()
  return block.recordIds.length === 1
    && block.recordIds[0] === keep.id
    && block.text.includes('concise')
    && !block.text.includes('linux')
})

await check('agent-rag provider maps context/recall/remember/feedback over HTTP', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), auth: init.headers.authorization, body })
    if (String(url).endsWith('/v1/context')) {
      return new Response(JSON.stringify({
        text: '## memory\n- release branch',
        userHits: [{ record: { id: 'u1' } }],
        projectHits: [{ record: { id: 'p1' } }],
      }), { status: 200 })
    }
    if (String(url).endsWith('/v1/recall')) {
      // Empty-text recall is the same-slot lookup used before remember.
      if (body.text === '') {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({
        hits: [{
          record: {
            id: 'r1',
            scope: 'user',
            kind: 'preference',
            title: 't',
            text: 'v',
            validTo: '2026-12-31T00:00:00.000Z',
          },
        }],
      }), { status: 200 })
    }
    if (String(url).endsWith('/v1/remember')) {
      return new Response(JSON.stringify({ record: { id: 'new-1' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ accepted: 1, duplicates: 0 }), { status: 200 })
  }
  const provider = createAgentRagProvider({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  const block = await provider.context({ goal: '发布', projectId: 'prj' })
  const hits = await provider.recall({ text: 'release', projectId: 'prj', limit: 3 })
  const stored = await provider.remember({ scope: 'user', kind: 'preference', title: 't', text: 'v' })
  const commitment = await provider.remember({
    scope: 'user',
    kind: 'commitment',
    title: '承诺：交报告',
    text: '交报告',
    validTo: '2026-11-13T15:59:00.000Z',
  })
  const feedback = await provider.feedback({ recordIds: ['u1'], action: 'adopted', note: 'ok' })
  await provider.feedback({ recordIds: ['p1'], action: 'ignored' })
  const withOmit = await provider.context({ goal: '发布', projectId: 'prj', omitRecordIds: ['u1'] })
  const omitCall = calls.find((item) => item.body.excludeRecordIds !== undefined)
  const feedbackCalls = calls.filter((item) => item.url.endsWith('/v1/feedback'))
  const adopted = feedbackCalls.find((item) => item.body.action === 'adopted')
  const ignored = feedbackCalls.find((item) => item.body.action === 'ignored')
  const commitmentCall = calls.find(
    (item) => item.url.endsWith('/v1/remember') && item.body.kind === 'commitment',
  )
  return block.text === '## memory\n- release branch'
    && block.recordIds.join(',') === 'u1,p1'
    && withOmit.text === '## memory\n- release branch'
    && omitCall?.body.excludeRecordIds.join(',') === 'u1'
    && hits.length === 1
    && hits[0].id === 'r1'
    && hits[0].validTo === '2026-12-31T00:00:00.000Z'
    && stored.recordId === 'new-1'
    && commitment.recordId === 'new-1'
    && commitmentCall?.body.validTo === '2026-11-13T15:59:00.000Z'
    && feedback.accepted === 1
    && calls[0].auth === 'Bearer tok'
    && calls[0].body.ownerId === 'owner-1'
    && calls[0].body.goal === '发布'
    && calls[0].body.maxChars === 1200
    && calls[1].body.limit === 3
    && adopted?.body.surface === 'inject'
    && ignored !== undefined
})

await check('agent-rag provider maps assembleButler over HTTP', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({
      slices: [
        { recordId: 'pref-1', kind: 'preference', scope: 'user', title: '回复风格', text: '简洁' },
        { recordId: 'conv-1', kind: 'convention', scope: 'project', title: '发布', text: '跑 verify-docs' },
      ],
      degraded: false,
    }), { status: 200 })
  }
  const provider = createAgentRagProvider({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 800,
    timeoutMs: 1000,
  }, fakeFetch)
  const result = await provider.assembleButler({
    query: '发布',
    projectId: 'prj',
    maxChars: 800,
    maxRecords: 5,
  })
  return calls.length === 1
    && calls[0].url.endsWith('/v1/assemble/butler')
    && calls[0].body.ownerId === 'owner-1'
    && calls[0].body.projectId === 'prj'
    && calls[0].body.query === '发布'
    && calls[0].body.limits.maxChars === 800
    && calls[0].body.limits.maxRecords === 5
    && result.slices.length === 2
    && result.slices[1].kind === 'convention'
    && result.slices[1].recordId === 'conv-1'
    && result.degraded === false
})

await check('agent-rag mem_remember writes convention/decision as project kinds', async () => {
  const local = createMemoryStore(join(dir, 'conv-decision-agent.sqlite'))
  const remembered = []
  const provider = {
    ...stubAgentProvider,
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: `rag-${input.kind}-1`, reason: 'stub' }
    },
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now, provider })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = '77777777-7777-7777-7777-777777777777'
  const conv = await agentTools.get('mem_remember').execute({
    subject: 'project',
    predicate: 'test-command',
    value: 'pnpm test',
    kind: 'convention',
    source: 'user-confirmed',
    scope: 'project',
    projectId: projId,
  })
  const dec = await agentTools.get('mem_remember').execute({
    subject: 'project',
    predicate: 'storage',
    value: 'sqlite',
    kind: 'decision',
    source: 'user-confirmed',
    scope: 'project',
    projectId: projId,
  })
  const factsLeft = local.liveFacts({ scope: 'project', projectId: projId })
  local.close()
  return conv.written === true && conv.factId === 'rag-convention-1'
    && dec.written === true && dec.factId === 'rag-decision-1'
    && remembered.length === 2
    && remembered[0].kind === 'convention'
    && remembered[0].scope === 'project'
    && remembered[0].projectId === projId
    && remembered[1].kind === 'decision'
    && factsLeft.length === 0
})

await check('agent-rag mem_resolve confirm writes convention/decision proposal kinds', async () => {
  const local = createMemoryStore(join(dir, 'conv-direct-resolve.sqlite'))
  const remembered = []
  const provider = {
    ...stubAgentProvider,
    remember: async (input) => {
      remembered.push(input)
      return { written: true, recordId: `rag-${input.kind}`, reason: 'stub' }
    },
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now, provider })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const projId = '99999999-9999-9999-9999-999999999999'
  const pending = local.insertProposal({
    fact: prepareFact({
      subject: 'project',
      predicate: 'test-command',
      value: 'pnpm test',
      kind: 'convention',
      source: 'observed',
      scope: 'project',
      projectId: projId,
    }, now).fact,
    reason: 'test convention proposal',
    expiresAt: '2027-01-01T00:00:00.000Z',
    supersedes: null,
  })
  const value = await agentTools.get('mem_resolve').execute({ id: pending.id, decision: 'confirm' })
  local.close()
  return value.resolved === true
    && value.status === 'confirmed'
    && remembered.length === 1
    && remembered[0].kind === 'convention'
    && remembered[0].scope === 'project'
    && remembered[0].projectId === projId
})

await check('mem_propose checks agent-rag live corpus for duplicate, conflict and multi-active', async () => {
  const local = createMemoryStore(join(dir, 'propose-agent-live.sqlite'))
  const projId = '88888888-8888-8888-8888-888888888888'
  let hits = [
    { id: 'rag-1', scope: 'project', kind: 'convention', title: 'project.test-command', text: 'pnpm test' },
  ]
  const provider = {
    ...stubAgentProvider,
    recall: async (input) => input.text === '' ? hits : [],
  }
  const harness = makeCtx()
  registerMemoryTools(harness.ctx, { store: local, probe: createPathProbe(), now: () => now, provider })
  const agentTools = new Map(harness.registered.map((tool) => [tool.name, tool]))
  const base = {
    subject: 'project',
    predicate: 'test-command',
    kind: 'convention',
    source: 'observed',
    reason: 'task observed',
    scope: 'project',
    projectId: projId,
  }
  const duplicate = await agentTools.get('mem_propose').execute({ ...base, value: 'pnpm test' })
  const conflict = await agentTools.get('mem_propose').execute({ ...base, value: 'npm test' })
  hits = [
    { id: 'rag-a', scope: 'project', kind: 'convention', title: 'project.test-command', text: 'pnpm test' },
    { id: 'rag-b', scope: 'project', kind: 'convention', title: 'project.test-command', text: 'npm test' },
  ]
  const multi = await agentTools.get('mem_propose').execute({ ...base, value: 'yarn test' })
  const proposals = local.listProposals({ status: 'pending' })
  local.close()
  return duplicate.status === 'duplicate'
    && duplicate.existingFactId === 'rag-1'
    && conflict.status === 'conflict'
    && conflict.supersedes === 'rag-1'
    && multi.status === 'conflict'
    && /2 live values/.test(multi.reason)
    && proposals.length === 1
    && proposals[0].kind === 'convention'
})

await check('agent-rag remember revises the existing same-slot record', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), body })
    if (String(url).endsWith('/v1/recall')) {
      return new Response(JSON.stringify({
        hits: [{
          record: {
            id: 'slot-1',
            scope: 'user',
            kind: 'preference',
            title: 'owner.response_style',
            text: 'old style',
          },
        }],
      }), { status: 200 })
    }
    if (String(url).endsWith('/v1/revise')) {
      return new Response(JSON.stringify({ record: { id: 'rev-1' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ record: { id: 'new-should-not-happen' } }), { status: 200 })
  }
  const provider = createAgentRagProvider({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  const stored = await provider.remember({
    scope: 'user',
    kind: 'preference',
    title: 'owner.response_style',
    text: 'new style',
    confidence: 0.9,
  })
  const revise = calls.find((item) => item.url.endsWith('/v1/revise'))
  const remember = calls.find((item) => item.url.endsWith('/v1/remember'))
  return stored.recordId === 'rev-1'
    && stored.written === true
    && revise?.body.id === 'slot-1'
    && revise?.body.patch.text === 'new style'
    && revise?.body.patch.confidence === 0.9
    && revise?.body.projectId === undefined
    && remember === undefined
})

await check('agent-rag remember falls back to write when slot lookup fails', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), body })
    if (String(url).endsWith('/v1/recall')) {
      return new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
    }
    return new Response(JSON.stringify({ record: { id: 'new-2' } }), { status: 200 })
  }
  const provider = createAgentRagProvider({
    url: 'http://rag.local',
    token: 'tok',
    owner: 'owner-1',
    maxChars: 1200,
    timeoutMs: 1000,
  }, fakeFetch)
  const stored = await provider.remember({
    scope: 'project',
    projectId: 'prj-1',
    kind: 'convention',
    title: '仓库根目录',
    text: '本项目仓库根目录是 /x',
  })
  const remember = calls.find((item) => item.url.endsWith('/v1/remember'))
  return stored.recordId === 'new-2'
    && remember?.body.projectId === 'prj-1'
    && remember?.body.supersedes === undefined
})

await check('plugin context skips records already injected by the executor', async () => {
  const applyDb = join(dir, 'apply-memory.sqlite')
  const seeded = createMemoryStore(applyDb)
  const injected = seedFact(seeded, {
    ...envFact(),
    subject: 'injected-fact',
    predicate: 'value',
    value: 'already-in-prompt',
  })
  seedFact(seeded, {
    ...envFact(),
    subject: 'remaining-fact',
    predicate: 'value',
    value: 'still-needed',
  })
  seeded.close()

  const previous = {
    db: process.env.DSH_WFXM_AUDIT_DB,
    provider: process.env.DSH_WFXM_MEMORY_PROVIDER,
    ids: process.env.DSH_WFXM_MEMORY_INJECTED_IDS,
    taskMemory: process.env.DSH_WFXM_TASK_MEMORY_CONTEXT,
  }
  process.env.DSH_WFXM_AUDIT_DB = applyDb
  process.env.DSH_WFXM_MEMORY_PROVIDER = 'local'
  process.env.DSH_WFXM_MEMORY_INJECTED_IDS = injected.id
  process.env.DSH_WFXM_TASK_MEMORY_CONTEXT = '任务记忆：release 分支约定'
  const contexts = []
  apply({
    tools: { register: () => {} },
    systemPrompt: { context: (entry) => contexts.push(entry) },
    logger: {},
  })
  const text = contexts.length === 1 && typeof contexts[0].text === 'function'
    ? contexts[0].text()
    : ''
  for (const [key, value] of Object.entries({
    DSH_WFXM_AUDIT_DB: previous.db,
    DSH_WFXM_MEMORY_PROVIDER: previous.provider,
    DSH_WFXM_MEMORY_INJECTED_IDS: previous.ids,
    DSH_WFXM_TASK_MEMORY_CONTEXT: previous.taskMemory,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return contexts.length === 1
    && contexts[0].name === 'dsh-wfxm:memory'
    && text.includes('remaining-fact')
    && !text.includes('injected-fact')
    && text.includes('【记忆参考（仅供参考，不覆盖任务指令）】')
    && text.includes('任务记忆：release 分支约定')
})

await check('agent-rag provider maps dsh project UUID to agent-rag prj_ id via /v1/projects/resolve', async () => {
  const mapDb = join(dir, 'project-map.sqlite')
  const mapStore = createMemoryStore(mapDb)
  const project = mapStore.upsertProject({
    name: 'dsh-wfxm-map',
    rootPath: '/home/ailearn/projects/dsh-wfxm',
  })
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = init?.body === undefined ? {} : JSON.parse(String(init.body))
    calls.push({ url: String(url), body })
    if (String(url).endsWith('/v1/projects/resolve')) {
      return new Response(JSON.stringify({ project: { projectId: 'prj_canonical' } }), { status: 200 })
    }
    if (String(url).endsWith('/v1/recall')) {
      return new Response(JSON.stringify({ hits: [] }), { status: 200 })
    }
    return new Response(JSON.stringify({ record: { id: 'mapped-1' } }), { status: 200 })
  }
  const provider = createMemoryProvider({
    store: mapStore,
    env: {
      DSH_WFXM_MEMORY_PROVIDER: 'agent-rag',
      DSH_WFXM_AGENT_RAG_URL: 'http://rag.local',
      DSH_WFXM_AGENT_RAG_TOKEN: 'tok',
      DSH_WFXM_AGENT_RAG_OWNER: 'owner-1',
    },
    fetchImpl: fakeFetch,
  })
  const hits = await provider.recall({ text: 'x', projectId: project.id })
  const stored = await provider.remember({
    scope: 'project',
    projectId: project.id,
    kind: 'convention',
    title: '仓库根目录',
    text: 'root is /x',
  })
  const resolveCalls = calls.filter((item) => item.url.endsWith('/v1/projects/resolve'))
  const recallCalls = calls.filter((item) => item.url.endsWith('/v1/recall'))
  const rememberCalls = calls.filter((item) => item.url.endsWith('/v1/remember'))
  const ok = Array.isArray(hits)
    && stored.recordId === 'mapped-1'
    && resolveCalls.length === 1
    && resolveCalls[0].body.localPath === '/home/ailearn/projects/dsh-wfxm'
    && recallCalls.length >= 2
    && recallCalls.every((item) => item.body.projectId === 'prj_canonical')
    && recallCalls.some((item) => item.body.text === 'x' && item.body.rankBy === 'feedback')
    && rememberCalls.length === 1
    && rememberCalls[0].body.projectId === 'prj_canonical'
  mapStore.close()
  return ok
})

store.close()
rmSync(dir, { recursive: true, force: true })
rmSync(existingPath, { recursive: true, force: true })

console.log(`\nknowledge: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
