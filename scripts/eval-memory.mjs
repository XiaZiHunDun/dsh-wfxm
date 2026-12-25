#!/usr/bin/env node
/**
 * L1 offline memory benchmark (docs/35 §3.1, Slice M1).
 *
 * Runs the 64-case Chinese Personal Agent benchmark in a shared store (so every
 * memory competes for Top-5, rather than 1-record toy lookups) across:
 *   1. local (`createLocalMemoryProvider` over SQLite)
 *   2. agent-rag BM25 (`rankBy: "score"`)
 *   3. agent-rag Salience (`rankBy: "salience"`)
 *
 * Usage:
 *   node --experimental-strip-types scripts/eval-memory.mjs [--noise 500] [--json]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createLocalMemoryProvider,
  createMemoryStore,
  prepareFact,
} from '../plugins/knowledge/lib/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const FIXTURE_PATH = join(REPO_ROOT, 'plugins/knowledge/fixtures/memory-benchmark.json')
const DEFAULT_AGENT_RAG_ROOT = resolve(REPO_ROOT, '../agent-rag')

function parseArgs(argv) {
  let noise = 500
  let json = false
  let topK = 5
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') json = true
    else if (arg === '--noise' && argv[i + 1]) {
      noise = Math.max(0, Number.parseInt(argv[i + 1], 10) || 0)
      i += 1
    } else if (arg === '--top-k' && argv[i + 1]) {
      topK = Math.max(1, Number.parseInt(argv[i + 1], 10) || 5)
      i += 1
    }
  }
  return { noise, json, topK }
}

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function makeNoiseRecords(count) {
  const topics = [
    ['采购清单', '办公室需要补充打印纸、白板笔和咖啡滤纸'],
    ['会议纪要', '讨论了季度排期、接口联调进度与灰度窗口'],
    ['运维巡检', '检查磁盘水位、内存负载与定时任务执行日志'],
    ['学习笔记', '整理了分布式共识、索引压缩与缓存淘汰策略'],
    ['项目备忘', '记录了模块拆分方案、构建脚本与依赖版本'],
  ]
  const records = []
  for (let i = 0; i < count; i += 1) {
    const [prefix, body] = topics[i % topics.length]
    records.push({
      scope: 'user',
      kind: 'preference',
      title: `${prefix}#${i + 1}`,
      text: `第 ${i + 1} 条历史记录：${body}（批次 B${Math.floor(i / 25)}，编号 N${1000 + i}）`,
    })
  }
  return records
}

function summarizeEngine(name, results, latenciesMs, noiseLatenciesMs) {
  const byCategory = {}
  const categories = ['explicit', 'implicit', 'conflict', 'paraphrase', 'isolation', 'negative', 'noise']
  for (const cat of categories) {
    const rows = results.filter((r) => r.category === cat)
    const positive = rows.filter((r) => r.expectedId !== null)
    const hits = positive.filter((r) => r.rank !== null).length
    const top1 = positive.filter((r) => r.rank === 1).length
    const mrr = positive.length === 0
      ? null
      : Number((positive.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / positive.length).toFixed(3))
    const leaks = rows.filter((r) => r.forbiddenHit).length
    const negRows = rows.filter((r) => r.expectedId === null)
    const negFalsePos = negRows.filter((r) => r.hitCount > 0).length
    byCategory[cat] = {
      total: rows.length,
      positive: positive.length,
      recallAtK: positive.length === 0 ? null : Number((hits / positive.length).toFixed(3)),
      top1Rate: positive.length === 0 ? null : Number((top1 / positive.length).toFixed(3)),
      mrr,
      forbiddenHits: leaks,
      negativeTotal: negRows.length,
      negativeFalsePositive: negFalsePos,
    }
  }

  const allPositive = results.filter((r) => r.expectedId !== null && r.category !== 'noise')
  const overallRecall = allPositive.length === 0
    ? 0
    : Number((allPositive.filter((r) => r.rank !== null).length / allPositive.length).toFixed(3))
  const overallMrr = allPositive.length === 0
    ? 0
    : Number((allPositive.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / allPositive.length).toFixed(3))
  const isolationLeaks = results.filter((r) => r.category === 'isolation' && r.forbiddenHit).length
  const conflictPass = results.filter((r) => r.category === 'conflict' && r.rank === 1 && !r.forbiddenHit).length
  const conflictTotal = results.filter((r) => r.category === 'conflict').length

  return {
    engine: name,
    overallRecallAtK: overallRecall,
    overallMrr,
    conflictAccuracy: conflictTotal === 0 ? 0 : Number((conflictPass / conflictTotal).toFixed(3)),
    isolationLeaks,
    p95LatencyMs: percentile(latenciesMs, 95),
    noiseP95LatencyMs: percentile(noiseLatenciesMs, 95),
    byCategory,
    misses: results
      .filter((r) => (r.expectedId !== null && r.rank === null) || r.forbiddenHit)
      .map((r) => ({ id: r.id, category: r.category, query: r.query, rank: r.rank, forbiddenHit: r.forbiddenHit })),
  }
}

async function runLocalEngine(cases, { noise, topK }) {
  const dir = mkdtempSync(join(tmpdir(), 'wfxm-mem-eval-'))
  const store = createMemoryStore(join(dir, 'ops.sqlite'))
  store.upsertProject({ id: 'proj-alpha', name: 'proj-alpha', rootPath: '/tmp/proj-alpha' })
  store.upsertProject({ id: 'proj-beta', name: 'proj-beta', rootPath: '/tmp/proj-beta' })
  const provider = createLocalMemoryProvider({ store })

  const refToId = new Map()
  const now = new Date('2026-12-24T00:00:00.000Z')
  let seq = 0

  async function writeItem(caseId, item) {
    seq += 1
    const ts = new Date(now.getTime() + seq * 1000)
    const supersedes = item.supersedesRef ? [refToId.get(`${caseId}:${item.supersedesRef}`)].filter(Boolean) : []
    if (item.scope === 'project') {
      const prepared = prepareFact({
        scope: 'project',
        projectId: item.projectId,
        subject: item.title,
        predicate: 'note',
        value: item.text,
        kind: 'environment',
        source: 'observed',
        evidence: { probe: 'benchmark', value: item.text },
      }, ts)
      const stored = store.insertFact(prepared.fact)
      for (const oldId of supersedes) store.supersedeFact(oldId, stored.id)
      return stored.id
    }
    const res = await provider.remember({
      scope: 'user',
      kind: 'preference',
      title: item.title,
      text: item.text,
      supersedes,
    })
    return res.recordId
  }

  // Write non-noise cases into one shared store
  const nonNoise = cases.filter((c) => c.category !== 'noise')
  const noiseCases = cases.filter((c) => c.category === 'noise')
  for (const c of nonNoise) {
    for (const item of c.writes) {
      const id = await writeItem(c.id, item)
      refToId.set(`${c.id}:${item.ref}`, id)
    }
  }

  const results = []
  const latencies = []
  for (const c of nonNoise) {
    const t0 = performance.now()
    const hits = await provider.recall({
      text: c.query,
      projectId: c.queryProjectId ?? null,
      limit: topK,
    })
    latencies.push(performance.now() - t0)
    const expectedId = c.expectedRef ? refToId.get(`${c.id}:${c.expectedRef}`) ?? null : null
    const forbiddenId = c.forbiddenRef ? refToId.get(`${c.id}:${c.forbiddenRef}`) ?? null : null
    const rankIdx = expectedId ? hits.findIndex((h) => h.id === expectedId) : -1
    results.push({
      id: c.id,
      category: c.category,
      query: c.query,
      expectedId,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      forbiddenHit: forbiddenId ? hits.some((h) => h.id === forbiddenId) : false,
      hitCount: hits.length,
    })
  }

  // Inject background noise + noise test cases
  for (const n of makeNoiseRecords(noise)) {
    await provider.remember({ scope: 'user', kind: 'preference', title: n.title, text: n.text })
  }
  for (const c of noiseCases) {
    for (const item of c.writes) {
      const id = await writeItem(c.id, item)
      refToId.set(`${c.id}:${item.ref}`, id)
    }
  }
  const noiseLatencies = []
  for (const c of noiseCases) {
    const t0 = performance.now()
    const hits = await provider.recall({ text: c.query, projectId: null, limit: topK })
    noiseLatencies.push(performance.now() - t0)
    const expectedId = c.expectedRef ? refToId.get(`${c.id}:${c.expectedRef}`) ?? null : null
    const rankIdx = expectedId ? hits.findIndex((h) => h.id === expectedId) : -1
    results.push({
      id: c.id,
      category: c.category,
      query: c.query,
      expectedId,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      forbiddenHit: false,
      hitCount: hits.length,
    })
  }

  store.close()
  rmSync(dir, { recursive: true, force: true })
  return summarizeEngine('local (SQLite)', results, latencies, noiseLatencies)
}

async function runAgentRagEngine(cases, { noise, topK, rankBy }) {
  const ragRoot = process.env.AGENT_RAG_ROOT ?? DEFAULT_AGENT_RAG_ROOT
  const storeFile = join(ragRoot, 'packages/store-text/src/in-memory-text-store.ts')
  const serviceFile = join(ragRoot, 'packages/server/src/service.ts')
  if (!existsSync(storeFile) || !existsSync(serviceFile)) {
    return null
  }
  const { InMemoryTextStore } = await import(pathToFileURL(storeFile).href)
  const { AgentRagService } = await import(pathToFileURL(serviceFile).href)

  const store = new InMemoryTextStore()
  const ownerId = 'owner-bench'
  const service = new AgentRagService({ store, defaultOwnerId: ownerId })
  const refToId = new Map()

  async function writeItem(caseId, item) {
    const supersedes = item.supersedesRef ? [refToId.get(`${caseId}:${item.supersedesRef}`)].filter(Boolean) : undefined
    const rec = await service.remember({
      ownerId,
      scope: item.scope,
      ...(item.projectId ? { projectId: item.projectId } : {}),
      kind: item.kind === 'fact' ? 'decision' : 'preference',
      title: item.title,
      text: item.text,
      ...(supersedes && supersedes.length > 0 ? { supersedes } : {}),
    })
    return rec.id
  }

  async function recallMerged(query, projectId) {
    // Project context in Personal Agent reads global preferences U current project facts (docs/13 §2.2).
    if (projectId) {
      const [projHits, userHits] = await Promise.all([
        service.recall({ ownerId, projectId, text: query, limit: topK, rankBy }),
        service.recall({ ownerId, text: query, limit: topK, rankBy }),
      ])
      const merged = [...projHits, ...userHits].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      const seen = new Set()
      const dedup = []
      for (const hit of merged) {
        if (seen.has(hit.record.id)) continue
        seen.add(hit.record.id)
        dedup.push(hit)
        if (dedup.length >= topK) break
      }
      return dedup
    }
    return service.recall({ ownerId, text: query, limit: topK, rankBy })
  }

  const nonNoise = cases.filter((c) => c.category !== 'noise')
  const noiseCases = cases.filter((c) => c.category === 'noise')
  for (const c of nonNoise) {
    for (const item of c.writes) {
      const id = await writeItem(c.id, item)
      refToId.set(`${c.id}:${item.ref}`, id)
    }
  }

  const results = []
  const latencies = []
  for (const c of nonNoise) {
    const t0 = performance.now()
    const hits = await recallMerged(c.query, c.queryProjectId ?? null)
    latencies.push(performance.now() - t0)
    const expectedId = c.expectedRef ? refToId.get(`${c.id}:${c.expectedRef}`) ?? null : null
    const forbiddenId = c.forbiddenRef ? refToId.get(`${c.id}:${c.forbiddenRef}`) ?? null : null
    const rankIdx = expectedId ? hits.findIndex((h) => h.record.id === expectedId) : -1
    results.push({
      id: c.id,
      category: c.category,
      query: c.query,
      expectedId,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      forbiddenHit: forbiddenId ? hits.some((h) => h.record.id === forbiddenId) : false,
      hitCount: hits.length,
    })
  }

  for (const n of makeNoiseRecords(noise)) {
    await service.remember({ ownerId, scope: 'user', kind: 'preference', title: n.title, text: n.text })
  }
  for (const c of noiseCases) {
    for (const item of c.writes) {
      const id = await writeItem(c.id, item)
      refToId.set(`${c.id}:${item.ref}`, id)
    }
  }
  const noiseLatencies = []
  for (const c of noiseCases) {
    const t0 = performance.now()
    const hits = await recallMerged(c.query, null)
    noiseLatencies.push(performance.now() - t0)
    const expectedId = c.expectedRef ? refToId.get(`${c.id}:${c.expectedRef}`) ?? null : null
    const rankIdx = expectedId ? hits.findIndex((h) => h.record.id === expectedId) : -1
    results.push({
      id: c.id,
      category: c.category,
      query: c.query,
      expectedId,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      forbiddenHit: false,
      hitCount: hits.length,
    })
  }

  return summarizeEngine(`agent-rag (${rankBy})`, results, latencies, noiseLatencies)
}

function pct(v) {
  return v === null || v === undefined ? '  -  ' : `${(v * 100).toFixed(1).padStart(5)}%`
}

function printTable(reports, { noise, topK }) {
  console.log(`\nL1 长期记忆离线评测基线（64 例 · Top-${topK} · 背景噪音 ${noise} 条）\n`)
  const header = [
    '引擎'.padEnd(22),
    '总Recall',
    'MRR   ',
    '显式A ',
    '隐式B ',
    '冲突C ',
    '改写D ',
    '隔离E ',
    '串台',
    '负样本误报',
    `抗噪F(${noise})`,
    'P95ms',
  ]
  console.log(header.join(' | '))
  console.log('-'.repeat(118))
  for (const r of reports) {
    const neg = r.byCategory.negative
    const row = [
      r.engine.padEnd(22),
      pct(r.overallRecallAtK),
      r.overallMrr.toFixed(3).padStart(6),
      pct(r.byCategory.explicit.recallAtK),
      pct(r.byCategory.implicit.recallAtK),
      pct(r.conflictAccuracy),
      pct(r.byCategory.paraphrase.recallAtK),
      pct(r.byCategory.isolation.recallAtK),
      String(r.isolationLeaks).padStart(4),
      `${neg.negativeFalsePositive}/${neg.negativeTotal}`.padStart(10),
      pct(r.byCategory.noise.recallAtK).padStart(11),
      `${r.noiseP95LatencyMs}ms`.padStart(6),
    ]
    console.log(row.join(' | '))
  }
  console.log('')
  for (const r of reports) {
    if (r.misses.length > 0) {
      console.log(`[${r.engine}] 未命中/违规明细 (${r.misses.length} 条):`)
      for (const m of r.misses.slice(0, 15)) {
        console.log(`  - ${m.id} (${m.category}) "${m.query}"${m.forbiddenHit ? ' [FORBIDDEN HIT]' : ''}`)
      }
      if (r.misses.length > 15) console.log(`  ... 其余 ${r.misses.length - 15} 条`)
    }
  }
}

/** @param {{ noise?: number, topK?: number }} [options] */
export async function runMemoryBenchmark(options = {}) {
  const opts = {
    noise: options.noise ?? 500,
    topK: options.topK ?? 5,
    json: false,
  }
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'))
  const cases = fixture.cases
  const reports = []
  reports.push(await runLocalEngine(cases, opts))
  const ragScore = await runAgentRagEngine(cases, { ...opts, rankBy: 'score' })
  if (ragScore) reports.push(ragScore)
  const ragSalience = await runAgentRagEngine(cases, { ...opts, rankBy: 'salience' })
  if (ragSalience) reports.push(ragSalience)
  return { fixtureVersion: fixture.version, opts, reports, agentRagPresent: ragScore !== null }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const { fixtureVersion, reports } = await runMemoryBenchmark(opts)

  if (opts.json) {
    console.log(JSON.stringify({ version: fixtureVersion, opts, reports }, null, 2))
  } else {
    printTable(reports, opts)
  }
}

const isMain = process.argv[1]
  && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  await main()
}
