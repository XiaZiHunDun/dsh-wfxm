/**
 * J8 网页监控与订阅巡逻：按订阅间隔抓取公开网页，归一化正文并对比快照；
 * 只有内容变化才经 outbox 通知 owner。首次抓取只建立基线，不通知。
 *
 * 安全边界：只允许公网 http/https，拒绝回环/私网/链路本地/ULA 与 DNS 解析到私网的域名，
 * 逐跳校验重定向；限制响应体大小与超时，不执行页面脚本、不跟随 JS 跳转。
 */
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { ReminderStore, WatchSubscription } from './store.js'

export const DEFAULT_WATCH_INTERVAL_MS = 300_000
export const WATCH_FETCH_TIMEOUT_MS = 15_000
export const WATCH_MAX_BYTES = 512 * 1024
export const WATCH_MAX_CONTENT_CHARS = 20_000

export interface WatchPatrolBinding {
  externalUserId: string
}

export interface WatchPatrolGateway {
  listBindings(): WatchPatrolBinding[]
  enqueueOutbox(input: {
    topic: 'say'
    payload: { text: string; openId: string }
    dedupeKey: string
  }): { id: string }
}

export interface WatchPatrolLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface WatchPage {
  text: string
}

export interface WatchPatrolOptions {
  store: ReminderStore
  gateway: WatchPatrolGateway
  intervalMs?: number
  now?: () => Date
  logger?: WatchPatrolLogger
  fetchPage?: (url: string) => Promise<WatchPage>
}

export interface WatchPatrol {
  runOnce(): Promise<number>
  start(): void
  stop(): void
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a >= 224) return true
  return false
}

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase()
  if (normalized.includes('.')) return isPrivateIpv4(normalized)
  if (normalized === '::1' || normalized === '::') return true
  if (normalized.startsWith('fe80') || normalized.startsWith('fc') || normalized.startsWith('fd')) return true
  if (normalized.startsWith('::ffff:')) return isPrivateIpv4(normalized.slice('::ffff:'.length))
  return false
}

/** Public http(s) only; reject literal private hosts and DNS answers resolving to private IPs. */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('url is not valid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('only http/https URLs are allowed')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('private host is not allowed')
  }
  if (isIP(host) !== 0 && isPrivateAddress(host)) throw new Error('private address is not allowed')
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch (error) {
    throw new Error(`DNS lookup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (addresses.length === 0) throw new Error('DNS lookup returned no address')
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error('host resolves to a private address')
  }
  return url
}

export function extractTextFromHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  const text = withoutBlocks
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, WATCH_MAX_CONTENT_CHARS)
}

export function watchContentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    const remain = WATCH_MAX_BYTES - total
    if (remain <= 0) break
    chunks.push(value.byteLength > remain ? value.slice(0, remain) : value)
    total += Math.min(value.byteLength, remain)
    if (total >= WATCH_MAX_BYTES) break
  }
  try {
    await reader.cancel()
  } catch {
    // body already closed
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function fetchWatchPage(rawUrl: string): Promise<WatchPage> {
  let current = rawUrl
  for (let hop = 0; hop < 4; hop += 1) {
    const url = await assertPublicHttpUrl(current)
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(WATCH_FETCH_TIMEOUT_MS),
      headers: {
        'user-agent': 'dsh-wfxm-watch/1.0',
        accept: 'text/html,text/plain,application/json,application/xml,text/xml;q=0.9,*/*;q=0.1',
      },
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location === null) throw new Error(`redirect ${response.status} without location`)
      current = new URL(location, url).toString()
      continue
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (contentType !== '' && !/text\/|application\/(json|xml|xhtml)/.test(contentType)) {
      throw new Error(`unsupported content-type: ${contentType}`)
    }
    const body = await readLimited(response)
    return { text: extractTextFromHtml(body) }
  }
  throw new Error('too many redirects')
}

function snippet(text: string | null, max = 120): string {
  if (text === null || text.trim() === '') return '（空）'
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

export function formatWatchChange(item: WatchSubscription, next: string): string {
  return [
    `网页更新：${item.name}`,
    item.url,
    `变化：${snippet(item.lastContent)} → ${snippet(next)}`,
  ].join('\n')
}

export function createWatchPatrol(options: WatchPatrolOptions): WatchPatrol {
  const raw = options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS
  const intervalMs = Number.isFinite(raw) ? raw : DEFAULT_WATCH_INTERVAL_MS
  const enabled = intervalMs > 0
  const now = options.now ?? (() => new Date())
  const fetchPage = options.fetchPage ?? fetchWatchPage
  const logger = options.logger
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  async function scan(): Promise<number> {
    if (!enabled) return 0
    const at = now()
    const due = options.store.watch.listDue(at)
    if (due.length === 0) return 0
    let sent = 0
    for (const item of due) {
      let page: WatchPage
      try {
        page = await fetchPage(item.url)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.store.watch.recordError(item.id, message, now())
        logger?.warn?.(`watch check failed for ${item.id}: ${message}`)
        continue
      }
      const hash = watchContentHash(page.text)
      const first = item.lastHash === null
      const changed = !first && hash !== item.lastHash
      if (!changed) {
        options.store.watch.recordCheck({
          id: item.id,
          hash,
          content: page.text,
          checkedAt: now(),
          changed: false,
        })
        continue
      }
      const openId = options.gateway.listBindings().at(-1)?.externalUserId
      if (openId === undefined || openId === '') {
        logger?.warn?.(`网页更新跳过 ${item.id}：没有 live owner binding`)
        continue
      }
      try {
        const queued = options.gateway.enqueueOutbox({
          topic: 'say',
          payload: { text: formatWatchChange(item, page.text), openId },
          dedupeKey: `watch:${item.id}:${hash}`,
        })
        options.store.watch.recordCheck({
          id: item.id,
          hash,
          content: page.text,
          checkedAt: now(),
          changed: true,
        })
        sent += 1
        logger?.info?.(`watch change queued: ${item.id} (outbox=${queued.id})`)
      } catch (error) {
        logger?.warn?.(
          `watch notify failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return sent
  }

  return {
    async runOnce() {
      if (running) return 0
      running = true
      try {
        return await scan()
      } catch (error) {
        logger?.warn?.(
          `watch scan failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return 0
      } finally {
        running = false
      }
    },
    start() {
      if (!enabled || timer !== null) return
      void this.runOnce()
      timer = setInterval(() => {
        void this.runOnce()
      }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
  }
}
