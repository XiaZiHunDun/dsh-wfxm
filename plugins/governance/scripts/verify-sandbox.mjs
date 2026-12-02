/**
 * docs/25 G-2 / G-3：沙箱读边界与失败闭锁。
 *
 *   1. 读类工具（read / read_image / glob / grep）的绝对路径必须在 readRoots 内；
 *   2. 相对路径交给宿主沙箱，不被这里误判；
 *   3. `sandbox.required` 且宿主未确认沙箱可用时，write/edit/bash fail-closed；
 *   4. 沙箱可用时放行；`DSH_WFXM_SANDBOX_REQUIRED=0` 可关闭要求。
 *
 * 运行：node plugins/governance/scripts/verify-sandbox.mjs
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluate, loadPolicy } from '../lib/index.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-sandbox-'))
const policyRoot = join(root, 'policy')
const allowed = join(root, 'allowed')
const outside = join(root, 'outside')
mkdirSync(policyRoot, { recursive: true })
mkdirSync(allowed, { recursive: true })
mkdirSync(outside, { recursive: true })
writeFileSync(join(policyRoot, 'policy.yaml'), [
  'version: 1',
  'killSwitchFile: KILL',
  'projectToolsFile: project-tools.json',
  'writeRoots:',
  `  - ${allowed}`,
  'readRoots:',
  `  - ${allowed}`,
  'sandbox:',
  '  required: true',
  'network:',
  '  mode: off',
  '  allowlist: []',
].join('\n'))
writeFileSync(join(policyRoot, 'project-tools.json'), JSON.stringify({ default: ['*'], projects: {} }))

process.env.DSH_WFXM_POLICY = join(policyRoot, 'policy.yaml')
const policy = loadPolicy()
if (policy === null) throw new Error('policy did not load')

const inside = join(allowed, 'a.txt')
const outsideFile = join(outside, 'b.txt')

// ---- G-2 读边界 ----
for (const tool of ['read', 'read_image', 'glob', 'grep']) {
  check(`${tool}: absolute path outside readRoots is denied`, () =>
    evaluate(policy, tool, { path: outsideFile }).rule === 'read-root')
  check(`${tool}: absolute path inside readRoots is allowed`, () =>
    evaluate(policy, tool, { path: inside }).verdict === 'allow')
  check(`${tool}: relative path is left to the host sandbox`, () =>
    evaluate(policy, tool, { path: 'src/index.ts' }).verdict === 'allow')
}
check('read: file_path alias is also bounded', () =>
  evaluate(policy, 'read', { file_path: outsideFile }).rule === 'read-root')
// The path rule is checked with the sandbox available so it is not masked by G-3.
process.env.DSH_WFXM_SANDBOX_AVAILABLE = '1'
check('write: absolute path outside writeRoots is still denied', () =>
  evaluate(policy, 'write', { path: outsideFile }).rule === 'write-root')

// ---- G-3 fail-closed ----
delete process.env.DSH_WFXM_SANDBOX_AVAILABLE
check('write is denied when the sandbox is required but unavailable', () =>
  evaluate(policy, 'write', { path: inside }).rule === 'sandbox-unavailable')
check('edit is denied when the sandbox is required but unavailable', () =>
  evaluate(policy, 'edit', { path: inside }).rule === 'sandbox-unavailable')
check('bash is denied when the sandbox is required but unavailable', () =>
  evaluate(policy, 'bash', { command: 'ls' }).rule === 'sandbox-unavailable')
check('read is not sandbox-gated', () => evaluate(policy, 'read', { path: inside }).verdict === 'allow')

process.env.DSH_WFXM_SANDBOX_AVAILABLE = '1'
check('write is allowed once the host confirms the sandbox', () =>
  evaluate(policy, 'write', { path: inside }).verdict === 'allow')
check('bash is allowed once the host confirms the sandbox', () =>
  evaluate(policy, 'bash', { command: 'ls' }).verdict === 'allow')

delete process.env.DSH_WFXM_SANDBOX_AVAILABLE
process.env.DSH_WFXM_SANDBOX_REQUIRED = '0'
check('DSH_WFXM_SANDBOX_REQUIRED=0 disables the requirement', () => {
  const relaxed = loadPolicy()
  return relaxed?.sandbox.required === false
    && evaluate(relaxed, 'write', { path: inside }).verdict === 'allow'
})
delete process.env.DSH_WFXM_SANDBOX_REQUIRED

// ---- 接线：index.ts 的 tools/pre-execute 走同一 evaluate ----
process.env.DSH_WFXM_AUDIT_DB = join(root, 'ops.sqlite')
const listeners = new Map()
const ctx = {
  on(event, listener) {
    listeners.set(event, listener)
  },
  logger: { info() {}, warn() {}, error() {} },
}
const { apply } = await import('../lib/index.js')
apply(ctx)
const pre = listeners.get('tools/pre-execute')
if (!pre) throw new Error('tools/pre-execute listener not registered')
const decision = await pre(
  { callId: 'sandbox-call', name: 'write', arguments: { path: inside } },
  async () => ({ kind: 'allow' }),
)
check('pre-execute denies a write while the sandbox is unavailable', () =>
  decision?.kind === 'deny' && String(decision.reason).includes('沙箱不可用'))

delete process.env.DSH_WFXM_SANDBOX_AVAILABLE
delete process.env.DSH_WFXM_POLICY
delete process.env.DSH_WFXM_AUDIT_DB
rmSync(root, { recursive: true, force: true })
console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
