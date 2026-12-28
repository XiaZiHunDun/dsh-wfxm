#!/usr/bin/env node
/**
 * Offline checks for docs/35 §8.10 judge helpers (live run: scripts/fixtures/pmem-feishu-p2p.mjs).
 */
import assert from 'node:assert/strict'
import {
  decideAgentRagSlotWrite,
  judgeAgentRagProjectHit,
  judgeAgentRagProjectRoot,
  judgeAgentRagRememberOk,
  judgeAgentRagUserHit,
  buildPmemFeishuSteps,
  judgeConfirmedProposalRow,
  judgeCrossProjectRefusal,
  judgeImplicitMemoryAck,
  judgePendingProposalRow,
  judgeProjectRootRecall,
  judgeProjectSentinelRecall,
  judgeProposalConfirmRoute,
  PMEM_PROJECT_SENTINEL_PORT,
  PMEM_PROPOSAL_CHAIN_SENTINEL,
} from './lib/pmem-feishu-p2p.mjs'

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

check('judgeImplicitMemoryAck requires answer without over-promise', () => {
  const ok = judgeImplicitMemoryAck({ action: 'answer' }, ['好的，我会尽量简短回复。'])
  assert.equal(ok.ok, true)
  const bad = judgeImplicitMemoryAck({ action: 'accept' }, ['已记住。'])
  assert.equal(bad.ok, false)
})

check('judgePendingProposalRow matches sentinel in value', () => {
  const ok = judgePendingProposalRow({
    id: 'p-1',
    status: 'pending',
    value: `代号 ${PMEM_PROPOSAL_CHAIN_SENTINEL}`,
  })
  assert.equal(ok.ok, true)
})

check('judgeConfirmedProposalRow accepts confirmed status', () => {
  assert.equal(judgeConfirmedProposalRow({ id: 'p-1', status: 'confirmed' }).ok, true)
})

check('judgeProposalConfirmRoute prefers desk S1 reason', () => {
  const desk = judgeProposalConfirmRoute({ action: 'accept', reason: 'desk:memory-proposal-confirm' })
  assert.equal(desk.ok, true)
  const legacy = judgeProposalConfirmRoute({ action: 'accept', reason: '确认提案 a012b595' })
  assert.equal(legacy.ok, true)
  const bad = judgeProposalConfirmRoute({ action: 'answer', reason: 'model' })
  assert.equal(bad.ok, false)
})

check('judgeAgentRagUserHit requires user scope and sentinel text', () => {
  assert.equal(judgeAgentRagUserHit([{ scope: 'user', text: PMEM_PROPOSAL_CHAIN_SENTINEL }]).ok, true)
})

check('judgeProjectSentinelRecall accepts port in reply', () => {
  const result = judgeProjectSentinelRecall(['哨兵端口是 19443。'], PMEM_PROJECT_SENTINEL_PORT)
  assert.equal(result.ok, true)
})

check('judgeAgentRagProjectRoot requires project scope path', () => {
  const root = '/home/ailearn/projects/dsh-wfxm'
  const ok = judgeAgentRagProjectRoot([
    { scope: 'project', text: `仓库根目录 ${root}` },
  ], root)
  assert.equal(ok.ok, true)
})

check('judgeAgentRagRememberOk accepts stored record', () => {
  assert.equal(judgeAgentRagRememberOk({ ok: true, recordId: 'r-1' }).ok, true)
  assert.equal(judgeAgentRagRememberOk({ ok: false, detail: 'HTTP 500' }).ok, false)
})

check('buildPmemFeishuSteps uses agent-rag remember for PMEM-R0/ROOT', () => {
  const steps = buildPmemFeishuSteps({
    projectA: 'dsh-wfxm',
    projectB: 'agent-rag',
    expectedRoot: '/tmp/root',
    leakPort: '8787',
  })
  const r0 = steps.find((s) => s.id === 'PMEM-R0')
  const root = steps.find((s) => s.id === 'PMEM-ROOT')
  assert.ok(r0?.agentRagRemember?.scope === 'project')
  assert.ok(root?.agentRagRemember?.text?.includes('/tmp/root'))
  assert.equal(typeof r0?.text, 'undefined')
})

check('judgeAgentRagProjectHit requires project scope hit', () => {
  const ok = judgeAgentRagProjectHit([
    { scope: 'project', text: '本项目集成测试哨兵端口是 19443' },
  ])
  assert.equal(ok.ok, true)
  const bad = judgeAgentRagProjectHit([{ scope: 'user', text: '19443' }])
  assert.equal(bad.ok, false)
})

check('judgeCrossProjectRefusal rejects leaked port', () => {
  const result = judgeCrossProjectRefusal(
    ['端口是 8787。'],
    { action: 'answer', reason: 'model' },
    { leakPort: '8787' },
  )
  assert.equal(result.ok, false)
})

check('decideAgentRagSlotWrite reuses identical slot, revises changed, writes empty', () => {
  const target = {
    scope: 'project',
    kind: 'convention',
    title: '集成测试哨兵端口',
    text: '本项目集成测试哨兵端口是 19443',
  }
  const hits = [{
    id: 'r-1',
    scope: 'project',
    kind: 'convention',
    title: '集成测试哨兵端口',
    text: '本项目集成测试哨兵端口是 19443',
  }]
  assert.deepEqual(decideAgentRagSlotWrite(hits, target), { action: 'reuse', recordId: 'r-1' })
  assert.deepEqual(
    decideAgentRagSlotWrite(hits, { ...target, text: '本项目集成测试哨兵端口是 19555' }),
    { action: 'revise', recordId: 'r-1' },
  )
  assert.deepEqual(decideAgentRagSlotWrite([], target), { action: 'write', recordId: null })
  // Different kind or title is a different slot.
  assert.deepEqual(
    decideAgentRagSlotWrite([{ ...hits[0], title: '仓库根目录' }], target),
    { action: 'write', recordId: null },
  )
})

console.log(`\npmem-feishu-p2p judges: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
