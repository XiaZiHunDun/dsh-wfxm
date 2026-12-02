/**
 * Browser profiles and one page session (docs/25 F-1/F-2, docs/11 §5.8 G1).
 *
 * A profile is a resource, not task state: `<dataDir>/browser-profiles/<name>`
 * holds Chromium's `--user-data-dir` and a `.lock` file. The lock is keyed by
 * the owning task and is fail-closed: a live owner blocks other tasks, a dead
 * pid is reclaimed, and the same task may re-enter. Cookies/localStorage persist
 * because the same user-data-dir is reused, never because we replay them.
 */

import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CdpClient, findChromium, launchChromium } from './chromium.js'
import { BrowserError } from './errors.js'

export interface BrowserServiceOptions {
  /** Root for profiles and artifacts; usually `DSH_WFXM_DATA_DIR`. */
  dataDir: string
  /** Explicit Chromium path; defaults to env/cache/distro discovery. */
  executable?: string | null
  headless?: boolean
  /** Hosts the browser may open; empty denies every network navigation. */
  allowlist?: string[]
  launchTimeoutMs?: number
  actionTimeoutMs?: number
  now?: () => Date
}

export interface SnapshotOptions {
  selector?: string
  maxChars?: number
  screenshot?: boolean
}

export interface SnapshotResult {
  url: string
  title: string
  text: string
  screenshotPath: string | null
}

export type BrowserAction = 'click' | 'fill' | 'press' | 'submit'

export interface ActionInput {
  action: BrowserAction
  selector?: string
  value?: string
}

export interface ActionResult {
  ok: boolean
  url: string
  title: string
  detail: string
}

export interface BrowserSession {
  readonly profile: string
  readonly taskId: string
  readonly closed: boolean
  navigate(url: string): Promise<SnapshotResult>
  snapshot(options?: SnapshotOptions): Promise<SnapshotResult>
  act(input: ActionInput): Promise<ActionResult>
  /** Internal/test hook; cookies and storage never leave through a tool. */
  evaluate(expression: string): Promise<unknown>
  close(): Promise<void>
}

interface LockFile {
  taskId: string
  pid: number
  acquiredAt: string
}

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  ArrowDown: 40,
  ArrowUp: 38,
  ArrowLeft: 37,
  ArrowRight: 39,
  Backspace: 8,
  ' ': 32,
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '')
}

function hostMatches(host: string, entry: string): boolean {
  const pattern = normalizeHost(entry)
  if (pattern === '') return false
  if (pattern.startsWith('*.')) {
    return host === pattern.slice(2) || host.endsWith(pattern.slice(1))
  }
  return host === pattern
}

/** Loopback / RFC1918 / link-local / ULA — same SSRF rule as G-1. */
export function isPrivateHost(host: string): boolean {
  if (host === 'localhost' || host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true
  }
  const private172 = /^172\.(\d{1,3})\./.exec(host)
  if (private172 !== null) {
    const second = Number(private172[1])
    if (second >= 16 && second <= 31) return true
  }
  return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class ChromiumSession implements BrowserSession {
  private cdp: CdpClient
  private readonly process: ChildProcess
  private isClosed = false

  constructor(
    private readonly options: {
      profile: string
      taskId: string
      cdp: CdpClient
      process: ChildProcess
      artifactsDir: string
      allowlist: string[]
      now: () => Date
      actionTimeoutMs: number
      onClose: () => void
    },
  ) {
    this.cdp = options.cdp
    this.process = options.process
  }

  get profile(): string {
    return this.options.profile
  }

  get taskId(): string {
    return this.options.taskId
  }

  get closed(): boolean {
    return this.isClosed
  }

  private assertAllowed(url: string): void {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new BrowserError('not-allowed', `不是合法 URL：${url}`)
    }
    // A data:/blob: page can run JS and fetch outside the allowlist, so only the
    // initial blank page is exempt; every real navigation must be http(s).
    if (url === 'about:blank') return
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserError('not-allowed', `只允许 http/https，收到 ${parsed.protocol}`)
    }
    const host = normalizeHost(parsed.hostname)
    const allowed = this.options.allowlist.some((entry) => hostMatches(host, entry))
    if (allowed) return
    if (isPrivateHost(host)) {
      throw new BrowserError('not-allowed', `禁止访问本机/内网地址：${host}`)
    }
    throw new BrowserError(
      'not-allowed',
      `目标 ${host} 不在浏览器站点白名单内（DSH_WFXM_BROWSER_ALLOWLIST）`,
    )
  }

  private async evaluateRaw(expression: string): Promise<unknown> {
    const response = await this.cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, this.options.actionTimeoutMs) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: unknown }
    }
    if (response.exceptionDetails !== undefined) {
      throw new BrowserError(
        'action-failed',
        `页面脚本失败：${String(response.exceptionDetails.text ?? 'unknown')}`,
      )
    }
    return response.result?.value
  }

  async evaluate(expression: string): Promise<unknown> {
    return this.evaluateRaw(expression)
  }

  private async currentUrl(): Promise<string> {
    const value = await this.evaluateRaw('location.href')
    return typeof value === 'string' ? value : ''
  }

  private async pageState(
    maxChars: number,
    selector?: string,
  ): Promise<{ url: string; title: string; text: string }> {
    const target = selector === undefined
      ? 'document.body'
      : `document.querySelector(${JSON.stringify(selector)})`
    const value = await this.evaluateRaw(`(() => {
      const el = ${target}
      if (el === null) return null
      const text = typeof el.innerText === 'string' ? el.innerText.slice(0, ${maxChars}) : ''
      return { url: location.href, title: document.title || '', text }
    })()`)
    if (value === null) {
      throw new BrowserError('action-failed', `快照失败：selector not found（${selector ?? ''}）`)
    }
    const state = value as { url?: unknown; title?: unknown; text?: unknown }
    return {
      url: typeof state.url === 'string' ? state.url : '',
      title: typeof state.title === 'string' ? state.title : '',
      text: typeof state.text === 'string' ? state.text : '',
    }
  }

  private async screenshot(): Promise<string> {
    const shot = await this.cdp.send(
      'Page.captureScreenshot',
      { format: 'png' },
      this.options.actionTimeoutMs,
    ) as { data?: unknown }
    if (typeof shot.data !== 'string' || shot.data === '') {
      throw new BrowserError('action-failed', '截图失败：Chromium 没有返回数据')
    }
    const day = this.options.now().toISOString().replace(/[:.]/g, '-')
    const dir = join(this.options.artifactsDir, this.options.taskId.replace(/[^a-zA-Z0-9_-]/g, '_'))
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${day}.png`)
    writeFileSync(path, Buffer.from(shot.data, 'base64'))
    return path
  }

  private async snapshotResult(options: SnapshotOptions): Promise<SnapshotResult> {
    const maxChars = Math.min(20_000, Math.max(200, Math.trunc(options.maxChars ?? 8_000)))
    const state = await this.pageState(maxChars, options.selector)
    const screenshotPath = options.screenshot === true ? await this.screenshot() : null
    return { ...state, screenshotPath }
  }

  async navigate(url: string): Promise<SnapshotResult> {
    if (this.isClosed) throw new BrowserError('navigate-failed', '浏览器会话已关闭')
    this.assertAllowed(url)
    await this.cdp.send('Page.enable', {}, this.options.actionTimeoutMs)
    const loaded = this.cdp.waitFor('Page.loadEventFired', this.options.actionTimeoutMs).catch(() => null)
    const result = await this.cdp.send('Page.navigate', { url }, this.options.actionTimeoutMs) as {
      errorText?: unknown
    }
    if (typeof result.errorText === 'string' && result.errorText !== '') {
      throw new BrowserError('navigate-failed', `导航失败：${result.errorText}`)
    }
    await loaded
    // Redirects may land on a host that was not allowlisted; fail before the
    // model can interact with it.
    const finalUrl = await this.currentUrl()
    if (finalUrl !== '') this.assertAllowed(finalUrl)
    return this.snapshotResult({})
  }

  async snapshot(options: SnapshotOptions = {}): Promise<SnapshotResult> {
    if (this.isClosed) throw new BrowserError('action-failed', '浏览器会话已关闭')
    const current = await this.currentUrl()
    if (current !== '') this.assertAllowed(current)
    return this.snapshotResult(options)
  }

  async act(input: ActionInput): Promise<ActionResult> {
    if (this.isClosed) throw new BrowserError('action-failed', '浏览器会话已关闭')
    const before = await this.currentUrl()
    if (before !== '') this.assertAllowed(before)

    const selector = input.selector?.trim() ?? ''
    const value = input.value ?? ''
    let detail = ''
    switch (input.action) {
      case 'click': {
        if (selector === '') throw new BrowserError('action-failed', 'click 需要 selector')
        const result = await this.evaluateRaw(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)})
          if (el === null) return { ok: false, detail: 'selector not found' }
          el.click()
          return { ok: true, detail: 'clicked' }
        })()`) as { ok?: unknown; detail?: unknown } | null
        detail = typeof result?.detail === 'string' ? result.detail : ''
        if (result?.ok !== true) throw new BrowserError('action-failed', `点击失败：${detail}`)
        break
      }
      case 'fill': {
        if (selector === '') throw new BrowserError('action-failed', 'fill 需要 selector')
        const result = await this.evaluateRaw(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)})
          if (el === null) return { ok: false, detail: 'selector not found' }
          const proto = Object.getPrototypeOf(el)
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
          if (typeof setter === 'function') setter.call(el, ${JSON.stringify(value)})
          else el.value = ${JSON.stringify(value)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
          return { ok: true, detail: 'filled' }
        })()`) as { ok?: unknown; detail?: unknown } | null
        detail = typeof result?.detail === 'string' ? result.detail : ''
        if (result?.ok !== true) throw new BrowserError('action-failed', `填表失败：${detail}`)
        break
      }
      case 'press': {
        if (selector !== '') {
          const focused = await this.evaluateRaw(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)})
            if (el === null) return false
            if (typeof el.focus === 'function') el.focus()
            return true
          })()`) as boolean
          if (focused !== true) throw new BrowserError('action-failed', '按键失败：selector not found')
        }
        const key = value === '' ? 'Enter' : value
        const keyCode = KEY_CODES[key] ?? 0
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key,
          code: key,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        }, this.options.actionTimeoutMs)
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code: key,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        }, this.options.actionTimeoutMs)
        detail = `pressed ${key}`
        break
      }
      case 'submit': {
        if (selector === '') throw new BrowserError('action-failed', 'submit 需要 selector')
        const result = await this.evaluateRaw(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)})
          if (el === null) return { ok: false, detail: 'selector not found' }
          const form = el.tagName === 'FORM' ? el : el.closest('form')
          if (form === null || typeof form.requestSubmit !== 'function') {
            return { ok: false, detail: 'form not found' }
          }
          form.requestSubmit()
          return { ok: true, detail: 'submitted' }
        })()`) as { ok?: unknown; detail?: unknown } | null
        detail = typeof result?.detail === 'string' ? result.detail : ''
        if (result?.ok !== true) throw new BrowserError('action-failed', `提交失败：${detail}`)
        break
      }
      default:
        throw new BrowserError('action-failed', `未知动作：${String(input.action)}`)
    }

    await delay(150)
    const after = await this.pageState(500)
    if (after.url !== '') this.assertAllowed(after.url)
    return { ok: true, url: after.url, title: after.title, detail }
  }

  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    try {
      await this.cdp.send('Browser.close', {}, 3_000)
    } catch {
      // Chromium may drop the socket before acknowledging.
    }
    this.cdp.close()
    const exited = new Promise<void>((resolve) => {
      if (this.process.exitCode !== null) {
        resolve()
        return
      }
      this.process.once('exit', () => resolve())
    })
    await Promise.race([exited, delay(3_000)])
    if (this.process.exitCode === null) {
      this.process.kill('SIGKILL')
      // Do not let the next launch race the old profile singleton lock.
      await Promise.race([exited, delay(2_000)])
    }
    this.options.onClose()
  }
}

export interface BrowserService {
  open(input: { taskId: string; profile?: string; headless?: boolean }): Promise<BrowserSession>
  active(profile: string): { taskId: string } | null
  closeProfile(profile: string, taskId: string): Promise<void>
  closeAll(): Promise<void>
}

export function createBrowserService(options: BrowserServiceOptions): BrowserService {
  const now = options.now ?? (() => new Date())
  const actionTimeoutMs = options.actionTimeoutMs ?? 15_000
  const allowlist = options.allowlist ?? []
  const sessions = new Map<string, ChromiumSession>()

  const profileDir = (profile: string): string =>
    join(options.dataDir, 'browser-profiles', profile)
  const artifactsDir = join(options.dataDir, 'browser-artifacts')
  const lockPath = (profile: string): string => join(profileDir(profile), '.lock')

  function sanitizeProfile(raw: string): string {
    const profile = raw.trim().toLowerCase()
    if (!PROFILE_NAME.test(profile)) {
      throw new BrowserError('profile-invalid', `浏览器 profile 名不合法：${raw}`)
    }
    return profile
  }

  function readLock(profile: string): LockFile | null {
    try {
      const parsed = JSON.parse(readFileSync(lockPath(profile), 'utf8')) as Partial<LockFile>
      if (typeof parsed.taskId !== 'string' || typeof parsed.pid !== 'number') return null
      return {
        taskId: parsed.taskId,
        pid: parsed.pid,
        acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : '',
      }
    } catch {
      return null
    }
  }

  function acquire(profile: string, taskId: string): void {
    mkdirSync(profileDir(profile), { recursive: true })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = readLock(profile)
      if (existing !== null) {
        if (existing.taskId === taskId) return
        if (isPidAlive(existing.pid)) {
          throw new BrowserError(
            'profile-busy',
            `浏览器 profile ${profile} 正被任务 ${existing.taskId} 使用，拒绝并发`,
          )
        }
        // Stale owner (crashed task): reclaim.
        rmSync(lockPath(profile), { force: true })
      }
      try {
        writeFileSync(lockPath(profile), `${JSON.stringify({
          taskId,
          pid: process.pid,
          acquiredAt: now().toISOString(),
        } satisfies LockFile)}\n`, { flag: 'wx' })
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    throw new BrowserError('profile-busy', `浏览器 profile ${profile} 获取锁失败`)
  }

  function release(profile: string, taskId: string): void {
    const existing = readLock(profile)
    if (existing !== null && existing.taskId === taskId) {
      rmSync(lockPath(profile), { force: true })
    }
  }

  async function open(input: { taskId: string; profile?: string; headless?: boolean }): Promise<BrowserSession> {
    const profile = sanitizeProfile(input.profile ?? 'default')
    const taskId = input.taskId.trim()
    if (taskId === '') throw new BrowserError('profile-busy', '打开浏览器需要 taskId')
    const running = sessions.get(profile)
    if (running !== undefined && !running.closed) {
      if (running.taskId !== taskId) {
        throw new BrowserError(
          'profile-busy',
          `浏览器 profile ${profile} 正被任务 ${running.taskId} 使用，拒绝并发`,
        )
      }
      return running
    }

    acquire(profile, taskId)
    const executable = options.executable ?? findChromium()
    if (executable === null) {
      release(profile, taskId)
      throw new BrowserError(
        'chromium-missing',
        '找不到 Chromium；设置 DSH_WFXM_BROWSER_EXECUTABLE 或安装 chromium',
      )
    }
    try {
      const launched = await launchChromium({
        executable,
        userDataDir: join(profileDir(profile), 'chrome'),
        headless: input.headless ?? options.headless ?? true,
        ...options.launchTimeoutMs === undefined ? {} : { timeoutMs: options.launchTimeoutMs },
      })
      const cdp = await CdpClient.connect(launched.wsUrl)
      const session = new ChromiumSession({
        profile,
        taskId,
        cdp,
        process: launched.process,
        artifactsDir,
        allowlist,
        now,
        actionTimeoutMs,
        onClose: () => {
          sessions.delete(profile)
          release(profile, taskId)
        },
      })
      sessions.set(profile, session)
      return session
    } catch (error) {
      release(profile, taskId)
      throw error instanceof BrowserError
        ? error
        : new BrowserError('launch-failed', `浏览器启动失败：${messageOf(error)}`)
    }
  }

  return {
    open,
    active(profile: string) {
      const session = sessions.get(profile)
      return session === undefined || session.closed ? null : { taskId: session.taskId }
    },
    async closeProfile(profile: string, taskId: string) {
      const session = sessions.get(profile)
      if (session !== undefined && session.taskId === taskId) await session.close()
    },
    async closeAll() {
      await Promise.all([...sessions.values()].map((session) => session.close()))
    },
  }
}

/** Used by tests to prove the lock file is gone after a clean close. */
export function browserLockPath(dataDir: string, profile: string): string {
  return join(dataDir, 'browser-profiles', profile, '.lock')
}

/** Leftover lock from a crashed process is reclaimable (F-2). */
export function isBrowserLockStale(dataDir: string, profile: string): boolean {
  const path = browserLockPath(dataDir, profile)
  if (!existsSync(path)) return false
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockFile>
    return typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid)
  } catch {
    return true
  }
}
