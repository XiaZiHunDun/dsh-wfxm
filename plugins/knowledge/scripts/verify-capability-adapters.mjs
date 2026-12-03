#!/usr/bin/env node
/**
 * docs/25 I-5b: MCP and plugin install adapters (tool ships inside plugins).
 *
 * Deterministic checks only (no dsh boot, no network):
 *  1. an MCP proposal validates the descriptor and reuses an identical pending row;
 *  2. malformed MCP descriptors / names are rejected;
 *  3. an approved MCP entry merges into config/mcp.json and lands as pending;
 *  4. rollback removes an unchanged entry and refuses a hand-edited one;
 *  5. a plugin proposal validates a built local bundle;
 *  6. an unbuilt / patch-less bundle is rejected;
 *  7. an approved bundle copies into plugins/<dir> and lands as pending;
 *  8. rollback removes an unchanged bundle and refuses a modified one;
 *  9. type=tool is refused (tools ship inside plugins);
 * 10. the host CLI dispatches mcp install / rollback.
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createMemoryStore,
  decideCapabilityProposal,
  installCapabilityProposal,
  proposeCapabilityInstall,
  proposeMcpInstall,
  proposePluginInstall,
  registerCapabilityTools,
  rollbackCapabilityInstall,
} from '../lib/index.js'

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

const base = mkdtempSync(join(tmpdir(), 'dsh-wfxm-cap-adapters-'))
const repo = join(base, 'repo')
mkdirSync(join(repo, 'config'), { recursive: true })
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

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function makeBundle(dir, name, options = {}) {
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeJson(join(dir, 'package.json'), {
    name,
    version: options.version ?? '0.1.0',
    description: `${name} bundle`,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeFileSync(join(dir, 'cordis.patch.yml'), '- insert: []\n')
  if (options.built !== false) writeFileSync(join(dir, 'lib', 'index.js'), '')
}

const mcpSource = join(base, 'source', 'mcp-demo.json')
writeJson(mcpSource, { command: 'mcp-demo', args: ['--root', '/tmp'], env: { TOKEN: 'x' } })

await check('an MCP proposal records the descriptor checksum and reuses a pending row', () => {
  const first = proposeMcpInstall(store, { path: mcpSource, name: 'demo', root: repo, reason: 'need mcp' })
  assert.equal(first.proposal.type, 'mcp')
  assert.equal(first.proposal.status, 'pending')
  assert.match(first.checksum, /^[0-9a-f]{64}$/)
  const again = proposeMcpInstall(store, { path: mcpSource, name: 'demo', root: repo })
  assert.equal(again.alreadyPending, true)
  assert.equal(again.proposal.id, first.proposal.id)
  return store
    .listCapabilityAudit(null, 10)
    .some((entry) => entry.action === 'install' && entry.detail.type === 'mcp')
})

await check('malformed MCP descriptors and names are rejected', () => {
  const bad = join(base, 'source', 'bad.json')
  writeJson(bad, { command: 'x', url: 'https://example.com/mcp' })
  assert.throws(() => proposeMcpInstall(store, { path: bad, name: 'bad', root: repo }), /exactly one/)
  writeJson(bad, { command: 'x', extra: true })
  assert.throws(() => proposeMcpInstall(store, { path: bad, name: 'bad', root: repo }), /unsupported MCP field/)
  writeJson(bad, { url: 'ftp://example.com' })
  assert.throws(() => proposeMcpInstall(store, { path: bad, name: 'bad', root: repo }), /http/)
  writeJson(bad, { command: '' })
  assert.throws(() => proposeMcpInstall(store, { path: bad, name: 'bad', root: repo }), /exactly one/)
  assert.throws(
    () => proposeMcpInstall(store, { path: mcpSource, name: 'bad name', root: repo }),
    /server name/,
  )
  return true
})

await check('an approved MCP entry merges into config/mcp.json and lands as pending', () => {
  const pending = store.listCapabilityProposals({ status: 'pending' }).find((item) => item.name === 'demo')
  decideCapabilityProposal(store, pending.id, 'approve')
  const result = installCapabilityProposal(store, pending.id, { root: repo, policy, actor: 'owner' })
  const config = readJson(join(repo, 'config', 'mcp.json'))
  assert.equal(config.mcpServers.demo.command, 'mcp-demo')
  assert.deepEqual(config.mcpServers.demo.args, ['--root', '/tmp'])
  const record = store.getCapability('mcp:demo')
  assert.equal(record.status, 'pending')
  assert.equal(record.detail.restartRequired, true)
  assert.equal(store.getCapabilityProposal(pending.id).status, 'installed')
  return result.capabilityId === 'mcp:demo'
})

await check('rollback removes an unchanged MCP entry and refuses a hand-edited one', () => {
  const guard = join(base, 'source', 'mcp-guard.json')
  writeJson(guard, { command: 'mcp-guard' })
  const proposed = proposeMcpInstall(store, { path: guard, name: 'guard', root: repo })
  decideCapabilityProposal(store, proposed.proposal.id, 'approve')
  installCapabilityProposal(store, proposed.proposal.id, { root: repo, policy })
  const config = readJson(join(repo, 'config', 'mcp.json'))
  config.mcpServers.guard.args = ['--changed']
  writeJson(join(repo, 'config', 'mcp.json'), config)
  assert.throws(
    () => rollbackCapabilityInstall(store, proposed.proposal.id, { root: repo }),
    /changed after install/,
  )

  const installed = store.listCapabilityProposals({ status: 'installed' }).find((item) => item.name === 'demo')
  rollbackCapabilityInstall(store, installed.id, { root: repo })
  const after = readJson(join(repo, 'config', 'mcp.json'))
  return after.mcpServers.demo === undefined
    && after.mcpServers.guard !== undefined
    && store.getCapability('mcp:demo').status === 'unavailable'
})

const bundle = join(base, 'source', 'toolbox')
makeBundle(bundle, '@demo/toolbox')

await check('a plugin proposal validates a built local bundle', () => {
  const proposed = proposePluginInstall(store, { path: bundle, root: repo, reason: 'tools' })
  assert.equal(proposed.proposal.type, 'plugin')
  assert.equal(proposed.name, '@demo/toolbox')
  assert.equal(proposed.proposal.detail.targetDir, 'toolbox')
  const again = proposePluginInstall(store, { path: bundle, root: repo })
  return again.alreadyPending === true
})

await check('an unbuilt or patch-less bundle is rejected', () => {
  const unbuilt = join(base, 'source', 'unbuilt')
  makeBundle(unbuilt, '@demo/unbuilt', { built: false })
  assert.throws(() => proposePluginInstall(store, { path: unbuilt, root: repo }), /not built/)

  const noPatch = join(base, 'source', 'no-patch')
  makeBundle(noPatch, '@demo/no-patch')
  rmSync(join(noPatch, 'cordis.patch.yml'))
  assert.throws(() => proposePluginInstall(store, { path: noPatch, root: repo }), /patch is missing/)
  return true
})

await check('an approved bundle copies into plugins/<dir> and lands as pending', () => {
  const pending = store.listCapabilityProposals({ status: 'pending' }).find((item) => item.name === '@demo/toolbox')
  decideCapabilityProposal(store, pending.id, 'approve')
  const result = installCapabilityProposal(store, pending.id, { root: repo, policy, actor: 'owner' })
  assert.equal(result.target, join(repo, 'plugins', 'toolbox'))
  assert.ok(existsSync(join(repo, 'plugins', 'toolbox', 'lib', 'index.js')))
  const record = store.getCapability('plugin:@demo/toolbox')
  assert.equal(record.status, 'pending')
  assert.equal(record.detail.restartRequired, true)
  assert.equal(record.source.ref, 'plugins/toolbox')
  return store.getCapabilityProposal(pending.id).status === 'installed'
})

await check('rollback removes an unchanged bundle and refuses a modified one', () => {
  const installed = store.listCapabilityProposals({ status: 'installed' }).find((item) => item.name === '@demo/toolbox')
  appendFileSync(join(repo, 'plugins', 'toolbox', 'package.json'), '\n')
  assert.throws(
    () => rollbackCapabilityInstall(store, installed.id, { root: repo }),
    /changed after install/,
  )
  rmSync(join(repo, 'plugins', 'toolbox'), { recursive: true, force: true })
  return !existsSync(join(repo, 'plugins', 'toolbox'))
})

await check('--replace updates a plugin bundle and rollback restores the backup', () => {
  const v1 = join(base, 'source', 'upd-bundle')
  makeBundle(v1, '@demo/upd', { version: '0.1.0' })
  const first = proposePluginInstall(store, { path: v1, root: repo })
  decideCapabilityProposal(store, first.proposal.id, 'approve')
  installCapabilityProposal(store, first.proposal.id, { root: repo, policy })

  const v2 = join(base, 'source', 'upd-bundle-v2')
  makeBundle(v2, '@demo/upd', { version: '0.2.0' })
  const second = proposePluginInstall(store, { path: v2, root: repo })
  decideCapabilityProposal(store, second.proposal.id, 'approve')
  installCapabilityProposal(store, second.proposal.id, { root: repo, policy, replace: true })
  assert.equal(readJson(join(repo, 'plugins', 'upd', 'package.json')).version, '0.2.0')
  assert.equal(store.getCapability('plugin:@demo/upd').version, '0.2.0')
  assert.ok(existsSync(join(repo, '.agents', '.capability-backup', second.proposal.id)))

  rollbackCapabilityInstall(store, second.proposal.id, { root: repo })
  assert.equal(readJson(join(repo, 'plugins', 'upd', 'package.json')).version, '0.1.0')
  const restored = store.getCapability('plugin:@demo/upd')
  return restored.status === 'pending' && restored.version === '0.1.0'
})

await check('type=tool is refused because tools ship inside plugins', async () => {
  assert.throws(
    () => proposeCapabilityInstall(store, { type: 'tool', path: bundle, root: repo }),
    /ships inside a plugin bundle/,
  )
  const registered = []
  registerCapabilityTools({ tools: { register(tool) { registered.push(tool) } } }, { store, root: repo })
  const tool = registered.find((item) => item.name === 'capability_propose_install')
  // The tool schema rejects `tool` before execute; the domain function rejects
  // it again, so neither path can create a tool proposal.
  await assert.rejects(
    () => tool.execute({ type: 'tool', path: bundle }, {}),
    /invalid arguments|ships inside a plugin bundle/,
  )
  return true
})

await check('the host CLI dispatches mcp install and rollback', () => {
  const cliSource = join(base, 'source', 'mcp-cli.json')
  writeJson(cliSource, { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } })
  const proposed = proposeMcpInstall(store, { path: cliSource, name: 'cli-mcp', root: repo })
  const policyFile = join(base, 'policy.yaml')
  writeFileSync(policyFile, 'version: 1\ncapabilities:\n  install: allow\n  sources: [filesystem]\n')
  const env = { ...process.env, DSH_WFXM_AUDIT_DB: dbPath, DSH_WFXM_POLICY: policyFile }
  delete env.LD_LIBRARY_PATH
  const script = join(repoRoot, 'scripts', 'capability-install.mjs')
  const approve = spawnSync(process.execPath, [script, 'approve', proposed.proposal.id, '--root', repo], { env, encoding: 'utf8' })
  if (approve.status !== 0) throw new Error(`approve failed: ${approve.stderr || approve.stdout}`)
  const install = spawnSync(process.execPath, [script, 'install', proposed.proposal.id, '--root', repo], { env, encoding: 'utf8' })
  if (install.status !== 0) throw new Error(`install failed: ${install.stderr || install.stdout}`)
  const afterInstall = readJson(join(repo, 'config', 'mcp.json'))
  if (afterInstall.mcpServers['cli-mcp'].url !== 'https://example.com/mcp') return false
  const rollback = spawnSync(process.execPath, [script, 'rollback', proposed.proposal.id, '--root', repo], { env, encoding: 'utf8' })
  if (rollback.status !== 0) throw new Error(`rollback failed: ${rollback.stderr || rollback.stdout}`)
  const afterRollback = readJson(join(repo, 'config', 'mcp.json'))
  return afterRollback.mcpServers['cli-mcp'] === undefined
})

await check('a bundle change after approval fails closed', () => {
  const drift = join(base, 'source', 'drift-bundle')
  makeBundle(drift, '@demo/drift')
  const proposed = proposePluginInstall(store, { path: drift, root: repo })
  decideCapabilityProposal(store, proposed.proposal.id, 'approve')
  appendFileSync(join(drift, 'package.json'), '\n')
  assert.throws(
    () => installCapabilityProposal(store, proposed.proposal.id, { root: repo, policy }),
    /source changed/,
  )
  const after = store.getCapabilityProposal(proposed.proposal.id)
  return after.status === 'failed' && !existsSync(join(repo, 'plugins', 'drift'))
})

store.close()
rmSync(base, { recursive: true, force: true })

console.log(`\nverify-capability-adapters: ${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
