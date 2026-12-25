#!/usr/bin/env node
/**
 * docs/25 I-1 / I-2 / I-3: capability inventory, tools and policy skeleton.
 *
 * Deterministic checks only (no dsh boot, no network):
 *  1. migration creates the two tables and bumps module ⑥ to v8;
 *  2. four types round-trip; same id updates in place;
 *  3. invalid manifests are rejected;
 *  4. type/status/query/limit filters;
 *  5. audit append + scoped read;
 *  6. discovery of skills / plugins / MCP from a temp tree;
 *  7. sync is idempotent and marks removed sources unavailable;
 *  8. policy defaults, overrides and invalid enums;
 *  9. all three tools register, read and render; risk is R0/R1.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CAPABILITY_TOOL_PORTS,
  CAPABILITY_TOOL_RISK,
  CapabilityError,
  createMemoryStore,
  discoverCapabilities,
  normalizeCapability,
  registerCapabilityTools,
  syncCapabilities,
} from '../lib/index.js'
import { loadPolicy } from '../../governance/lib/index.js'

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

const root = mkdtempSync(join(tmpdir(), 'dsh-wfxm-cap-'))
const dbPath = join(root, 'cap.sqlite')
const store = createMemoryStore(dbPath)

await check('migration creates capabilities + capability_audit and bumps memory to v10', () => {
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
  return names.includes('capabilities')
    && names.includes('capability_audit')
    && version === 10
})

const seed = [
  { type: 'tool', name: 'demo_tool', source: { kind: 'workspace', ref: 'plugins/demo' } },
  {
    type: 'skill',
    name: 'demo-skill',
    version: '1.0.0',
    scope: 'project',
    source: { kind: 'filesystem', ref: '.agents/skills/demo/SKILL.md', checksum: 'a'.repeat(64) },
  },
  { type: 'mcp', name: 'demo-mcp', source: { kind: 'filesystem', ref: 'config/mcp.json' } },
  {
    type: 'plugin',
    name: '@dsh-wfxm/demo',
    version: '0.1.0',
    source: { kind: 'workspace', ref: 'plugins/demo' },
  },
]

await check('four capability types round-trip and the same id updates in place', () => {
  for (const input of seed) {
    const result = store.upsertCapability(input)
    assert.equal(result.created, true, `${input.name} should be created`)
    assert.equal(result.record.id, `${input.type}:${input.name}`)
  }
  const counts = store.capabilityCounts()
  if (counts.tool !== 1 || counts.skill !== 1 || counts.mcp !== 1 || counts.plugin !== 1) return false
  const again = store.upsertCapability({ ...seed[0], status: 'disabled' })
  if (again.created !== false || again.changed !== true) return false
  const stable = store.upsertCapability({ ...seed[0], status: 'disabled' })
  return stable.changed === false && stable.record.status === 'disabled'
})

await check('invalid manifests are rejected with CapabilityError', () => {
  const bad = [
    { type: 'nope', name: 'x', source: { kind: 'workspace', ref: 'r' } },
    { type: 'tool', name: '', source: { kind: 'workspace', ref: 'r' } },
    { type: 'tool', name: 'bad name', source: { kind: 'workspace', ref: 'r' } },
    { type: 'tool', name: 'x', source: { kind: 'ftp', ref: 'r' } },
    { type: 'tool', name: 'x', source: { kind: 'workspace', ref: '' } },
    { type: 'tool', name: 'x', source: { kind: 'workspace', ref: 'r' }, status: 'weird' },
    { type: 'tool', name: 'x', source: { kind: 'workspace', ref: 'r' }, permissions: { runsCode: 'yes' } },
  ]
  for (const input of bad) {
    assert.throws(() => normalizeCapability(input), CapabilityError)
  }
  return true
})

await check('list filters by type, status, query and limit', () => {
  if (store.listCapabilities({ type: 'skill' }).length !== 1) return false
  if (store.listCapabilities({ status: 'disabled' }).length !== 1) return false
  if (store.listCapabilities({ query: 'demo' }).length !== 4) return false
  if (store.listCapabilities({ limit: 2 }).length !== 2) return false
  assert.throws(() => store.listCapabilities({ type: 'nope' }), CapabilityError)
  return true
})

await check('audit append and scoped read are ordered newest first', () => {
  store.appendCapabilityAudit({
    capabilityId: 'tool:demo_tool',
    action: 'inspect',
    actor: 'tester',
    detail: { why: 'first' },
  })
  store.appendCapabilityAudit({
    capabilityId: 'tool:demo_tool',
    action: 'enable',
    actor: 'tester',
    detail: { why: 'second' },
  })
  store.appendCapabilityAudit({ action: 'sync', actor: 'host' })
  const scoped = store.listCapabilityAudit('tool:demo_tool', 10)
  if (scoped.length !== 2) return false
  if (scoped[0].detail.why !== 'second' || scoped[0].action !== 'enable') return false
  return store.listCapabilityAudit(null, 10).length === 3
})

const tree = join(root, 'tree')
function write(path, content) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

write(
  join(tree, '.agents', 'skills', 'alpha', 'SKILL.md'),
  '---\nname: alpha-skill\nversion: 1.2.3\ndescription: 测试技能\n---\nbody\n',
)
write(
  join(tree, 'plugins', 'demo-plugin', 'package.json'),
  JSON.stringify({ name: '@demo/plugin', version: '0.1.0', description: 'demo plugin' }),
)
write(join(tree, 'plugins', 'demo-plugin', 'cordis.patch.yml'), '- insert: []\n')
write(join(tree, 'plugins', 'demo-plugin', 'lib', 'index.js'), '')
write(
  join(tree, 'plugins', 'pending-plugin', 'package.json'),
  JSON.stringify({ name: 'pending-plugin', version: '0.0.1', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
)
write(join(tree, 'plugins', 'helper', 'package.json'), JSON.stringify({ name: 'helper', version: '1.0.0' }))
write(
  join(tree, 'config', 'mcp.json'),
  JSON.stringify({ mcpServers: { fs: { command: 'mcp-fs', args: ['--root', '/tmp'] }, web: { url: 'https://example.com/mcp' } } }),
)

const tools = [{ name: 'demo_tool', plugin: 'demo-plugin', risk: 'R0' }]

await check('discovery reads skills, dsh bundles, MCP servers and the tool face', () => {
  const found = discoverCapabilities({
    root: tree,
    tools,
    mcpConfig: join(tree, 'config', 'mcp.json'),
  })
  const byId = new Map(found.map((item) => [`${item.type}:${item.name}`, item]))
  if (byId.size !== 6) return false
  const skill = byId.get('skill:alpha-skill')
  if (skill.version !== '1.2.3' || skill.detail.description !== '测试技能') return false
  if (!/^[0-9a-f]{64}$/.test(skill.source.checksum)) return false
  if (byId.get('plugin:@demo/plugin').status !== 'enabled') return false
  if (byId.get('plugin:pending-plugin').status !== 'pending') return false
  if (byId.has('plugin:helper')) return false
  if (byId.get('mcp:fs').detail.command !== 'mcp-fs') return false
  if (byId.get('mcp:web').detail.url !== 'https://example.com/mcp') return false
  return byId.get('tool:demo_tool').detail.risk === 'R0'
})

await check('a malformed MCP config becomes an error row instead of an empty inventory', () => {
  const mcpOnly = (config) => discoverCapabilities({ root: tree, tools: [], mcpConfig: config })
    .filter((item) => item.type === 'mcp')
  const brokenJson = join(tree, 'config', 'mcp-broken.json')
  write(brokenJson, '{"mcpServers": {"fs": ')
  const parseFail = mcpOnly(brokenJson)
  if (parseFail.length !== 1) return false
  const [row] = parseFail
  if (row.status !== 'error') return false
  if (typeof row.detail.error !== 'string' || row.detail.error === '') return false
  if (row.health.ok !== false || row.health.detail === null) return false
  // The row must still be a valid manifest, otherwise the sync would throw.
  const normalized = normalizeCapability(row)
  if (normalized.status !== 'error' || normalized.detail.error !== row.detail.error) return false

  const brokenShape = join(tree, 'config', 'mcp-shape.json')
  write(brokenShape, JSON.stringify({ mcpServers: [] }))
  const shapeFail = mcpOnly(brokenShape)
  // A missing config keeps meaning "no MCP servers configured".
  const absent = mcpOnly(join(tree, 'config', 'mcp-absent.json'))
  return shapeFail.length === 1
    && shapeFail[0].detail.error.includes('mcpServers')
    && absent.length === 0
})

await check('sync is idempotent and marks a removed source unavailable', () => {
  const syncDb = join(root, 'sync.sqlite')
  const syncStore = createMemoryStore(syncDb)
  const options = { root: tree, tools, mcpConfig: join(tree, 'config', 'mcp.json') }
  const first = syncCapabilities(syncStore, options)
  if (first.discovered !== 6 || first.added !== 6 || first.stale.length !== 0) return false
  const second = syncCapabilities(syncStore, options)
  if (second.added !== 0 || second.unchanged !== 6 || second.stale.length !== 0) return false
  rmSync(join(tree, '.agents', 'skills', 'alpha'), { recursive: true, force: true })
  const third = syncCapabilities(syncStore, options)
  const staleOk = third.stale.includes('skill:alpha-skill')
  const marked = syncStore.getCapability('skill:alpha-skill')
  const audit = syncStore.listCapabilityAudit(null, 10)
  syncStore.close()
  return staleOk && marked !== null && marked.status === 'unavailable' && audit.length === 3
})

await check('policy defaults, overrides and invalid enums', () => {
  const previous = process.env.DSH_WFXM_POLICY
  const dir = join(root, 'policy')
  const file = join(dir, 'policy.yaml')
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, 'version: 1\n')
  process.env.DSH_WFXM_POLICY = file
  try {
    const defaults = loadPolicy()
    if (defaults.capabilities.install !== 'deny') return false
    if (defaults.capabilities.sources.length !== 3) return false
    if (defaults.capabilities.autoEnable !== false || defaults.capabilities.skillTrust !== 'owner') return false

    writeFileSync(file, [
      'version: 1',
      'capabilities:',
      '  install: ask',
      '  sources: [workspace]',
      '  network: allowlist',
      "  allow: ['demo-*']",
      "  deny: ['bad']",
      '  skillTrust: signed',
      '  autoEnable: true',
      '',
    ].join('\n'))
    const custom = loadPolicy()
    if (custom.capabilities.install !== 'ask') return false
    if (custom.capabilities.sources.join(',') !== 'workspace') return false
    if (custom.capabilities.skillTrust !== 'signed' || custom.capabilities.autoEnable !== true) return false

    writeFileSync(file, 'version: 1\ncapabilities:\n  install: yes\n')
    assert.throws(() => loadPolicy())
  } finally {
    if (previous === undefined) delete process.env.DSH_WFXM_POLICY
    else process.env.DSH_WFXM_POLICY = previous
  }

  const repoPolicy = readFileSync(new URL('../../../config/policy.yaml', import.meta.url), 'utf8')
  const adminPatch = readFileSync(new URL('../../../config/capabilities-admin.patch.yml', import.meta.url), 'utf8')
  return repoPolicy.includes('capabilities:')
    && repoPolicy.includes('install: deny')
    && adminPatch.includes('tool-plugin-manager')
    && adminPatch.includes('disabled: false')
})

await check('all three tools register, read, render and keep their risk baseline', async () => {
  const registered = []
  registerCapabilityTools({
    tools: { register(tool) { registered.push(tool) } },
    logger: { info() {}, warn() {} },
  }, { store })
  if (registered.length !== 3) return false
  const list = registered.find((tool) => tool.name === 'capability_list')
  const inspect = registered.find((tool) => tool.name === 'capability_inspect')
  const propose = registered.find((tool) => tool.name === 'capability_propose_install')
  if (list === undefined || inspect === undefined || propose === undefined) return false
  if (CAPABILITY_TOOL_RISK.capability_list !== 'R0' || CAPABILITY_TOOL_RISK.capability_inspect !== 'R0') return false
  if (CAPABILITY_TOOL_RISK.capability_propose_install !== 'R1') return false

  const listed = await list.execute({}, {})
  if (listed.total !== 4 || listed.counts.skill !== 1) return false
  const listText = list.output.render({}, listed)[0].text
  if (!listText.includes('capabilities:') || !listText.includes('skill demo-skill')) return false

  const found = await inspect.execute({ id: 'tool:demo_tool' }, {})
  if (found.found !== true || found.audit.length !== 2) return false
  const inspectText = inspect.output.render({ id: 'tool:demo_tool' }, found)[0].text
  if (!inspectText.includes('permissions: runsCode=true')) return false

  const missing = await inspect.execute({ id: 'skill:nope' }, {})
  if (missing.found !== false) return false
  return inspect.output.render({ id: 'skill:nope' }, missing)[0].text.includes('capability not found')
})

await check('a missing store port refuses registration instead of failing at call time', () => {
  const partial = new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'listCapabilityAudit') return undefined
      return Reflect.get(target, property, receiver)
    },
  })
  assert.throws(
    () => registerCapabilityTools({ tools: { register() {} } }, { store: partial }),
    /capability_inspect is missing port\(s\): store\.listCapabilityAudit/,
  )
  // 端口声明必须覆盖每个工具：新增工具漏写声明会在注册期被拒（而不是靠人记）。
  for (const name of Object.keys(CAPABILITY_TOOL_RISK)) {
    assert.ok(
      Array.isArray(CAPABILITY_TOOL_PORTS[name]) && CAPABILITY_TOOL_PORTS[name].length > 0,
      `${name} has no port declaration`,
    )
  }
  return true
})

store.close()
rmSync(root, { recursive: true, force: true })

console.log(`\nverify-capabilities: ${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
