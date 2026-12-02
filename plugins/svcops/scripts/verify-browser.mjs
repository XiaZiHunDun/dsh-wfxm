/**
 * docs/25 F-1/F-2：浏览器执行器 + profile 持久化/单任务锁。
 *
 * 用真实 Chromium（本机 Playwright 缓存或 PATH）跑一次真实页面操作：
 *   navigate → snapshot → fill → click → snapshot → screenshot
 * 再验证登录态（localStorage）跨会话保留、同 profile 并发被拒、崩溃残留锁可回收、
 * 站点白名单拒绝，以及工具注册与 browser_act 的审批前置。
 *
 * 运行：node plugins/svcops/scripts/verify-browser.mjs
 */

import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  browserLockPath,
  createBrowserService,
  findChromium,
  registerBrowserTools,
} from '../lib/index.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    const ok = await fn()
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

const executable = findChromium()
if (executable === null) {
  console.error('browser: 找不到 Chromium（DSH_WFXM_BROWSER_EXECUTABLE / ~/.cache/ms-playwright / PATH）')
  process.exit(1)
}

const root = mkdtempSync(join(tmpdir(), 'dsh-browser-'))
const dataDir = join(root, 'data')

const PAGE = `<!doctype html><html><head><title>Browser OK</title></head><body>
  <h1>Browser OK</h1>
  <input id="q" />
  <button id="go" onclick="document.getElementById('out').textContent = document.getElementById('q').value">Go</button>
  <div id="out"></div>
</body></html>`

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(req.url === '/submitted' ? '<h1>Submitted</h1>' : PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const origin = `http://127.0.0.1:${port}`

const service = createBrowserService({
  dataDir,
  executable,
  headless: true,
  allowlist: ['127.0.0.1'],
  launchTimeoutMs: 20_000,
  actionTimeoutMs: 20_000,
})

try {
  // ---- F-1: real navigation, fill, click, snapshot, screenshot ----
  const first = await service.open({ taskId: 'task-a', profile: 'persist' })
  const loaded = await first.navigate(`${origin}/`)
  await check('navigate returns the real page text', () => loaded.title === 'Browser OK' && loaded.text.includes('Browser OK'))

  const empty = await first.snapshot({ selector: '#out' })
  await check('snapshot reads one selector', () => empty.text === '')

  await first.act({ action: 'fill', selector: '#q', value: 'hello browser' })
  const clicked = await first.act({ action: 'click', selector: '#go' })
  const out = await first.snapshot({ selector: '#out' })
  await check('fill + click change the page', () => clicked.ok && out.text === 'hello browser')

  const shot = await first.snapshot({ screenshot: true })
  await check('screenshot is written as PNG', () => {
    if (shot.screenshotPath === null || !existsSync(shot.screenshotPath)) return false
    const signature = readFileSync(shot.screenshotPath).subarray(0, 8).toString('hex')
    return signature === '89504e470d0a1a0a'
  })

  const capped = await first.snapshot({ maxChars: 200 })
  await check('F3: snapshot body is capped by maxChars (context stays bounded)', () => capped.text.length <= 200)
  await check('F3: screenshot is saved under browser-artifacts, not inlined', () =>
    shot.screenshotPath !== null && shot.screenshotPath.includes('browser-artifacts'))

  // ---- F-2: login state survives a close/reopen on the same profile ----
  await first.evaluate("localStorage.setItem('dsh-persist', 'kept')")
  await first.close()
  await check('clean close removes the profile lock', () => !existsSync(browserLockPath(dataDir, 'persist')))

  const reopened = await service.open({ taskId: 'task-a', profile: 'persist' })
  await reopened.navigate(`${origin}/`)
  const kept = await reopened.evaluate("localStorage.getItem('dsh-persist')")
  await check('profile keeps localStorage across sessions', () => kept === 'kept')

  // ---- F-2: one task owns a profile at a time ----
  let busy = null
  try {
    await service.open({ taskId: 'task-b', profile: 'persist' })
  } catch (error) {
    busy = error
  }
  await check('a second task is rejected while the profile is in use', () => busy?.code === 'profile-busy')
  await check('the active task is re-entrant', async () =>
    (await service.open({ taskId: 'task-a', profile: 'persist' })) === reopened)

  await reopened.close()
  const next = await service.open({ taskId: 'task-b', profile: 'persist' })
  await next.close()
  await check('the lock is released for the next task', () => !existsSync(browserLockPath(dataDir, 'persist')))

  // ---- F-2: a crashed task's lock is reclaimed ----
  const staleDir = join(dataDir, 'browser-profiles', 'stale')
  mkdirSync(staleDir, { recursive: true })
  writeFileSync(join(staleDir, '.lock'), `${JSON.stringify({ taskId: 'ghost', pid: 999999, acquiredAt: '' })}\n`)
  const reclaimed = await service.open({ taskId: 'task-c', profile: 'stale' })
  await check('a stale lock from a dead pid is reclaimed', () => service.active('stale')?.taskId === 'task-c')
  await reclaimed.close()

  // ---- allowlist: an empty list denies every network navigation ----
  const closed = createBrowserService({ dataDir, executable, headless: true, allowlist: [] })
  const denied = await closed.open({ taskId: 'task-d', profile: 'deny' })
  let deniedError = null
  try {
    await denied.navigate(`${origin}/`)
  } catch (error) {
    deniedError = error
  }
  await check('an empty site allowlist blocks navigation', () => deniedError?.code === 'not-allowed')
  await denied.close()

  // ---- tools: registration + approval is mandatory for browser_act ----
  const registered = []
  const toolCtx = {
    tools: { register: (tool) => registered.push(tool) },
    get: () => undefined,
    logger: { info() {}, warn() {} },
  }
  registerBrowserTools(toolCtx, { service, taskId: 'task-tool' })
  await check('three browser tools are registered', () =>
    registered.map((tool) => tool.name).sort().join(',')
      === 'browser_act,browser_navigate,browser_snapshot')

  const actTool = registered.find((tool) => tool.name === 'browser_act')
  let approvalError = null
  try {
    await actTool.execute({ action: 'click', selector: '#go' }, { callId: 'c-no-approval', agent: {} })
  } catch (error) {
    approvalError = error
  }
  await check('browser_act refuses to run without an approval service', () =>
    approvalError?.code === 'approval' && /审批/.test(approvalError.message))

  const approvedTools = []
  const approvalCtx = {
    tools: { register: (tool) => approvedTools.push(tool) },
    get: (name) => name === 'approval'
      ? { request: async () => 'allowed-once' }
      : undefined,
    logger: { info() {}, warn() {} },
  }
  registerBrowserTools(approvalCtx, { service, taskId: 'task-approved', profile: 'approved' })
  const approved = await service.open({ taskId: 'task-approved', profile: 'approved' })
  await approved.navigate(`${origin}/`)
  const approvedAct = approvedTools.find((tool) => tool.name === 'browser_act')
  const actResult = await approvedAct.execute(
    { action: 'click', selector: '#go' },
    { callId: 'c-approved', agent: {} },
  )
  await check('browser_act runs once approval is allowed-once', () => actResult.ok === true)
  await approved.close()
} finally {
  await service.closeAll()
  server.close()
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
