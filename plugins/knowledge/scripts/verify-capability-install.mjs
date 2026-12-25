#!/usr/bin/env node
/**
 * docs/25 I-5a: local skill install pipeline.
 *
 * Deterministic checks only (no dsh boot, no network):
 *  1. migration adds capability_proposals and bumps module ⑥ to v9;
 *  2. a proposal records the SKILL.md checksum and reuses an identical pending row;
 *  3. invalid sources / names / checksums are rejected;
 *  4. policy: deny default, ask/allow, deny list, sources, allow list, signed;
 *  5. install needs an approved proposal and a policy that is not deny;
 *  6. install copies atomically, upserts the inventory and audits every phase;
 *  7. an existing target is never overwritten and a proposal cannot be reused;
 *  8. a source change after approval fails closed;
 *  9. rollback removes an unmodified skill and refuses a modified one;
 * 10. pending proposals expire;
 * 11. the R1 tool only files a proposal (the skill directory is untouched);
 * 12. the host CLI approves and installs through the same store.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CAPABILITY_TOOL_RISK,
  createMemoryStore,
  decideCapabilityProposal,
  disableSkill,
  enableSkill,
  evaluateInstallPolicy,
  installSkillProposal,
  proposeSkillInstall,
  registerCapabilityTools,
  rollbackSkillInstall,
} from '../lib/index.js'

const require = createRequire(new URL('../package.json', import.meta.url))
const DatabaseConstructor = require('better-sqlite3')
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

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

const base = mkdtempSync(join(tmpdir(), 'dsh-wfxm-cap-install-'))
const repo = join(base, 'repo')
mkdirSync(join(repo, '.agents', 'skills'), { recursive: true })
const dbPath = join(base, 'cap.sqlite')
const store = createMemoryStore(dbPath)

function writeSkill(dir, name, version = '1.0.0') {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\nversion: ${version}\ndescription: ${name} test skill\n---\nbody\n`,
  )
  writeFileSync(join(dir, 'notes.txt'), `${name} notes\n`)
}

const policy = {
  install: 'allow',
  sources: ['filesystem'],
  network: 'off',
  allow: [],
  deny: [],
  skillTrust: 'owner',
  autoEnable: false,
}

await check('migration creates capability_proposals and bumps memory to v10', () => {
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name)
  const version = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'memory'")
    .get()
    .version
  db.close()
  return names.includes('capability_proposals') && version === 10
})

const source = join(base, 'source', 'demo-skill')
writeSkill(source, 'demo-skill')

await check('a proposal records the checksum and reuses an identical pending row', () => {
  const first = proposeSkillInstall(store, { path: source, root: repo, reason: 'need it' })
  assert.equal(first.proposal.status, 'pending')
  assert.equal(first.name, 'demo-skill')
  assert.match(first.checksum, /^[0-9a-f]{64}$/)
  assert.equal(first.files, 2)
  const second = proposeSkillInstall(store, { path: source, root: repo })
  assert.equal(second.alreadyPending, true)
  assert.equal(second.proposal.id, first.proposal.id)
  assert.equal(store.listCapabilityProposals({ status: 'pending' }).length, 1)
  return store
    .listCapabilityAudit(null, 10)
    .some((entry) => entry.action === 'install' && entry.detail.phase === 'proposed')
})

await check('invalid sources, checksums and names are rejected', () => {
  const empty = join(base, 'source', 'empty')
  mkdirSync(empty, { recursive: true })
  assert.throws(() => proposeSkillInstall(store, { path: empty, root: repo }), /SKILL\.md/)
  const file = join(base, 'source', 'file.txt')
  writeFileSync(file, 'x')
  assert.throws(() => proposeSkillInstall(store, { path: file, root: repo }), /not a directory/)
  assert.throws(
    () => proposeSkillInstall(store, { path: source, root: repo, expectedChecksum: '0'.repeat(64) }),
    /expectedChecksum/,
  )
  assert.throws(
    () => proposeSkillInstall(store, { path: source, root: repo, name: '../escape' }),
    /skill name/,
  )
  return true
})

await check('policy decides deny / ask / allow and rejects unsafe sources', () => {
  const request = { type: 'skill', name: 'demo-skill', sourceKind: 'filesystem' }
  assert.equal(evaluateInstallPolicy({ ...policy, install: 'deny' }, request).decision, 'deny')
  assert.equal(evaluateInstallPolicy({ ...policy, install: 'ask' }, request).decision, 'ask')
  assert.equal(evaluateInstallPolicy(policy, request).decision, 'allow')
  assert.equal(
    evaluateInstallPolicy({ ...policy, sources: ['workspace'] }, request).decision,
    'deny',
  )
  assert.equal(evaluateInstallPolicy({ ...policy, allow: ['other-*'] }, request).decision, 'deny')
  assert.equal(evaluateInstallPolicy({ ...policy, deny: ['demo-*'] }, request).decision, 'deny')
  assert.equal(
    evaluateInstallPolicy({ ...policy, skillTrust: 'signed' }, request).decision,
    'unsupported',
  )
  return true
})

await check('install requires an approved proposal and a policy that is not deny', () => {
  const pending = store.listCapabilityProposals({ status: 'pending' }).find((item) => item.name === 'demo-skill')
  assert.throws(
    () => installSkillProposal(store, pending.id, { root: repo, policy }),
    /owner must approve/,
  )
  decideCapabilityProposal(store, pending.id, 'approve', { actor: 'owner' })
  assert.throws(
    () => installSkillProposal(store, pending.id, { root: repo, policy: { ...policy, install: 'deny' } }),
    /installation is disabled/,
  )
  return store.getCapabilityProposal(pending.id).status === 'approved'
})

await check('install copies atomically, upserts the inventory and audits the phases', () => {
  const approved = store.listCapabilityProposals({ status: 'approved' }).find((item) => item.name === 'demo-skill')
  const result = installSkillProposal(store, approved.id, {
    root: repo,
    policy: { ...policy, install: 'ask' },
    actor: 'owner',
  })
  assert.equal(result.target, join(repo, '.agents', 'skills', 'demo-skill'))
  assert.ok(existsSync(join(result.target, 'SKILL.md')))
  assert.ok(existsSync(join(result.target, 'notes.txt')))
  assert.ok(!existsSync(join(repo, '.agents', '.capability-install', approved.id)))
  const record = store.getCapability('skill:demo-skill')
  assert.equal(record.status, 'enabled')
  assert.equal(record.source.checksum, approved.checksum)
  assert.equal(record.detail.proposalId, approved.id)
  const proposal = store.getCapabilityProposal(approved.id)
  assert.equal(proposal.status, 'installed')
  assert.ok(proposal.installedAt !== null)
  const phases = store.listCapabilityAudit('skill:demo-skill', 20).map((entry) => entry.detail.phase)
  return phases.includes('installed')
})

await check('an installed proposal cannot be reused and an existing target is not overwritten', () => {
  const installed = store.listCapabilityProposals({ status: 'installed' }).find((item) => item.name === 'demo-skill')
  assert.throws(
    () => installSkillProposal(store, installed.id, { root: repo, policy }),
    /owner must approve/,
  )
  const second = proposeSkillInstall(store, { path: source, root: repo })
  assert.equal(second.alreadyPending, false)
  decideCapabilityProposal(store, second.proposal.id, 'approve')
  assert.throws(
    () => installSkillProposal(store, second.proposal.id, { root: repo, policy }),
    /already exists/,
  )
  return store.getCapabilityProposal(second.proposal.id).status === 'approved'
})

await check('a source change after approval fails closed and marks the proposal failed', () => {
  const drift = join(base, 'source', 'drift-skill')
  writeSkill(drift, 'drift-skill')
  const proposed = proposeSkillInstall(store, { path: drift, root: repo })
  decideCapabilityProposal(store, proposed.proposal.id, 'approve')
  appendFileSync(join(drift, 'SKILL.md'), '\nchanged\n')
  assert.throws(
    () => installSkillProposal(store, proposed.proposal.id, { root: repo, policy }),
    /source changed/,
  )
  const after = store.getCapabilityProposal(proposed.proposal.id)
  return after.status === 'failed' && !existsSync(join(repo, '.agents', 'skills', 'drift-skill'))
})

await check('rollback removes an unmodified install and refuses a modified one', () => {
  const installed = store.listCapabilityProposals({ status: 'installed' }).find((item) => item.name === 'demo-skill')
  const rolled = rollbackSkillInstall(store, installed.id, { root: repo, actor: 'owner' })
  assert.equal(rolled.capabilityId, 'skill:demo-skill')
  assert.ok(!existsSync(join(repo, '.agents', 'skills', 'demo-skill')))
  assert.equal(store.getCapability('skill:demo-skill').status, 'unavailable')
  assert.equal(store.getCapabilityProposal(installed.id).status, 'rolled-back')

  const fresh = proposeSkillInstall(store, { path: source, root: repo })
  decideCapabilityProposal(store, fresh.proposal.id, 'approve')
  installSkillProposal(store, fresh.proposal.id, { root: repo, policy })
  appendFileSync(join(repo, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '\nlocal edit\n')
  assert.throws(
    () => rollbackSkillInstall(store, fresh.proposal.id, { root: repo }),
    /changed after install/,
  )
  return existsSync(join(repo, '.agents', 'skills', 'demo-skill', 'SKILL.md'))
})

await check('pending proposals expire and cannot be approved afterwards', () => {
  const expires = join(base, 'source', 'exp-skill')
  writeSkill(expires, 'exp-skill')
  const proposed = proposeSkillInstall(store, { path: expires, root: repo, now: new Date(0) })
  const expired = store.expireCapabilityProposals(new Date().toISOString())
  assert.ok(expired >= 1)
  assert.equal(store.getCapabilityProposal(proposed.proposal.id).status, 'expired')
  assert.throws(
    () => decideCapabilityProposal(store, proposed.proposal.id, 'approve'),
    /already expired/,
  )
  return true
})

await check('--replace updates a skill and rollback restores the backup', () => {
  const v1 = join(base, 'source', 'upd-skill')
  writeSkill(v1, 'upd-skill', '1.0.0')
  const first = proposeSkillInstall(store, { path: v1, root: repo })
  decideCapabilityProposal(store, first.proposal.id, 'approve')
  installSkillProposal(store, first.proposal.id, { root: repo, policy })

  const v2 = join(base, 'source', 'upd-skill-v2')
  writeSkill(v2, 'upd-skill', '2.0.0')
  const second = proposeSkillInstall(store, { path: v2, root: repo, name: 'upd-skill' })
  decideCapabilityProposal(store, second.proposal.id, 'approve')
  const updated = installSkillProposal(store, second.proposal.id, { root: repo, policy, replace: true })
  assert.match(readFileSync(join(updated.target, 'SKILL.md'), 'utf8'), /version: 2\.0\.0/)
  assert.equal(store.getCapability('skill:upd-skill').version, '2.0.0')
  assert.match(readFileSync(join(repo, '.agents', 'skills', 'upd-skill', 'SKILL.md'), 'utf8'), /2\.0\.0/)

  rollbackSkillInstall(store, second.proposal.id, { root: repo })
  assert.match(readFileSync(join(repo, '.agents', 'skills', 'upd-skill', 'SKILL.md'), 'utf8'), /version: 1\.0\.0/)
  const restored = store.getCapability('skill:upd-skill')
  return restored.status === 'enabled' && restored.version === '1.0.0'
})

await check('disable / enable moves the skill directory and mirrors the inventory', () => {
  const source = join(base, 'source', 'state-skill')
  writeSkill(source, 'state-skill')
  const proposed = proposeSkillInstall(store, { path: source, root: repo })
  decideCapabilityProposal(store, proposed.proposal.id, 'approve')
  installSkillProposal(store, proposed.proposal.id, { root: repo, policy })

  const disabled = disableSkill(store, 'state-skill', { root: repo })
  assert.equal(disabled.status, 'disabled')
  assert.ok(!existsSync(join(repo, '.agents', 'skills', 'state-skill')))
  assert.ok(existsSync(join(repo, '.agents', 'skills-disabled', 'state-skill')))
  assert.equal(store.getCapability('skill:state-skill').status, 'disabled')
  assert.equal(disableSkill(store, 'state-skill', { root: repo }).status, 'disabled')

  const enabled = enableSkill(store, 'state-skill', { root: repo })
  assert.equal(enabled.status, 'enabled')
  assert.ok(existsSync(join(repo, '.agents', 'skills', 'state-skill')))
  assert.ok(!existsSync(join(repo, '.agents', 'skills-disabled', 'state-skill')))
  return store.getCapability('skill:state-skill').status === 'enabled'
})

await check('the R1 tool only files a proposal and never writes the skill', async () => {
  const registered = []
  registerCapabilityTools({
    tools: { register(tool) { registered.push(tool) } },
    logger: { info() {}, warn() {} },
  }, { store, root: repo })
  if (registered.length !== 3) return false
  const tool = registered.find((item) => item.name === 'capability_propose_install')
  if (tool === undefined) return false
  if (CAPABILITY_TOOL_RISK.capability_propose_install !== 'R1') return false

  const toolSource = join(base, 'source', 'tool-skill')
  writeSkill(toolSource, 'tool-skill')
  const value = await tool.execute({ type: 'skill', path: toolSource, reason: 'via tool' }, {})
  if (value.status !== 'pending' || value.name !== 'tool-skill') return false
  if (existsSync(join(repo, '.agents', 'skills', 'tool-skill'))) return false
  const text = tool.output.render({}, value)[0].text
  return text.includes(value.proposalId) && text.includes('Nothing is installed')
})

await check('the host CLI approves and installs a proposal', () => {
  const cliSource = join(base, 'source', 'cli-skill')
  writeSkill(cliSource, 'cli-skill')
  const proposed = proposeSkillInstall(store, { path: cliSource, root: repo })
  const policyFile = join(base, 'policy.yaml')
  writeFileSync(
    policyFile,
    'version: 1\ncapabilities:\n  install: allow\n  sources: [filesystem]\n',
  )
  const env = { ...process.env, DSH_WFXM_AUDIT_DB: dbPath, DSH_WFXM_POLICY: policyFile }
  delete env.LD_LIBRARY_PATH
  const script = join(repoRoot, 'scripts', 'capability-install.mjs')
  const approve = spawnSync(process.execPath, [script, 'approve', proposed.proposal.id, '--root', repo], {
    env,
    encoding: 'utf8',
  })
  if (approve.status !== 0) throw new Error(`approve failed: ${approve.stderr || approve.stdout}`)
  const install = spawnSync(process.execPath, [script, 'install', proposed.proposal.id, '--root', repo], {
    env,
    encoding: 'utf8',
  })
  if (install.status !== 0) throw new Error(`install failed: ${install.stderr || install.stdout}`)
  return existsSync(join(repo, '.agents', 'skills', 'cli-skill', 'SKILL.md'))
    && store.getCapabilityProposal(proposed.proposal.id).status === 'installed'
})

store.close()
rmSync(base, { recursive: true, force: true })

console.log(`\nverify-capability-install: ${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
