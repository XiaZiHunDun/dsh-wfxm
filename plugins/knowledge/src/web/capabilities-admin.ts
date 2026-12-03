/**
 * docs/25 I-6: read-only capability projection for the dsh Web settings surface.
 *
 * This is **data only** — no HTML and no mutations. The dsh Plugins / MCP
 * settings page (or a thin admin page) can fetch one JSON document; install and
 * rollback stay on the host CLI (`scripts/capability-install.mjs`).
 *
 * Auth is a bearer token (`DSH_WFXM_ADMIN_TOKEN`), matching the governance admin
 * routes. Missing token means fail-closed, never "open".
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  CAPABILITY_STATUSES,
  CAPABILITY_TYPES,
  type CapabilityRecord,
  type CapabilityStatus,
  type CapabilityType,
} from '../capabilities.js'
import type { MemoryStore } from '../store.js'

export const CAPABILITIES_ADMIN_PATH = '/admin/capabilities'
export const CAPABILITIES_ADMIN_UI_PATH = '/admin/capabilities/ui'
export const CAPABILITIES_POLICY_PATH = '/admin/capabilities/policy'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500
const MAX_PENDING = 20

export type AdminAuthResult =
  | { ok: true; actorId: string }
  | { ok: false; status?: 401 | 403; reason?: string }

export type AdminAuthorizer = (req: IncomingMessage) => AdminAuthResult

export interface AdminRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface CapabilitiesAdminDeps {
  store: MemoryStore
  authorize: AdminAuthorizer
  /** Repository root; policy staging writes `<root>/config/policy.pending.yaml`. */
  root?: string
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Same contract as governance: no token ⇒ 401, wrong token ⇒ 401. */
export function createBearerAuthorizer(options: {
  token?: string | null
  actorId?: string
}): AdminAuthorizer {
  const expected = options.token ?? null
  const actorId = options.actorId ?? 'web-admin'
  return (req) => {
    if (expected === null || expected.length === 0) {
      return { ok: false, status: 401, reason: 'admin token is not configured on the server' }
    }
    const header = req.headers.authorization
    const provided = typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice('Bearer '.length)
      : ''
    if (!constantTimeEqual(provided, expected)) {
      return { ok: false, status: 401, reason: 'invalid admin token' }
    }
    return { ok: true, actorId }
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function error(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: code, message })
}

function view(record: CapabilityRecord) {
  return {
    id: record.id,
    type: record.type,
    name: record.name,
    version: record.version,
    scope: record.scope,
    status: record.status,
    sourceKind: record.source.kind,
    sourceRef: record.source.ref,
    checksum: record.source.checksum,
    permissions: record.permissions,
    health: record.health,
    detail: record.detail,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
  }
}

function pickType(value: string | null): CapabilityType | undefined {
  if (value === null || value === '') return undefined
  if (!(CAPABILITY_TYPES as readonly string[]).includes(value)) {
    throw new Error(`type must be one of ${CAPABILITY_TYPES.join(' / ')}`)
  }
  return value as CapabilityType
}

function pickStatus(value: string | null): CapabilityStatus | undefined {
  if (value === null || value === '') return undefined
  if (!(CAPABILITY_STATUSES as readonly string[]).includes(value)) {
    throw new Error(`status must be one of ${CAPABILITY_STATUSES.join(' / ')}`)
  }
  return value as CapabilityStatus
}

function pickLimit(value: string | null): number {
  if (value === null || value === '') return DEFAULT_LIMIT
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new Error(`limit must be an integer in 1..${MAX_LIMIT}`)
  }
  return parsed
}

/**
 * Self-contained page: the shell has no data, the token is typed once and kept
 * in sessionStorage, and every row is built with textContent (no innerHTML).
 */
const UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Capabilities</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#0f1115;color:#e6e8eb}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid #262a31}
h1{font-size:18px;margin:0}h2{font-size:15px;margin:20px 0 8px}
main{padding:16px 20px;max-width:1100px}
input,button{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #3a3f47;background:#171a20;color:inherit}
button{cursor:pointer}button:hover{background:#222731}
#status{min-height:20px;color:#c9a227}#counts{display:flex;gap:18px;margin:12px 0}
.count{padding:8px 14px;border:1px solid #262a31;border-radius:8px;background:#15181d}
.count b{display:block;font-size:20px}
table{width:100%;border-collapse:collapse;background:#15181d;border:1px solid #262a31}
th,td{text-align:left;padding:7px 9px;border-bottom:1px solid #22262d;font-size:13px;vertical-align:top}
th{color:#9aa4b2;font-weight:600}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#a8b3c2}
#pending li{margin:4px 0}
</style>
</head>
<body>
<header><h1>Capabilities</h1><div><input id="token" type="password" placeholder="DSH_WFXM_ADMIN_TOKEN"><button id="load">加载</button></div></header>
<main>
<p id="status"></p>
<div id="counts"></div>
<table><thead><tr><th>ID</th><th>状态</th><th>范围</th><th>来源</th><th>校验和</th></tr></thead><tbody id="rows"></tbody></table>
<h2>Pending proposals</h2>
<ul id="pending"></ul>
<h2>Policy (staging)</h2>
<pre id="policy-active" class="policy"></pre>
<textarea id="policy-yaml" rows="10" spellcheck="false" placeholder="capabilities:\n  install: ask"></textarea>
<div><button id="save-policy">保存到 policy.pending.yaml</button> <span id="policy-status"></span></div>
</main>
<script>
const tokenInput=document.getElementById('token')
const statusEl=document.getElementById('status')
const countsEl=document.getElementById('counts')
const rowsEl=document.getElementById('rows')
const pendingEl=document.getElementById('pending')
const policyActive=document.getElementById('policy-active')
const policyYaml=document.getElementById('policy-yaml')
const policyStatus=document.getElementById('policy-status')
tokenInput.value=sessionStorage.getItem('dsh-admin-token')||''
function cell(text){const td=document.createElement('td');td.textContent=text==null?'':String(text);return td}
function addRow(item){const tr=document.createElement('tr');tr.appendChild(cell(item.id));tr.appendChild(cell(item.status));tr.appendChild(cell(item.scope));tr.appendChild(cell(item.sourceRef));tr.appendChild(cell(item.checksum?item.checksum.slice(0,12):''));rowsEl.appendChild(tr)}
function render(body){
  countsEl.replaceChildren()
  for(const [key,value] of Object.entries(body.counts||{})){const box=document.createElement('div');box.className='count';const b=document.createElement('b');b.textContent=String(value);box.appendChild(b);box.appendChild(document.createTextNode(key));countsEl.appendChild(box)}
  rowsEl.replaceChildren()
  for(const item of body.capabilities||[])addRow(item)
  pendingEl.replaceChildren()
  for(const item of body.pendingProposals||[]){const li=document.createElement('li');li.appendChild(document.createTextNode(item.id+'  '+item.type+' '+item.name+'  '));const code=document.createElement('code');code.textContent=item.sourceRef;li.appendChild(code);pendingEl.appendChild(li)}
}
async function load(){
  const token=tokenInput.value.trim()
  if(!token){statusEl.textContent='请输入 DSH_WFXM_ADMIN_TOKEN';return}
  sessionStorage.setItem('dsh-admin-token',token)
  statusEl.textContent='加载中…'
  try{
    const response=await fetch('${CAPABILITIES_ADMIN_PATH}',{headers:{authorization:'Bearer '+token,accept:'application/json'}})
    const body=await response.json().catch(()=>({}))
    if(!response.ok){statusEl.textContent='失败：'+(body.message||response.status);return}
    statusEl.textContent=''
    render(body)
    await loadPolicy()
  }catch(error){statusEl.textContent='失败：'+String(error)}
}
async function loadPolicy(){
  const token=tokenInput.value.trim()
  if(!token)return
  try{
    const response=await fetch('${CAPABILITIES_POLICY_PATH}',{headers:{authorization:'Bearer '+token,accept:'application/json'}})
    const body=await response.json().catch(()=>({}))
    if(!response.ok){policyStatus.textContent='读取失败：'+(body.message||response.status);return}
    policyActive.textContent=body.active||'(empty)'
    policyYaml.value=body.pending||body.active||''
    policyStatus.textContent=''
  }catch(error){policyStatus.textContent='读取失败：'+String(error)}
}
async function savePolicy(){
  const token=tokenInput.value.trim()
  if(!token){policyStatus.textContent='请先填写 token';return}
  policyStatus.textContent='保存中…'
  try{
    const response=await fetch('${CAPABILITIES_POLICY_PATH}',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({yaml:policyYaml.value})})
    const body=await response.json().catch(()=>({}))
    policyStatus.textContent=response.ok?'已写入 config/policy.pending.yaml（未生效）':'失败：'+(body.message||response.status)
  }catch(error){policyStatus.textContent='失败：'+String(error)}
}
document.getElementById('load').addEventListener('click',load)
document.getElementById('save-policy').addEventListener('click',savePolicy)
if(tokenInput.value)load()
</script>
</body>
</html>`

function createUiRoute(): AdminRoute {
  return {
    kind: 'exact',
    path: CAPABILITIES_ADMIN_UI_PATH,
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        error(res, 405, 'method-not-allowed', 'the capabilities page is read-only')
        return
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      })
      res.end(req.method === 'HEAD' ? undefined : UI_HTML)
    },
  }
}

const MAX_POLICY_BYTES = 64 * 1024

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_POLICY_BYTES) {
        reject(new Error(`body is larger than ${MAX_POLICY_BYTES} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Policy editing is **staged**: a valid submission is written to
 * `config/policy.pending.yaml`, never to the live `config/policy.yaml`. The
 * owner still has to review and replace the active file.
 */
function createPolicyRoute(deps: CapabilitiesAdminDeps): AdminRoute {
  const root = resolve(deps.root ?? process.cwd())
  const activePath = join(root, 'config', 'policy.yaml')
  const pendingPath = join(root, 'config', 'policy.pending.yaml')
  return {
    kind: 'exact',
    path: CAPABILITIES_POLICY_PATH,
    async handler(req, res) {
      const auth = deps.authorize(req)
      if (!auth.ok) {
        error(res, auth.status ?? 401, auth.status === 403 ? 'forbidden' : 'unauthenticated', auth.reason ?? 'admin session required')
        return
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        sendJson(res, 200, {
          active: existsSync(activePath) ? readFileSync(activePath, 'utf8') : '',
          pending: existsSync(pendingPath) ? readFileSync(pendingPath, 'utf8') : null,
          pendingPath: 'config/policy.pending.yaml',
        })
        return
      }
      if (req.method !== 'POST') {
        error(res, 405, 'method-not-allowed', 'policy staging accepts GET or POST')
        return
      }
      let body: string
      try {
        body = await readBody(req)
      } catch (problem) {
        error(res, 413, 'payload-too-large', problem instanceof Error ? problem.message : String(problem))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        error(res, 400, 'invalid-json', 'body must be JSON: {"yaml":"..."}')
        return
      }
      const yaml = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).yaml
        : undefined
      if (typeof yaml !== 'string' || yaml.trim() === '') {
        error(res, 400, 'invalid-policy', 'yaml must be a non-empty string')
        return
      }
      if (!/^capabilities:/m.test(yaml) || !/^\s+install:/m.test(yaml)) {
        error(res, 400, 'invalid-policy', 'yaml must contain capabilities.install')
        return
      }
      mkdirSync(dirname(pendingPath), { recursive: true })
      const tmp = `${pendingPath}.tmp-${process.pid}`
      writeFileSync(tmp, yaml)
      renameSync(tmp, pendingPath)
      sendJson(res, 200, {
        written: true,
        path: 'config/policy.pending.yaml',
        bytes: Buffer.byteLength(yaml),
      })
    },
  }
}

/** Read-only inventory + policy staging; the dsh settings page consumes this. */
export function createCapabilitiesAdminRoutes(deps: CapabilitiesAdminDeps): AdminRoute[] {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      error(res, 405, 'method-not-allowed', 'capabilities are read-only; use the host CLI to install')
      return
    }
    const auth = deps.authorize(req)
    if (!auth.ok) {
      error(
        res,
        auth.status ?? 401,
        auth.status === 403 ? 'forbidden' : 'unauthenticated',
        auth.reason ?? 'admin session required',
      )
      return
    }
    const url = new URL(req.url ?? CAPABILITIES_ADMIN_PATH, 'http://localhost')
    let type: CapabilityType | undefined
    let status: CapabilityStatus | undefined
    let limit: number
    try {
      type = pickType(url.searchParams.get('type'))
      status = pickStatus(url.searchParams.get('status'))
      limit = pickLimit(url.searchParams.get('limit'))
    } catch (problem) {
      error(res, 400, 'invalid-query', problem instanceof Error ? problem.message : String(problem))
      return
    }
    const query = url.searchParams.get('q')?.trim()
    const capabilities = deps.store
      .listCapabilities({
        ...type === undefined ? {} : { type },
        ...status === undefined ? {} : { status },
        ...query === undefined || query === '' ? {} : { query },
        limit,
      })
      .map(view)
    const pending = deps.store
      .listCapabilityProposals({ status: 'pending', limit: MAX_PENDING })
      .map((proposal) => ({
        id: proposal.id,
        type: proposal.type,
        name: proposal.name,
        status: proposal.status,
        sourceKind: proposal.sourceKind,
        sourceRef: proposal.sourceRef,
        checksum: proposal.checksum,
        reason: proposal.reason,
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
      }))
    sendJson(res, 200, {
      generatedAt: new Date().toISOString(),
      counts: deps.store.capabilityCounts(),
      total: capabilities.length,
      capabilities,
      pendingProposals: pending,
    })
  }
  return [
    { kind: 'exact', path: CAPABILITIES_ADMIN_PATH, handler },
    createUiRoute(),
    createPolicyRoute(deps),
  ]
}
