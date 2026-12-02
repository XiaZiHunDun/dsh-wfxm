/**
 * Minimal Chromium launcher + Chrome DevTools Protocol client (docs/25 F-1).
 *
 * Why CDP and not Playwright: the repo's lockfile is frozen, and Playwright is
 * not a dependency. Chromium already ships the DevTools protocol, and Node 24
 * has a global WebSocket, so the adapter needs no new package. We only use the
 * small surface the three tools need: Page.navigate, Runtime.evaluate,
 * Input.dispatchKeyEvent and Page.captureScreenshot.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BrowserError } from './errors.js'

export interface LaunchInput {
  executable: string
  userDataDir: string
  headless: boolean
  timeoutMs?: number
}

export interface LaunchResult {
  process: ChildProcess
  wsUrl: string
  port: number
  executable: string
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 15_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

/** `chromium-1255` beats `chromium-999`; unknown names are ignored. */
function versionOf(name: string): number {
  const match = /^chromium-(\d+)$/.exec(name)
  return match === null ? -1 : Number(match[1])
}

/**
 * Resolution order: explicit env → Playwright's browser cache (the dev/CI
 * image already has it) → distro binaries. No download at runtime.
 */
export function findChromium(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DSH_WFXM_BROWSER_EXECUTABLE?.trim() ?? ''
  if (explicit !== '') return explicit

  const cache = join(homedir(), '.cache', 'ms-playwright')
  if (existsSync(cache)) {
    const versions = readdirSync(cache)
      .filter((name) => versionOf(name) >= 0)
      .sort((left, right) => versionOf(right) - versionOf(left))
    for (const version of versions) {
      for (const layout of ['chrome-linux64', 'chrome-linux']) {
        const candidate = join(cache, version, layout, 'chrome')
        if (existsSync(candidate)) return candidate
      }
    }
  }

  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function pageWebSocketUrl(port: number, deadline: number): Promise<string> {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) {
        const targets = await response.json() as Array<{
          type?: unknown
          webSocketDebuggerUrl?: unknown
        }>
        const page = targets.find(
          (target) => target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string',
        )
        if (page !== undefined) return page.webSocketDebuggerUrl as string
      }
    } catch {
      // The HTTP endpoint is up slightly before the browser socket; retry.
    }
    await delay(100)
  }
  throw new BrowserError('launch-failed', 'Chromium 已启动，但没有可用的页面调试端点')
}

export async function launchChromium(input: LaunchInput): Promise<LaunchResult> {
  mkdirSync(input.userDataDir, { recursive: true })
  // Chromium does not remove these on exit. On a reused profile an old
  // DevToolsActivePort points at a dead port, and a leftover singleton lock
  // makes the new process think another browser owns the profile.
  for (const name of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    rmSync(join(input.userDataDir, name), { force: true })
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${input.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-sandbox',
    ...input.headless ? ['--headless=new'] : [],
    'about:blank',
  ]
  const child = spawn(input.executable, args, { stdio: 'ignore' })
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })
  const portFile = join(input.userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs

  let port: number | null = null
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const first = readFileSync(portFile, 'utf8').split('\n')[0]?.trim() ?? ''
      const parsed = Number(first)
      if (Number.isInteger(parsed) && parsed > 0) {
        port = parsed
        break
      }
    }
    if (child.exitCode !== null) break
    await delay(100)
  }

  if (port === null) {
    child.kill('SIGKILL')
    await exited
    throw new BrowserError('launch-failed', `Chromium 启动失败（${input.executable}）`)
  }

  try {
    const wsUrl = await pageWebSocketUrl(port, deadline)
    return { process: child, wsUrl, port, executable: input.executable }
  } catch (error) {
    child.kill('SIGKILL')
    await exited
    throw error
  }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type EventHandler = (params: unknown) => void

/** One CDP WebSocket; methods are serialised by id, events by method name. */
export class CdpClient {
  private readonly socket: WebSocket
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Map<string, Set<EventHandler>>()
  private nextId = 1
  private closed = false

  private constructor(socket: WebSocket) {
    this.socket = socket
    socket.addEventListener('message', (event) => {
      this.onMessage(typeof event.data === 'string' ? event.data : String(event.data))
    })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const [id, call] of this.pending) {
        clearTimeout(call.timer)
        call.reject(new BrowserError('launch-failed', `CDP 连接已关闭（call ${id}）`))
        this.pending.delete(id)
      }
    })
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      const timer = setTimeout(() => {
        socket.close()
        reject(new BrowserError('launch-failed', 'CDP 连接超时'))
      }, timeoutMs)
      timer.unref()
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(new CdpClient(socket))
      }, { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new BrowserError('launch-failed', 'CDP 连接失败'))
      }, { once: true })
    })
  }

  private onMessage(raw: string): void {
    let message: {
      id?: unknown
      method?: unknown
      params?: unknown
      result?: unknown
      error?: { message?: unknown }
    }
    try {
      message = JSON.parse(raw) as typeof message
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const call = this.pending.get(message.id)
      if (call === undefined) return
      this.pending.delete(message.id)
      clearTimeout(call.timer)
      if (message.error !== undefined) {
        call.reject(new BrowserError(
          'action-failed',
          typeof message.error.message === 'string' ? message.error.message : 'CDP 调用失败',
        ))
      } else {
        call.resolve(message.result)
      }
      return
    }
    if (typeof message.method === 'string') {
      for (const handler of this.listeners.get(message.method) ?? []) handler(message.params)
    }
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new BrowserError('launch-failed', 'CDP 连接已关闭'))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowserError('action-failed', `CDP ${method} 超时`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Resolves on the next occurrence; removes itself afterwards. */
  waitFor(method: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const handler: EventHandler = (params) => {
        clearTimeout(timer)
        this.listeners.get(method)?.delete(handler)
        resolve(params)
      }
      const timer = setTimeout(() => {
        this.listeners.get(method)?.delete(handler)
        reject(new BrowserError('navigate-failed', `等待 ${method} 超时`))
      }, timeoutMs)
      timer.unref()
      const set = this.listeners.get(method) ?? new Set<EventHandler>()
      set.add(handler)
      this.listeners.set(method, set)
    })
  }

  close(): void {
    this.closed = true
    try {
      this.socket.close()
    } catch {
      // Already closed.
    }
  }
}
