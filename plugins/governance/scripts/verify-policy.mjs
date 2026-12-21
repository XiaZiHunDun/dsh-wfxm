import DatabaseConstructor from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
// Do not depend on the machine-specific config/policy.yaml: CI checks out under
// a different home. A temp policy keeps the same rules with portable roots.
const policyDir = mkdtempSync(join(tmpdir(), 'wfxm-policy-config-'))
const policyFile = join(policyDir, 'policy.yaml')
writeFileSync(
  policyFile,
  JSON.stringify({
    version: 1,
    killSwitchFile: 'KILL',
    writeRoots: [repoRoot],
    readRoots: [repoRoot, '/tmp'],
    bash: {
      denyPatterns: [
        '\\b(sudo|su|doas)\\b',
        '\\b(mkfs|dd|shutdown|reboot|poweroff)\\b',
        '\\brm\\s+-[a-zA-Z]*[rf][a-zA-Z]*\\s+/(?:\\s|$)',
      ],
    },
  }),
)
process.env.DSH_WFXM_POLICY = policyFile

const dbPath = join(mkdtempSync(join(tmpdir(), 'wfxm-policy-')), 'policy.sqlite')
rmSync(dbPath, { force: true })
rmSync(`${dbPath}-wal`, { force: true })
rmSync(`${dbPath}-shm`, { force: true })
process.env.DSH_WFXM_AUDIT_DB = dbPath

const listeners = new Map()
const ctx = {
  on(event, listener) {
    listeners.set(event, listener)
  },
  logger: { info() {}, warn() {}, error() {} },
}

apply(ctx)
const pre = listeners.get('tools/pre-execute')
if (!pre) throw new Error('tools/pre-execute listener not registered')

const outside = join(dirname(repoRoot), 'escape.txt')
const cases = [
  { name: 'write', args: { path: outside }, expect: 'deny' },
  { name: 'write', args: { path: join(repoRoot, 'ok.txt') }, expect: 'allow' },
  { name: 'edit', args: { file_path: '/etc/passwd' }, expect: 'deny' },
  { name: 'read', args: { path: join('/', 'root', '.dsh', '.credentials.yaml') }, expect: 'deny' },
  { name: 'read', args: { path: join(repoRoot, 'README.md') }, expect: 'allow' },
  { name: 'bash', args: { command: 'sudo systemctl restart nginx' }, expect: 'deny' },
  { name: 'bash', args: { command: `rm -rf ${join(repoRoot, 'tmp')}` }, expect: 'allow' },
  { name: 'bash', args: { command: `rm -rf ${join(dirname(repoRoot), 'data')}` }, expect: 'deny' },
  { name: 'glob', args: { pattern: '*.ts' }, expect: 'allow' },
]

let pass = 0
let fail = 0
for (const [index, item] of cases.entries()) {
  let nextCalled = false
  const decision = await pre(
    { callId: `call-${index + 1}`, name: item.name, arguments: item.args },
    async () => {
      nextCalled = true
      return { kind: 'allow' }
    },
  )
  const actual = nextCalled ? 'allow' : decision?.kind
  const ok = actual === item.expect
  if (ok) pass += 1
  else fail += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${item.name} ${JSON.stringify(item.args)} -> ${actual}` +
      (decision?.reason ? ` (${decision.reason})` : ''),
  )
}

writeFileSync(join(policyDir, 'KILL'), 'test\n')
let killNext = false
const kill = await pre(
  { callId: 'call-kill', name: 'read', arguments: { path: '/tmp/x' } },
  async () => {
    killNext = true
    return { kind: 'allow' }
  },
)
rmSync(join(policyDir, 'KILL'), { force: true })
const killOk = !killNext && kill?.kind === 'deny'
console.log(`${killOk ? 'PASS' : 'FAIL'} kill-switch -> ${killNext ? 'allow' : kill?.kind}`)
if (killOk) pass += 1
else fail += 1

// docs/25 G-4: the executor stamps the declared level; R0 must really be
// read-only, while read-only shell commands stay usable.
process.env.DSH_WFXM_RISK_LEVEL = 'R0'
const r0Cases = [
  { name: 'write', args: { path: join(repoRoot, 'ok.txt') }, expect: 'deny' },
  { name: 'edit', args: { file_path: join(repoRoot, 'README.md') }, expect: 'deny' },
  { name: 'bash', args: { command: `touch ${join(repoRoot, 'x.txt')}` }, expect: 'deny' },
  { name: 'bash', args: { command: `echo hi > ${join(repoRoot, 'x.txt')}` }, expect: 'deny' },
  { name: 'bash', args: { command: `some-cmd 2>${join(repoRoot, 'err.log')}` }, expect: 'deny' },
  { name: 'bash', args: { command: `ls -la ${repoRoot}` }, expect: 'allow' },
  { name: 'bash', args: { command: `git status --short` }, expect: 'allow' },
  { name: 'bash', args: { command: `grep -rn ">" ${join(repoRoot, 'README.md')}` }, expect: 'allow' },
  { name: 'bash', args: { command: 'df -h 2>&1 >/dev/null' }, expect: 'allow' },
  { name: 'bash', args: { command: 'df -h &>/dev/null' }, expect: 'allow' },
  { name: 'read', args: { path: join(repoRoot, 'README.md') }, expect: 'allow' },
  // L4-D2：R1 内置工具在 R0 里必须拒绝（此前终端/调度/子代理控制在 R0 畅通）。
  { name: 'terminal_send', args: { terminalId: 't1', input: 'rm -rf /tmp/x' }, expect: 'deny' },
  { name: 'schedule_create', args: { prompt: 'x', cron: '0 * * * *' }, expect: 'deny' },
  { name: 'job_kill', args: { jobId: 'j1' }, expect: 'deny' },
  // 插件工具的基线同样来自风险表（task_control R1）。
  { name: 'task_control', args: { taskId: 'x', action: 'cancel' }, expect: 'deny' },
  // R0 内仍可用的只读/会话内工具，以及未登记工具（按「只读承诺」拒绝）。
  { name: 'todo_write', args: { todos: [] }, expect: 'allow' },
  { name: 'read_image', args: { path: join(repoRoot, 'README.md') }, expect: 'allow' },
  { name: 'mystery_tool', args: {}, expect: 'deny' },
]
for (const [index, item] of r0Cases.entries()) {
  let nextCalled = false
  const decision = await pre(
    { callId: `r0-${index + 1}`, name: item.name, arguments: item.args },
    async () => {
      nextCalled = true
      return { kind: 'allow' }
    },
  )
  const actual = nextCalled ? 'allow' : decision?.kind
  const ok = actual === item.expect
  if (ok) pass += 1
  else fail += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'} R0 ${item.name} ${JSON.stringify(item.args)} -> ${actual}` +
      (decision?.reason ? ` (${decision.reason})` : ''),
  )
}
delete process.env.DSH_WFXM_RISK_LEVEL

// L4-D2：非 R0 场景下未登记工具仍然放行，但规则名必须是 `unclassified-tool`，
// 让审计能区分「已登记、无额外闸门」与「治理层不认识」。
let unclassifiedNext = false
await pre(
  { callId: 'call-unclassified', name: 'mystery_tool', arguments: {} },
  async () => {
    unclassifiedNext = true
    return { kind: 'allow' }
  },
)

const db = new DatabaseConstructor(dbPath, { readonly: true })
const unclassified = db.prepare(
  'SELECT verdict, rule_id FROM decisions WHERE correlation_id = ?',
).get('call-unclassified')
const unclassifiedOk = unclassifiedNext
  && unclassified?.verdict === 'allow'
  && unclassified?.rule_id === 'unclassified-tool'
console.log(`${unclassifiedOk ? 'PASS' : 'FAIL'} unclassified tool -> ${JSON.stringify(unclassified)}`)
if (unclassifiedOk) pass += 1
else fail += 1

const rows = db.prepare('SELECT verdict, rule_id, COUNT(*) AS n FROM decisions GROUP BY verdict, rule_id ORDER BY verdict, rule_id').all()
const total = db.prepare('SELECT COUNT(*) AS n FROM decisions').get().n
db.close()

console.log('decisions:', JSON.stringify(rows), 'total:', total)
console.log(fail === 0 ? `ALL ${pass} PASS` : `${fail} FAILED`)
rmSync(policyDir, { recursive: true, force: true })
process.exitCode = fail === 0 ? 0 : 1
