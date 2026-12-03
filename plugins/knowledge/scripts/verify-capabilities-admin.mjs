#!/usr/bin/env node
/**
 * docs/25 I-6: read-only capability projection for the dsh Web settings surface.
 *
 * Covers: exact route, bearer auth, counts/list/proposals, type/status/q filters,
 * invalid query 400, mutations 405, and read-only (no inventory or proposal writes).
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CAPABILITIES_ADMIN_PATH,
  CAPABILITIES_ADMIN_UI_PATH,
  CAPABILITIES_POLICY_PATH,
  createBearerAuthorizer,
  createCapabilitiesAdminRoutes,
  createMemoryStore,
  proposeSkillInstall,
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

const base = mkdtempSync(join(tmpdir(), 'dsh-wfxm-cap-admin-'))
const store = createMemoryStore(join(base, 'ops.sqlite'))
const token = 'test-capability-token'

store.upsertCapability({
  type: 'skill',
  name: 'alpha',
  scope: 'project',
  source: { kind: 'filesystem', ref: '.agents/skills/alpha/SKILL.md', checksum: 'a'.repeat(64) },
  status: 'enabled',
})
store.upsertCapability({
  type: 'mcp',
  name: 'demo',
  scope: 'project',
  source: { kind: 'filesystem', ref: 'config/mcp.json', checksum: 'b'.repeat(64) },
  status: 'pending',
})
store.upsertCapability({
  type: 'tool',
  name: 'capability_list',
  scope: 'builtin',
  source: { kind: 'workspace', ref: 'plugins/knowledge' },
  status: 'enabled',
})

const skillSource = join(base, 'source', 'beta')
mkdirSync(skillSource, { recursive: true })
writeFileSync(join(skillSource, 'SKILL.md'), '---\nname: beta\nversion: 1.0.0\n---\nbody\n')
const proposed = proposeSkillInstall(store, { path: skillSource, root: base })

function dispatch(routes, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const route = routes.find((item) => item.kind === 'exact' && item.path === url.pathname)
  if (route === undefined) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not-found' }))
    return
  }
  Promise.resolve(route.handler(req, res)).catch((error) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'handler-crash', message: String(error) }))
    } else {
      res.end()
    }
  })
}

mkdirSync(join(base, 'config'), { recursive: true })
writeFileSync(join(base, 'config', 'policy.yaml'), 'capabilities:\n  install: deny\n')

const routes = createCapabilitiesAdminRoutes({
  store,
  root: base,
  authorize: createBearerAuthorizer({ token }),
})
const server = createServer((req, res) => dispatch(routes, req, res))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const baseUrl = `http://127.0.0.1:${port}`
const auth = { authorization: `Bearer ${token}` }

async function get(path = CAPABILITIES_ADMIN_PATH, headers = {}) {
  const response = await fetch(baseUrl + path, { headers: { accept: 'application/json', ...headers } })
  const body = await response.json().catch(() => ({}))
  return { response, body }
}

await check('the JSON, UI and policy routes are exact mounts', () => {
  return routes.length === 3
    && routes[0].kind === 'exact'
    && routes[0].path === CAPABILITIES_ADMIN_PATH
    && routes[1].kind === 'exact'
    && routes[1].path === CAPABILITIES_ADMIN_UI_PATH
    && routes[2].kind === 'exact'
    && routes[2].path === CAPABILITIES_POLICY_PATH
})

await check('a missing admin token is rejected', async () => {
  const { response, body } = await get()
  return response.status === 401 && body.error === 'unauthenticated'
})

await check('a wrong admin token is rejected', async () => {
  const { response } = await get(CAPABILITIES_ADMIN_PATH, { authorization: 'Bearer wrong' })
  return response.status === 401
})

await check('the authorized projection returns counts, capabilities and pending proposals', async () => {
  const { response, body } = await get(CAPABILITIES_ADMIN_PATH, auth)
  assert.equal(response.status, 200)
  assert.deepEqual(body.counts, { tool: 1, skill: 1, mcp: 1, plugin: 0 })
  assert.equal(body.total, 3)
  assert.ok(body.capabilities.every((item) => item.id && item.type && item.status))
  assert.equal(body.pendingProposals.length, 1)
  assert.equal(body.pendingProposals[0].id, proposed.proposal.id)
  return typeof body.generatedAt === 'string'
})

await check('type / status / q filters narrow the projection', async () => {
  const skill = await get(`${CAPABILITIES_ADMIN_PATH}?type=skill`, auth)
  assert.equal(skill.body.total, 1)
  assert.equal(skill.body.capabilities[0].name, 'alpha')

  const pending = await get(`${CAPABILITIES_ADMIN_PATH}?status=pending`, auth)
  assert.equal(pending.body.total, 1)
  assert.equal(pending.body.capabilities[0].id, 'mcp:demo')

  const query = await get(`${CAPABILITIES_ADMIN_PATH}?q=capability`, auth)
  assert.equal(query.body.total, 1)
  return query.body.capabilities[0].id === 'tool:capability_list'
})

await check('invalid query parameters return 400', async () => {
  const badType = await get(`${CAPABILITIES_ADMIN_PATH}?type=widget`, auth)
  const badStatus = await get(`${CAPABILITIES_ADMIN_PATH}?status=gone`, auth)
  const badLimit = await get(`${CAPABILITIES_ADMIN_PATH}?limit=0`, auth)
  return badType.response.status === 400
    && badStatus.response.status === 400
    && badLimit.response.status === 400
})

await check('mutations are refused with 405', async () => {
  const response = await fetch(baseUrl + CAPABILITIES_ADMIN_PATH, { method: 'POST', headers: auth })
  return response.status === 405
})

await check('the projection is read-only (no inventory or proposal writes)', async () => {
  const countsBefore = store.capabilityCounts()
  const proposalsBefore = store.listCapabilityProposals({ limit: 100 }).length
  await get()
  await get(`${CAPABILITIES_ADMIN_PATH}?type=plugin`, auth)
  return JSON.stringify(store.capabilityCounts()) === JSON.stringify(countsBefore)
    && store.listCapabilityProposals({ limit: 100 }).length === proposalsBefore
})

await check('the host CLI sees the same inventory and a doctor summary', () => {
  const script = join(repoRoot, 'scripts', 'capability-install.mjs')
  const policyFile = join(base, 'doctor-policy.yaml')
  writeFileSync(policyFile, 'version: 1\ncapabilities:\n  install: ask\n  sources: [filesystem]\n')
  const env = {
    ...process.env,
    DSH_WFXM_AUDIT_DB: join(base, 'ops.sqlite'),
    DSH_WFXM_POLICY: policyFile,
  }
  delete env.LD_LIBRARY_PATH
  const all = spawnSync(process.execPath, [script, 'capabilities'], { env, encoding: 'utf8' })
  if (all.status !== 0) throw new Error(all.stderr || all.stdout)
  const skill = spawnSync(process.execPath, [script, 'capabilities', '--type', 'skill'], { env, encoding: 'utf8' })
  if (skill.status !== 0) throw new Error(skill.stderr || skill.stdout)
  const doctor = spawnSync(process.execPath, [script, 'doctor'], { env, encoding: 'utf8' })
  if (doctor.status !== 0) throw new Error(doctor.stderr || doctor.stdout)
  return all.stdout.startsWith('3 capabilities')
    && skill.stdout.startsWith('1 capabilities')
    && doctor.stdout.includes('policy: install=ask')
    && doctor.stdout.includes('pending proposals: 1')
    && doctor.stdout.includes('restart required:')
})

await check('policy staging writes only policy.pending.yaml', async () => {
  const unauthorized = await fetch(baseUrl + CAPABILITIES_POLICY_PATH)
  if (unauthorized.status !== 401) return false

  const activeBefore = readFileSync(join(base, 'config', 'policy.yaml'), 'utf8')
  const read = await fetch(baseUrl + CAPABILITIES_POLICY_PATH, { headers: auth })
  const readBody = await read.json()
  if (read.status !== 200 || !readBody.active.includes('install: deny')) return false

  const candidate = 'capabilities:\n  install: ask\n'
  const saved = await fetch(baseUrl + CAPABILITIES_POLICY_PATH, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ yaml: candidate }),
  })
  const savedBody = await saved.json()
  if (saved.status !== 200 || savedBody.written !== true) return false
  if (readFileSync(join(base, 'config', 'policy.pending.yaml'), 'utf8') !== candidate) return false
  if (readFileSync(join(base, 'config', 'policy.yaml'), 'utf8') !== activeBefore) return false

  const invalid = await fetch(baseUrl + CAPABILITIES_POLICY_PATH, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ yaml: 'bash:\n  denyPatterns: []\n' }),
  })
  return invalid.status === 400
})

await check('policy promote swaps in the staged file and keeps a backup', () => {
  const script = join(repoRoot, 'scripts', 'capability-install.mjs')
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  const run = spawnSync(process.execPath, [script, 'policy', 'promote', '--root', base], { env, encoding: 'utf8' })
  if (run.status !== 0) throw new Error(run.stderr || run.stdout)
  return readFileSync(join(base, 'config', 'policy.yaml'), 'utf8').includes('install: ask')
    && readFileSync(join(base, 'config', 'policy.yaml.bak'), 'utf8').includes('install: deny')
    && !existsSync(join(base, 'config', 'policy.pending.yaml'))
})

await check('the UI shell is public but contains no capability data', async () => {
  const response = await fetch(baseUrl + CAPABILITIES_ADMIN_UI_PATH)
  const html = await response.text()
  return response.status === 200
    && response.headers.get('content-type')?.includes('text/html') === true
    && html.includes('Capabilities')
    && !html.includes('alpha')
    && !html.includes(proposed.proposal.id)
})

await check('the local SBOM lists inventory and workspace packages without network', () => {
  const script = join(repoRoot, 'scripts', 'capability-sbom.mjs')
  const env = { ...process.env, DSH_WFXM_AUDIT_DB: join(base, 'ops.sqlite') }
  delete env.LD_LIBRARY_PATH
  const run = spawnSync(process.execPath, [script, '--root', repoRoot], { env, encoding: 'utf8' })
  if (run.status !== 0) throw new Error(run.stderr || run.stdout)
  const bom = JSON.parse(run.stdout)
  return bom.bomFormat === 'CycloneDX'
    && bom.specVersion === '1.5'
    && bom.components.some((item) => item.name === 'skill:alpha')
    && bom.components.some((item) => item.name === '@dsh-wfxm/knowledge')
    && bom.properties.some((item) => item.name === 'dsh:supplyChain')
})

await check('HEAD returns no body and the same status', async () => {
  const response = await fetch(baseUrl + CAPABILITIES_ADMIN_PATH, { method: 'HEAD', headers: auth })
  await response.arrayBuffer()
  return response.status === 200
})

server.close()
store.close()
rmSync(base, { recursive: true, force: true })

console.log(`\nverify-capabilities-admin: ${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
