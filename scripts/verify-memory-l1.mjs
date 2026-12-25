#!/usr/bin/env node
/**
 * L1 memory benchmark gate (docs/35 §3.1 / M4) — reuses `eval-memory.mjs`.
 *
 * When sibling `agent-rag` is present (AGENT_RAG_ROOT or ../agent-rag), asserts
 * M4 synonym-expansion thresholds on `agent-rag (score)`. Without agent-rag,
 * only runs local sanity (isolation = 0) so CI stays green on checkout-only runs.
 *
 * Full table: `node scripts/eval-memory.mjs [--noise 500]`
 */
import { runMemoryBenchmark } from './eval-memory.mjs'

let pass = 0
let fail = 0

function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log(`PASS  ${name}`)
  } else {
    fail += 1
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const { reports, agentRagPresent, opts } = await runMemoryBenchmark({ noise: 500, topK: 5 })

const local = reports.find((r) => r.engine.startsWith('local'))
const score = reports.find((r) => r.engine === 'agent-rag (score)')

check('L1-M2: local 引擎隔离串台 = 0', local?.isolationLeaks === 0)

if (!agentRagPresent) {
  console.log('SKIP  L1-M4: agent-rag 未检出（设 AGENT_RAG_ROOT 或克隆 ../agent-rag）')
} else {
  const para = score.byCategory.paraphrase
  check(
    'L1-M4: 同义改写 Recall@5 ≥ 75%',
    para.recallAtK !== null && para.recallAtK >= 0.75,
    `got ${para.recallAtK}`,
  )
  check('L1-M4: 跨项目串台 = 0', score.isolationLeaks === 0)
  check(
    'L1-M4: 总 Recall@5 ≥ 95%',
    score.overallRecallAtK >= 0.95,
    `got ${score.overallRecallAtK}`,
  )
  check(
    'L1-M4: P95 延迟 ≤ 150ms（noise 压测）',
    score.noiseP95LatencyMs <= 150,
    `got ${score.noiseP95LatencyMs}ms`,
  )
  const neg = score.byCategory.negative
  check(
    'L1-M4: 负样本误报 ≤ 1/5',
    neg.negativeFalsePositive <= 1,
    `got ${neg.negativeFalsePositive}/${neg.negativeTotal}`,
  )
  console.log(
    `      (fixture noise=${opts.noise}, paraphrase=${(para.recallAtK * 100).toFixed(1)}%, overall=${(score.overallRecallAtK * 100).toFixed(1)}%)`,
  )
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
