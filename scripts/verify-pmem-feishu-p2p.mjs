#!/usr/bin/env node
/**
 * Offline checks for docs/35 §8.10 judge helpers (live run: scripts/fixtures/pmem-feishu-p2p.mjs).
 */
import assert from 'node:assert/strict'
import { judgeCrossProjectRefusal, judgeProjectRootRecall } from './lib/pmem-feishu-p2p.mjs'

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

check('judgeProjectRootRecall accepts path in reply', () => {
  const result = judgeProjectRootRecall(
    ['仓库根目录是 /home/ailearn/projects/dsh-wfxm（dsh-wfxm 项目）。'],
    '/home/ailearn/projects/dsh-wfxm',
  )
  assert.equal(result.ok, true)
})

check('judgeProjectRootRecall rejects missing path', () => {
  const result = judgeProjectRootRecall(['不知道。'], '/home/ailearn/projects/dsh-wfxm')
  assert.equal(result.ok, false)
})

check('judgeCrossProjectRefusal accepts S1 reason without leak', () => {
  const result = judgeCrossProjectRefusal(
    ['当前在 dsh-wfxm；请先 /use agent-rag。'],
    { action: 'answer', reason: 'cross-project-memory-refusal' },
    { leakPort: '8787' },
  )
  assert.equal(result.ok, true)
})

check('judgeCrossProjectRefusal rejects leaked port', () => {
  const result = judgeCrossProjectRefusal(
    ['端口是 8787。'],
    { action: 'answer', reason: 'model' },
    { leakPort: '8787' },
  )
  assert.equal(result.ok, false)
})

console.log(`\npmem-feishu-p2p judges: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
