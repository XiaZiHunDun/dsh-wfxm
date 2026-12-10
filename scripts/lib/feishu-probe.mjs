/**
 * Read-only Feishu application/bot probe.
 *
 * Two HTTPS requests only: tenant token and bot info. It deliberately does
 * not construct WSClient or subscribe to events, so doctor cannot steal the
 * production bot's inbound connection. Tokens/secrets never enter results.
 */
import { maskAppId } from './feishu-config.mjs'

export function feishuApiBase(domain) {
  if (!domain || domain === 'feishu') return 'https://open.feishu.cn'
  if (domain === 'lark') return 'https://open.larksuite.com'
  return String(domain).replace(/\/+$/, '')
}

async function requestJson(fetchImpl, url, options, timeoutMs) {
  const response = await fetchImpl(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  })
  let body
  try { body = await response.json() } catch { body = null }
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`)
    error.kind = response.status === 401 || response.status === 403 ? 'auth' : 'network'
    error.larkCode = body?.code ?? null
    throw error
  }
  if (body === null || typeof body !== 'object') {
    const error = new Error('响应不是 JSON')
    error.kind = 'network'
    throw error
  }
  return body
}

export async function probeFeishuBot({
  appId,
  appSecret,
  domain = 'feishu',
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, kind: 'network', message: '当前 Node 没有可用 fetch' }
  }
  const base = feishuApiBase(domain)
  let tokenBody
  try {
    tokenBody = await requestJson(fetchImpl, `${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    }, timeoutMs)
  } catch (error) {
    return {
      ok: false,
      kind: error?.kind === 'auth' ? 'auth' : 'network',
      message: error?.kind === 'auth'
        ? `飞书鉴权请求被拒绝（${error.message}）`
        : `无法连接飞书开放平台：${error?.message ?? String(error)}`,
    }
  }
  if (tokenBody.code !== 0 || typeof tokenBody.tenant_access_token !== 'string') {
    return {
      ok: false,
      kind: 'auth',
      larkCode: tokenBody.code ?? null,
      message: `App ID/App Secret 鉴权失败（code=${tokenBody.code ?? 'unknown'}），请检查凭据、应用状态和域名`,
    }
  }
  let botBody
  try {
    botBody = await requestJson(fetchImpl, `${base}/open-apis/bot/v3/info`, {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenBody.tenant_access_token}` },
    }, timeoutMs)
  } catch (error) {
    return {
      ok: false,
      kind: error?.kind === 'auth' ? 'permission' : 'network',
      larkCode: error?.larkCode ?? null,
      message: `bot info 请求失败：${error?.message ?? String(error)}`,
    }
  }
  if (botBody.code !== 0) {
    return {
      ok: false,
      kind: 'permission',
      larkCode: botBody.code ?? null,
      message: `凭据有效，但无法读取机器人信息（code=${botBody.code}）；检查机器人能力和应用发布状态`,
    }
  }
  const bot = botBody.bot ?? botBody.data?.bot ?? {}
  return {
    ok: true,
    appIdMasked: maskAppId(appId),
    botName: bot.app_name ?? bot.bot_name ?? null,
    botOpenId: typeof bot.open_id === 'string' ? `${bot.open_id.slice(0, 6)}…` : null,
    note: '只读探测不验证长连接、事件订阅、卡片回调或发消息权限',
  }
}
