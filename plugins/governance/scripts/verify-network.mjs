/**
 * docs/25 G-1：任务子进程工具出网档位（AR18）。
 *
 * 覆盖三层：
 *   1. 纯函数判定：off / allowlist / ask，白名单通配、私网拦截、无法解析目标；
 *   2. `tools/pre-execute` 接线：只有任务子进程（DSH_WFXM_TASK_ID）受档位约束；
 *   3. 审计：被拒/待确认的出网写 `audit_log`，审计失败即拒绝。
 *
 * 运行：node plugins/governance/scripts/verify-network.mjs
 */

import DatabaseConstructor from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeCommand, evaluateNetwork, loadPolicy } from '../lib/index.js'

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

const OFF = { mode: 'off', allowlist: [] }
const ALLOW = { mode: 'allowlist', allowlist: ['github.com', '*.githubusercontent.com', 'registry.npmjs.org'] }
const ASK = { mode: 'ask', allowlist: ['github.com'] }

// ---- 1. off：任何任务工具出网一律拒绝 ----
check('off denies web_fetch', () => {
  const verdict = evaluateNetwork(OFF, 'web_fetch', { url: 'https://example.com/a' })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-off'
})
check('off denies web_search', () => {
  const verdict = evaluateNetwork(OFF, 'web_search', { queries: ['x'] })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-off'
})
check('off denies curl', () => {
  const verdict = evaluateNetwork(OFF, 'bash', { command: 'curl https://example.com' })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-off'
})
check('a local command is not egress', () =>
  evaluateNetwork(OFF, 'bash', { command: 'ls -la && cat package.json' }) === null)

// ---- 2. allowlist：精确 + 通配，私网与未解析目标拒绝 ----
check('allowlist admits an exact host', () =>
  evaluateNetwork(ALLOW, 'web_fetch', { url: 'https://github.com/a/b' })?.verdict === 'allow')
check('allowlist admits a wildcard host', () =>
  evaluateNetwork(ALLOW, 'web_fetch', { url: 'https://raw.githubusercontent.com/a/b' })?.verdict === 'allow')
check('a wildcard does not match a lookalike suffix', () =>
  evaluateNetwork(ALLOW, 'web_fetch', { url: 'https://github.com.evil.example/a' })?.verdict === 'deny')
check('allowlist denies an unlisted host', () => {
  const verdict = evaluateNetwork(ALLOW, 'web_fetch', { url: 'https://evil.example/a' })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-allowlist'
})
check('private addresses are blocked (SSRF)', () => {
  const verdict = evaluateNetwork(ALLOW, 'web_fetch', { url: 'http://127.0.0.1:8080/x' })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-private'
})
check('a package install with no resolvable host fails closed', () => {
  const verdict = evaluateNetwork(ALLOW, 'bash', { command: 'pnpm install' })
  return verdict?.verdict === 'deny' && verdict.rule === 'network-unresolved'
})
check('allowlist admits a git clone to a listed remote', () =>
  evaluateNetwork(ALLOW, 'bash', { command: 'git clone https://github.com/a/b.git' })?.verdict === 'allow')
check('web_search runs outside off (provider is deployment config)', () =>
  evaluateNetwork(ALLOW, 'web_search', { queries: ['x'] })?.verdict === 'allow')

// ---- 3. ask：白名单放行，其它待确认 ----
check('ask admits an allowlisted host', () =>
  evaluateNetwork(ASK, 'web_fetch', { url: 'https://github.com/a' })?.verdict === 'allow')
check('ask escalates an unknown host', () => {
  const verdict = evaluateNetwork(ASK, 'web_fetch', { url: 'https://unknown.example/a' })
  return verdict?.verdict === 'ask' && verdict.rule === 'network-ask'
})
check('ask escalates an unresolved command', () =>
  evaluateNetwork(ASK, 'bash', { command: 'npm install' })?.verdict === 'ask')

// ---- 4. 命令解析：URL / ssh 目标 / 选项值不乱认 ----
check('analyzeCommand reads only the URL host, not an option value', () => {
  const analysis = analyzeCommand('curl -o out.html https://github.com/a')
  return analysis.network && analysis.hosts.length === 1 && analysis.hosts[0] === 'github.com'
})
check('analyzeCommand reads an scp-style target', () => {
  const analysis = analyzeCommand('git clone git@github.com:org/repo.git')
  return analysis.network && analysis.hosts.includes('github.com')
})
check('a segmented command with any egress counts', () => {
  const analysis = analyzeCommand('echo hi && wget https://example.com/f')
  return analysis.network && analysis.hosts.includes('example.com')
})
check('options before the git subcommand do not hide egress', () => {
  const analysis = analyzeCommand('git -C repo push origin main')
  return analysis.network && analysis.hosts.length === 0
})
check('an e-mail in an option value is not mistaken for a target', () => {
  const analysis = analyzeCommand('curl -d "contact user@example.com" https://github.com/a')
  return analysis.network && analysis.hosts.length === 1 && analysis.hosts[0] === 'github.com'
})

// ---- 5. 接线：只有任务子进程受档位约束 ----
const root = mkdtempSync(join(tmpdir(), 'dsh-network-'))
const policyRoot = join(root, 'policy')
mkdirSync(policyRoot, { recursive: true })
writeFileSync(join(policyRoot, 'policy.yaml'), [
  'version: 1',
  'killSwitchFile: KILL',
  'projectToolsFile: project-tools.json',
  'writeRoots: []',
  'readRoots: []',
  'network:',
  '  mode: off',
  '  allowlist: []',
].join('\n'))
writeFileSync(join(policyRoot, 'project-tools.json'), JSON.stringify({ default: ['*'], projects: {} }))
process.env.DSH_WFXM_POLICY = join(policyRoot, 'policy.yaml')
process.env.DSH_WFXM_AUDIT_DB = join(root, 'ops.sqlite')

const listeners = new Map()
const ctx = {
  on(event, listener) {
    listeners.set(event, listener)
  },
  logger: { info() {}, warn() {}, error() {} },
}
const { apply } = await import('../lib/index.js')

process.env.DSH_WFXM_TASK_ID = 'task-g1'
apply(ctx)
const pre = listeners.get('tools/pre-execute')
if (!pre) throw new Error('tools/pre-execute listener not registered')

async function call(name, args) {
  let nextCalled = false
  const decision = await pre(
    { callId: `call-${name}-${Math.random()}`, name, arguments: args },
    async () => {
      nextCalled = true
      return { kind: 'allow' }
    },
  )
  return { nextCalled, decision }
}

const deniedCall = await call('web_fetch', { url: 'https://example.com/a' })
check('pre-execute denies egress in a task child', () => !deniedCall.nextCalled && deniedCall.decision?.kind === 'deny')
check('denied egress is written to audit_log', () => {
  const db = new DatabaseConstructor(process.env.DSH_WFXM_AUDIT_DB, { readonly: true })
  const row = db
    .prepare("SELECT action, target, correlation_id FROM audit_log WHERE action = 'network/deny' ORDER BY seq DESC LIMIT 1")
    .get()
  db.close()
  return row !== undefined && row.target.includes('web_fetch') && row.target.includes('example.com')
})

const localCall = await call('bash', { command: 'ls -la' })
check('non-egress commands still pass', () => localCall.nextCalled)

delete process.env.DSH_WFXM_TASK_ID
const hostCall = await call('web_fetch', { url: 'https://example.com/a' })
check('without a task id the tier does not touch the host path', () => hostCall.nextCalled)

// ---- 6. env 覆盖与失配即拒绝 ----
process.env.DSH_WFXM_TASK_ID = 'task-g1'
process.env.DSH_WFXM_NETWORK_MODE = 'allowlist'
process.env.DSH_WFXM_NETWORK_ALLOWLIST = 'github.com, *.githubusercontent.com'
check('DSH_WFXM_NETWORK_MODE overrides the file', () => {
  const policy = loadPolicy()
  return policy?.network.mode === 'allowlist' && policy.network.allowlist.includes('github.com')
})
process.env.DSH_WFXM_NETWORK_MODE = 'everything'
check('an unknown tier aborts mounting (fail-closed)', () => {
  try {
    loadPolicy()
    return false
  } catch (error) {
    return error instanceof Error && error.message.includes('DSH_WFXM_NETWORK_MODE')
  }
})
delete process.env.DSH_WFXM_NETWORK_MODE
delete process.env.DSH_WFXM_NETWORK_ALLOWLIST
delete process.env.DSH_WFXM_TASK_ID
delete process.env.DSH_WFXM_POLICY
delete process.env.DSH_WFXM_AUDIT_DB

rmSync(root, { recursive: true, force: true })
console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
