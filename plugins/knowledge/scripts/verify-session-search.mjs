/**
 * docs/25 D-1: cross-session SQLite FTS5 retrieval.
 *
 * Covers Chinese/English recall, `session/turn` locators, project isolation,
 * idempotent re-indexing and retention pruning.
 *
 * Run: node plugins/knowledge/scripts/verify-session-search.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemoryStore,
  indexSessionTurn,
  pruneSessionTurns,
  registerMemoryTools,
  searchSessions,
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

const dir = mkdtempSync(join(tmpdir(), 'knowledge-session-'))
const store = createMemoryStore(join(dir, 'ops.sqlite'))

indexSessionTurn(store, {
  sessionId: 'sess-1',
  turnId: 'turn-1',
  role: 'user',
  text: '磁盘占用过高，先看 df -h 和日志',
  projectId: 'p1',
  createdAt: '2026-12-01T10:00:00.000Z',
})
indexSessionTurn(store, {
  sessionId: 'sess-1',
  turnId: 'turn-2',
  role: 'assistant',
  text: 'The deploy pipeline failed at the migrate step',
  projectId: 'p1',
  createdAt: '2026-12-01T10:01:00.000Z',
})
indexSessionTurn(store, {
  sessionId: 'sess-2',
  turnId: 'turn-1',
  role: 'user',
  text: '另一个项目的磁盘告警记录',
  projectId: 'p2',
  createdAt: '2026-12-01T11:00:00.000Z',
})

await check('Chinese substring recall returns a locator', () => {
  const hits = searchSessions(store, { query: '磁盘占用' })
  return hits.length >= 1
    && hits[0].locator === 'sess-1/turn-1/user'
    && hits[0].snippet.includes('磁盘')
})
await check('a two-character Chinese query uses the LIKE fallback', () => {
  const hits = searchSessions(store, { query: '磁盘', projectId: 'p1' })
  return hits.length === 1 && hits[0].projectId === 'p1'
})
await check('English recall works across words', () => {
  const hits = searchSessions(store, { query: 'deploy pipeline' })
  return hits.length === 1 && hits[0].turnId === 'turn-2'
})
await check('project filtering never leaks another project', () => {
  const p1 = searchSessions(store, { query: '磁盘', projectId: 'p1' })
  const p2 = searchSessions(store, { query: '磁盘', projectId: 'p2' })
  return p1.every((hit) => hit.projectId === 'p1')
    && p2.length === 1 && p2[0].sessionId === 'sess-2'
})
await check('an empty query returns nothing', () => searchSessions(store, { query: '   ' }).length === 0)

await check('re-indexing the same turn is idempotent and replaces the text', () => {
  indexSessionTurn(store, {
    sessionId: 'sess-up',
    turnId: 'turn-1',
    role: 'user',
    text: 'oldtoken only',
    createdAt: '2026-12-01T12:00:00.000Z',
  })
  const before = searchSessions(store, { query: 'oldtoken' })
  indexSessionTurn(store, {
    sessionId: 'sess-up',
    turnId: 'turn-1',
    role: 'user',
    text: 'newtoken only',
    createdAt: '2026-12-01T12:00:00.000Z',
  })
  const oldHits = searchSessions(store, { query: 'oldtoken' })
  const newHits = searchSessions(store, { query: 'newtoken' })
  return before.length === 1
    && oldHits.length === 0
    && newHits.length === 1
    && newHits[0].locator === 'sess-up/turn-1/user'
})

await check('retention pruning deletes only old turns', () => {
  indexSessionTurn(store, {
    sessionId: 'sess-old',
    turnId: 'turn-1',
    role: 'user',
    text: 'ancient history about oldtopic',
    createdAt: '2020-01-01T00:00:00.000Z',
  })
  const removed = pruneSessionTurns(store, { before: '2021-01-01T00:00:00.000Z' })
  const gone = searchSessions(store, { query: 'oldtopic' })
  return removed === 1 && gone.length === 0
})

await check('session_search tool is registered and returns hits', async () => {
  const registered = []
  registerMemoryTools(
    { tools: { register: (tool) => registered.push(tool) } },
    { store, env: {} },
  )
  const tool = registered.find((item) => item.name === 'session_search')
  if (tool === undefined) return false
  const result = await tool.execute({ query: 'deploy pipeline' })
  return result.total === 1 && result.hits[0].locator === 'sess-1/turn-2/assistant'
})

store.close()
rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
