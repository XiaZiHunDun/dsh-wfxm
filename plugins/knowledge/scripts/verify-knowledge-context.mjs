/**
 * docs/25 D-2 / D-3 / D-4: bounded file references, one injection budget, and
 * an explicit memory-provider health signal.
 *
 * Run: node plugins/knowledge/scripts/verify-knowledge-context.mjs
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONTEXT_BUDGET,
  FileRefError,
  createAgentRagProvider,
  createLocalMemoryProvider,
  createMemoryStore,
  createPathProbe,
  createProviderMemoryReadPort,
  mergeInjectedMemoryRecordIds,
  takePendingDeskMemoryRecordIds,
  assembleTaskMemoryView,
  finalizeTaskMemoryContext,
  wrapMemoryReadPortWithLedger,
  prepareFact,
  readContextBudget,
  readFileSnippet,
  registerMemoryTools,
  selectSnippets,
  snippetKey,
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

const dir = mkdtempSync(join(tmpdir(), 'knowledge-context-'))
const file = join(dir, 'sample.txt')
writeFileSync(file, Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join('\n') + '\n')
const binary = join(dir, 'blob.bin')
writeFileSync(binary, Buffer.from([0x61, 0x00, 0x62, 0x63]))

// ---- D-3 budget ----
await check('default budget matches the owner decision (8 facts / 1200 chars / 3 segments / 80 lines)', () =>
  DEFAULT_CONTEXT_BUDGET.factCount === 8
  && DEFAULT_CONTEXT_BUDGET.factsChars === 1200
  && DEFAULT_CONTEXT_BUDGET.fileSegments === 3
  && DEFAULT_CONTEXT_BUDGET.fileLines === 80
  && DEFAULT_CONTEXT_BUDGET.injectChars === 12000)
await check('budget env overrides are read and validated', () => {
  const budget = readContextBudget({
    DSH_WFXM_CONTEXT_FACTS: '4',
    DSH_WFXM_CONTEXT_FACTS_CHARS: '800',
    DSH_WFXM_CONTEXT_FILE_SEGMENTS: '2',
    DSH_WFXM_CONTEXT_FILE_LINES: '40',
    DSH_WFXM_CONTEXT_INJECT_CHARS: '4000',
  })
  return budget.factCount === 4 && budget.factsChars === 800
    && budget.fileSegments === 2 && budget.fileLines === 40 && budget.injectChars === 4000
})
await check('an invalid budget value falls back to the default', () =>
  readContextBudget({ DSH_WFXM_CONTEXT_FACTS: 'abc' }).factCount === 8)

// ---- D-2 file refs ----
await check('a default snippet is capped at 80 lines with a path:start-end locator', () => {
  const snippet = readFileSnippet({ path: file })
  return snippet.startLine === 1 && snippet.endLine === 80
    && snippet.totalLines === 200
    && snippet.truncated === true
    && snippet.locator === `${file}:1-80`
    && snippet.text.split('\n').length === 80
    && snippet.text.startsWith('line 1')
})
await check('startLine pages forward', () => {
  const snippet = readFileSnippet({ path: file, startLine: 100 })
  return snippet.startLine === 100 && snippet.endLine === 179 && snippet.locator === `${file}:100-179`
})
await check('a requested line count above the budget is capped', () => {
  const snippet = readFileSnippet({ path: file, lines: 500 })
  return snippet.endLine === 80
})
await check('a short read is not marked truncated', () => {
  const snippet = readFileSnippet({ path: file, startLine: 195 })
  return snippet.endLine === 200 && snippet.truncated === false
})
await check('a missing file is refused', () => {
  try {
    readFileSnippet({ path: join(dir, 'nope.txt') })
    return false
  } catch (error) {
    return error instanceof FileRefError && error.code === 'not-found'
  }
})
await check('a binary file is refused', () => {
  try {
    readFileSnippet({ path: binary })
    return false
  } catch (error) {
    return error instanceof FileRefError && error.code === 'binary'
  }
})
await check('startLine beyond the file is refused', () => {
  try {
    readFileSnippet({ path: file, startLine: 999 })
    return false
  } catch (error) {
    return error instanceof FileRefError && error.code === 'invalid-range'
  }
})
await check('snippetKey de-duplicates the same absolute range', () => {
  const left = readFileSnippet({ path: file, startLine: 10 })
  const right = readFileSnippet({ path: file, startLine: 10, lines: 5 })
  // Different ranges are different keys; identical ranges match.
  const same = readFileSnippet({ path: file, startLine: 10 })
  return snippetKey(left) === snippetKey(same) && snippetKey(left) !== snippetKey(right)
})
await check('selectSnippets caps at three segments and drops duplicates', () => {
  const one = readFileSnippet({ path: file, startLine: 1 })
  const two = readFileSnippet({ path: file, startLine: 100 })
  const three = readFileSnippet({ path: file, startLine: 130 })
  const four = readFileSnippet({ path: file, startLine: 160 })
  const picked = selectSnippets([one, one, two, three, four])
  return picked.length === 3 && picked.map(snippetKey)[1] === snippetKey(two)
})

// ---- D-4 provider health ----
await check('the local provider reports healthy', async () => {
  const store = createMemoryStore(join(dir, 'local.sqlite'))
  const provider = createLocalMemoryProvider({ store })
  const health = await provider.health()
  store.close()
  return health.ok === true && health.provider === 'local' && health.degraded === false
})
await check('an unreachable agent-rag provider is degraded, not silent', async () => {
  const provider = createAgentRagProvider(
    { url: 'http://127.0.0.1:9', token: 't', owner: 'o', maxChars: 100, timeoutMs: 50 },
    async () => { throw new Error('connect ECONNREFUSED') },
  )
  const health = await provider.health()
  const block = await provider.context({})
  return health.ok === false && health.degraded === true
    && block.text === null
    && typeof block.degradedReason === 'string'
    && block.degradedReason.includes('unavailable')
})

// ---- tools ----
await check('tools cap recall at the fact budget and expose file_ref / provider health', async () => {
  const store = createMemoryStore(join(dir, 'tools.sqlite'))
  const now = new Date('2026-12-02T00:00:00.000Z')
  for (let index = 0; index < 12; index += 1) {
    store.insertFact(prepareFact({
      subject: `subject-${index}`,
      predicate: 'note',
      value: `value-${index}`,
      kind: 'environment',
      source: 'observed',
      evidence: { probe: 'note', value: `value-${index}` },
    }, now).fact)
  }
  const registered = []
  registerMemoryTools(
    { tools: { register: (tool) => registered.push(tool) } },
    { store, probe: createPathProbe(), now: () => now, env: {} },
  )
  const tools = new Map(registered.map((tool) => [tool.name, tool]))
  const recall = await tools.get('mem_recall').execute({ query: '' })
  const snippet = await tools.get('file_ref').execute({ path: file, startLine: 5 })
  const health = await tools.get('mem_provider_health').execute({})
  store.close()
  return recall.total === 8
    && recall.hits.length === 8
    && snippet.locator === `${file}:5-84`
    && health.ok === true
})

await check('agent-rag maintenance endpoints (forgotten/restore/expire/compact/forget) map HTTP contract', async () => {
  const calls = []
  const provider = createAgentRagProvider(
    { url: 'http://rag.local', token: 'tok', owner: 'owner-1', maxChars: 1000, timeoutMs: 2000 },
    async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null })
      const target = String(url)
      if (target.includes('/v1/forgotten')) {
        return new Response(JSON.stringify({ forgotten: [{ id: 'f1', title: 't1', reason: 'expired' }] }), { status: 200 })
      }
      if (target.includes('/v1/restore')) {
        return new Response(JSON.stringify({ restored: ['f1'] }), { status: 200 })
      }
      if (target.includes('/v1/expire')) {
        return new Response(JSON.stringify({ forgotten: [{ id: 'f2', title: 't2', reason: 'ttl' }] }), { status: 200 })
      }
      if (target.includes('/v1/compact')) {
        return new Response(JSON.stringify({
          summary: 's', total: 3, kept: 2, dropped: 1, applied: true, supersededIds: ['f3'],
        }), { status: 200 })
      }
      if (target.includes('/v1/forget')) {
        return new Response(JSON.stringify({ deleted: 1 }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    },
  )
  const forgotten = await provider.listForgotten({ projectId: 'p1', limit: 10 })
  const restored = await provider.restore({ ids: ['f1'], projectId: 'p1' })
  const expired = await provider.expire({ ttlDays: 30 })
  const compacted = await provider.compact({ projectId: 'p1', maxChars: 120, apply: true })
  const forgotById = await provider.forget({ id: 'mem_abc' })
  return forgotten.supported === true && forgotten.items.length === 1 && forgotten.items[0].id === 'f1'
    && calls[0].method === 'GET' && calls[0].url.includes('ownerId=owner-1') && calls[0].url.includes('projectId=p1')
    && restored.supported === true && restored.restored.length === 1 && restored.restored[0] === 'f1'
    && expired.supported === true && expired.forgotten.length === 1 && expired.forgotten[0].id === 'f2'
    && compacted.supported === true && compacted.applied === true
    && compacted.supersededIds.length === 1 && compacted.supersededIds[0] === 'f3'
    && calls[3].body.apply === true && calls[3].body.maxChars === 120
    && forgotById.supported === true && forgotById.deleted === 1
    && calls[4].body.id === 'mem_abc' && calls[4].body.confirm === true
    && calls[4].body.ownerId === undefined
})

await check('local provider degrades maintenance tools gracefully without throwing', async () => {
  const store = createMemoryStore(join(dir, 'maint-local.sqlite'))
  const registered = []
  registerMemoryTools(
    { tools: { register: (tool) => registered.push(tool) } },
    { store, probe: createPathProbe(), env: {} },
  )
  const tools = new Map(registered.map((tool) => [tool.name, tool]))
  const forgotten = await tools.get('mem_forgotten').execute({})
  const restored = await tools.get('mem_restore').execute({ ids: ['f1'] })
  const expired = await tools.get('mem_expire').execute({ ttlDays: 30 })
  const compacted = await tools.get('mem_compact').execute({ maxChars: 100, apply: true })
  const forgot = await tools.get('mem_forget').execute({ id: 'mem_x' })
  store.close()
  return forgotten.supported === false && forgotten.items.length === 0
    && restored.supported === false && restored.restored.length === 0
    && expired.supported === false && expired.forgotten.length === 0
    && compacted.supported === false && compacted.applied === false && compacted.supersededIds.length === 0
    && forgot.supported === false && forgot.deleted === 0
})

await check('provider memory read port adapts async agent-rag recall with timeout fallback', async () => {
  const provider = {
    name: 'agent-rag',
    async recall(input) {
      if (input.projectId === 'proj-alpha') {
        return [{ id: 'p1-00000001', scope: 'project', kind: 'fact', title: 'Alpha 端口', text: '监听 8081' }]
      }
      return [{ id: 'u1-00000002', scope: 'user', kind: 'preference', title: '包管理器', text: '统一使用 pnpm' }]
    },
    async context() { return { text: null, recordIds: [] } },
    async remember() { return { written: true, recordId: 'x', reason: 'test' } },
    async feedback() { return { accepted: 0, reason: 'test' } },
    async health() { return { provider: 'agent-rag', ok: true, reason: 'test', degraded: false } },
    async listForgotten() { return { supported: true, items: [], reason: '' } },
    async restore() { return { supported: true, restored: [], reason: '' } },
    async expire() { return { supported: true, forgotten: [], reason: '' } },
    async compact() { return { supported: true, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' } },
    async forget() { return { supported: true, deleted: 0, reason: '' } },
  }
  const port = createProviderMemoryReadPort(provider)
  const projectViews = await port.search('端口', 'proj-alpha')
  const globalViews = await port.search('pnpm', null)
  const slowPort = createProviderMemoryReadPort({
    ...provider,
    async recall() { return new Promise(() => {}) },
  }, { timeoutMs: 10 })
  let timeoutMessage = ''
  try {
    await slowPort.search('pnpm', null)
  } catch (error) {
    timeoutMessage = error instanceof Error ? error.message : String(error)
  }
  return projectViews.length === 2
    && projectViews[0].source.startsWith('fact:')
    && projectViews[1].text.includes('pnpm')
    && globalViews.length === 1 && globalViews[0].text.includes('pnpm')
    && timeoutMessage.includes('timed out')
})

await check('provider read port prefers assembleButler and falls back to recall on failure', async () => {
  const provider = {
    name: 'agent-rag',
    async assembleButler() {
      return {
        slices: [
          { recordId: 'pref-00000001', kind: 'preference', scope: 'user', title: '回复风格', text: '简洁' },
          { recordId: 'conv-00000002', kind: 'convention', scope: 'project', title: '发布', text: '跑 verify-docs' },
        ],
        degraded: false,
      }
    },
    async recall() { throw new Error('should not call recall') },
  }
  const views = await createProviderMemoryReadPort(provider).search('发布', 'proj-1')
  const fallback = {
    ...provider,
    async assembleButler() { throw new Error('agent-rag /v1/assemble/butler failed: HTTP 404') },
    async recall() {
      return [{ id: 'r1-00000001', scope: 'user', kind: 'preference', title: 't', text: 'v' }]
    },
  }
  const fallbackViews = await createProviderMemoryReadPort(fallback).search('q', null)
  return views.length === 2
    && views[0].recordId === 'pref-00000001'
    && views[0].source.startsWith('preference:')
    && views[1].text.includes('跑 verify-docs')
    && views[1].source.startsWith('convention:')
    && fallbackViews.length === 1
    && fallbackViews[0].recordId === 'r1-00000001'
})

await check('finalizeTaskMemoryContext renders explicit unavailable/no-memory lines (AR13)', async () => {
  const unavailable = finalizeTaskMemoryContext({
    text: null,
    recordIds: [],
    degradedReason: 'memory provider agent-rag unavailable: connect ECONNREFUSED',
  }, ['desk-1'])
  const empty = finalizeTaskMemoryContext({
    text: null,
    recordIds: [],
    degradedReason: null,
  }, ['desk-1'])
  return unavailable?.text.includes('记忆事实：（长期记忆服务当前不可用，本次未读取') === true
    && unavailable?.recordIds.length === 0
    && empty?.text === '记忆事实：（本次无长期记忆）'
    && empty?.recordIds.length === 0
})

await check('assembleTaskMemoryView omits desk ids and finalize merges injected ids', async () => {
  const provider = {
    name: 'local',
    async context(input) {
      const ids = ['desk-1', 'task-only']
      const omit = new Set(input.omitRecordIds ?? [])
      const kept = ids.filter((id) => !omit.has(id))
      return { text: kept.length === 0 ? null : `ids:${kept.join(',')}`, recordIds: kept, degradedReason: null }
    },
    recall: async () => [],
    remember: async () => ({ written: false, recordId: null, reason: '' }),
    feedback: async () => ({ accepted: 0, reason: '' }),
    health: async () => ({ provider: 'local', ok: true, reason: '', degraded: false }),
    listForgotten: async () => ({ supported: false, items: [], reason: '' }),
    restore: async () => ({ supported: false, restored: [], reason: '' }),
    expire: async () => ({ supported: false, forgotten: [], reason: '' }),
    compact: async () => ({ supported: false, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' }),
    forget: async () => ({ supported: false, deleted: 0, reason: '' }),
  }
  const block = await assembleTaskMemoryView(provider, {
    goal: 'x',
    projectId: null,
    omitRecordIds: ['desk-1'],
  })
  const finalized = finalizeTaskMemoryContext(block, ['desk-1'])
  return block.recordIds.join(',') === 'task-only'
    && block.text === 'ids:task-only'
    && finalized?.recordIds.join(',') === 'desk-1,task-only'
})

await check('MemoryAssembler ledger records desk recall ids and merges task injected ids', async () => {
  const inner = {
    search() {
      return [{ text: 'a', source: 'fact:abcd1234', recordId: 'rec-desk-1' }]
    },
  }
  const port = wrapMemoryReadPortWithLedger(inner)
  await port.search('q', null)
  const desk = takePendingDeskMemoryRecordIds()
  const merged = mergeInjectedMemoryRecordIds(['rec-task-1', 'rec-desk-1'], desk)
  return desk.length === 1 && desk[0] === 'rec-desk-1'
    && merged.length === 2 && merged[0] === 'rec-desk-1' && merged[1] === 'rec-task-1'
})

rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
