#!/usr/bin/env node
/**
 * docs/25 I-5c: capability proposals bound to Feishu approval cards.
 *
 *  1. migration adds `task_id` / `approval_id` and bumps module ⑥ to v9;
 *  2. propose records the originating task; sets/clears the card ticket;
 *  3. approve installs, reject does not, repeat is `not-pending`;
 *  4. the host `approvalEffect` fires after a successful answer, even with no
 *     task, and a failing effect never changes the answer result;
 *  5. the R1 tool reads `DSH_WFXM_TASK_ID`.
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApprovalStore } from '@dsh-wfxm/governance'
import { createHostPorts } from '@dsh-wfxm/host'
import {
  applyCapabilityApprovalDecision,
  createMemoryStore,
  proposeSkillInstall,
  registerCapabilityTools,
} from '../lib/index.js'

const require = createRequire(new URL('../package.json', import.meta.url))
const DatabaseConstructor = require('better-sqlite3')

let pass = 0
let fail = 0

async function check(label, fn) {
  try {
    const result = await fn()
    if (result !== true) throw new Error('assertion returned false')
    pass += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    fail += 1
    console.log(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const base = mkdtempSync(join(tmpdir(), 'dsh-wfxm-cap-approval-'))
const repo = join(base, 'repo')
mkdirSync(join(repo, '.agents', 'skills'), { recursive: true })
const dbPath = join(base, 'cap.sqlite')
const store = createMemoryStore(dbPath)

const policy = {
  install: 'allow',
  sources: ['filesystem'],
  network: 'off',
  allow: [],
  deny: [],
  skillTrust: 'owner',
  autoEnable: false,
}

function writeSkill(dir, name) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\nversion: 1.0.0\ndescription: ${name} test skill\n---\nbody\n`,
  )
}

await check('migration adds task_id / approval_id and bumps memory to v10', () => {
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  const columns = db
    .prepare('PRAGMA table_info(capability_proposals)')
    .all()
    .map((row) => row.name)
  const version = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'memory'")
    .get()
    .version
  db.close()
  return columns.includes('task_id') && columns.includes('approval_id') && version === 10
})

await check('proposal records taskId and the approval ticket', () => {
  const source = join(base, 'source', 'bound-skill')
  writeSkill(source, 'bound-skill')
  const proposed = proposeSkillInstall(store, { path: source, root: repo, taskId: 'task-1' })
  assert.equal(proposed.proposal.taskId, 'task-1')
  assert.equal(proposed.proposal.approvalId, null)
  const updated = store.setCapabilityProposalApproval(proposed.proposal.id, 'approval-1')
  assert.equal(updated?.approvalId, 'approval-1')
  assert.equal(store.setCapabilityProposalApproval('missing', 'approval-2'), null)
  assert.throws(() => store.setCapabilityProposalApproval(proposed.proposal.id, ' '))
  return true
})

await check('approve installs the skill and reject does not', () => {
  const approvedSource = join(base, 'source', 'approved-skill')
  writeSkill(approvedSource, 'approved-skill')
  const approved = proposeSkillInstall(store, { path: approvedSource, root: repo, taskId: 'task-2' })
  const installed = applyCapabilityApprovalDecision(store, {
    proposalId: approved.proposal.id,
    decision: 'approved',
    actor: 'owner',
    root: repo,
    policy,
  })
  assert.equal(installed.code, 'installed')
  assert.equal(installed.ok, true)
  assert.equal(installed.proposal?.status, 'installed')
  assert.ok(existsSync(join(repo, '.agents', 'skills', 'approved-skill')))

  const rejectedSource = join(base, 'source', 'rejected-skill')
  writeSkill(rejectedSource, 'rejected-skill')
  const rejected = proposeSkillInstall(store, { path: rejectedSource, root: repo, taskId: 'task-3' })
  const denied = applyCapabilityApprovalDecision(store, {
    proposalId: rejected.proposal.id,
    decision: 'rejected',
    actor: 'owner',
    root: repo,
    policy,
  })
  assert.equal(denied.code, 'rejected')
  assert.equal(denied.proposal?.status, 'rejected')
  assert.ok(!existsSync(join(repo, '.agents', 'skills', 'rejected-skill')))
  return true
})

await check('repeated decision and missing proposal are reported, not thrown', () => {
  const source = join(base, 'source', 'repeat-skill')
  writeSkill(source, 'repeat-skill')
  const proposed = proposeSkillInstall(store, { path: source, root: repo, taskId: 'task-4' })
  applyCapabilityApprovalDecision(store, {
    proposalId: proposed.proposal.id,
    decision: 'approved',
    actor: 'owner',
    root: repo,
    policy,
  })
  const again = applyCapabilityApprovalDecision(store, {
    proposalId: proposed.proposal.id,
    decision: 'approved',
    actor: 'owner',
    root: repo,
    policy,
  })
  assert.equal(again.code, 'not-pending')
  const missing = applyCapabilityApprovalDecision(store, {
    proposalId: 'nope',
    decision: 'approved',
    actor: 'owner',
    root: repo,
    policy,
  })
  assert.equal(missing.code, 'not-found')
  return true
})

await check('host approvalEffect runs after a successful answer', () => {
  const approvalDb = join(base, 'approvals.sqlite')
  const approvals = createApprovalStore(approvalDb)
  const captured = []
  const ports = createHostPorts({
    tasks: { getTask: () => null },
    approvals,
    approvalEffect: (record, decision, actorId) => {
      captured.push({ id: record.id, decision, actorId })
    },
  })
  const ticket = approvals.create({
    correlationId: 'cap-effect',
    level: 'R2',
    summary: 'install skill effect-skill',
    impact: { proposalId: 'p-1' },
  })
  const answered = ports.approvalAnswer.answer({
    approvalId: ticket.id,
    decision: 'approved',
    actorId: 'owner',
    nonce: ticket.nonce,
  })
  approvals.close()
  assert.equal(answered.ok, true)
  assert.deepEqual(captured, [{ id: ticket.id, decision: 'approved', actorId: 'owner' }])
  return true
})

await check('a throwing approvalEffect does not fail the answer', () => {
  const approvalDb = join(base, 'approvals-throw.sqlite')
  const approvals = createApprovalStore(approvalDb)
  const ports = createHostPorts({
    tasks: { getTask: () => null },
    approvals,
    approvalEffect: () => {
      throw new Error('effect boom')
    },
  })
  const ticket = approvals.create({
    correlationId: 'cap-throw',
    level: 'R2',
    summary: 'install skill throw-skill',
  })
  const answered = ports.approvalAnswer.answer({
    approvalId: ticket.id,
    decision: 'rejected',
    actorId: 'owner',
    nonce: ticket.nonce,
  })
  approvals.close()
  assert.equal(answered.ok, true)
  assert.equal(answered.status, 'rejected')
  return true
})

await check('the R1 tool reads DSH_WFXM_TASK_ID', async () => {
  const registered = []
  registerCapabilityTools({
    tools: { register(tool) { registered.push(tool) } },
    logger: { info() {}, warn() {} },
  }, { store, root: repo })
  const tool = registered.find((item) => item.name === 'capability_propose_install')
  const source = join(base, 'source', 'env-skill')
  writeSkill(source, 'env-skill')
  process.env.DSH_WFXM_TASK_ID = 'task-env'
  let value
  try {
    value = await tool.execute({ type: 'skill', path: source }, {})
  } finally {
    delete process.env.DSH_WFXM_TASK_ID
  }
  return store.getCapabilityProposal(value.proposalId)?.taskId === 'task-env'
})

store.close()
rmSync(base, { recursive: true, force: true })

console.log(`\nverify-capability-approval: ${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
