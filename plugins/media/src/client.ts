/**
 * One JSON POST with a bounded timeout, one retry for transient failures, and a
 * single place that maps HTTP/provider error codes to `MediaError`.
 *
 * `fetchImpl` is injectable so every verify suite runs without network.
 */

import { MediaError, type MediaErrorCode, type MediaProvider } from './model.js'
import { authHeaders, providerLabel } from './providers.js'

export interface MediaRequestOptions {
  readonly provider: MediaProvider
  readonly apiKey: string | null
  readonly baseUrl: string
  readonly timeoutMs: number
  readonly retries?: number
  readonly fetchImpl?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** MiniMax business codes (the `base_resp` envelope other providers lack). */
function minimaxProviderError(code: number, message: string): MediaError {
  const text = message === '' ? `MiniMax error ${code}` : message
  switch (code) {
    case 1002:
      return new MediaError('rate-limited', text, { retryable: true, providerCode: code })
    case 1004:
    case 2049:
      return new MediaError('auth', text, { providerCode: code })
    case 1008:
      return new MediaError('quota', text, { providerCode: code })
    case 1026:
      return new MediaError('content-blocked', text, { providerCode: code })
    case 2013:
      return new MediaError('invalid-input', text, { providerCode: code })
    default:
      return new MediaError('provider-error', text, { providerCode: code })
  }
}

function httpError(provider: MediaProvider, status: number, body: string): MediaError {
  const label = providerLabel(provider)
  if (status === 401 || status === 403) {
    return new MediaError('auth', `${label} authentication failed (HTTP ${status})`)
  }
  if (status === 429) {
    return new MediaError('rate-limited', `${label} rate limit reached (HTTP 429)`, { retryable: true })
  }
  if (status >= 500) {
    return new MediaError('provider-error', `${label} is unavailable (HTTP ${status})`, { retryable: true })
  }
  return new MediaError('provider-error', `${label} rejected the request (HTTP ${status}): ${body.slice(0, 200)}`)
}

/** True when the provider wraps business errors in `base_resp` (MiniMax only). */
function checkEnvelope(provider: MediaProvider, record: Record<string, unknown>): MediaError | null {
  if (provider !== 'minimax') return null
  const base = record.base_resp
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return null
  const statusCode = Number((base as Record<string, unknown>).status_code ?? 0)
  if (!Number.isFinite(statusCode) || statusCode === 0) return null
  return minimaxProviderError(statusCode, String((base as Record<string, unknown>).status_msg ?? ''))
}

/** POST one JSON body; returns the parsed object or throws `MediaError`. */
export async function requestJson(
  path: string,
  body: unknown,
  options: MediaRequestOptions,
): Promise<Record<string, unknown>> {
  const label = providerLabel(options.provider)
  if (options.apiKey === null || options.apiKey === '') {
    throw new MediaError('unconfigured', `${options.provider} 的图片 API key 未配置`)
  }
  if (options.baseUrl === '') {
    throw new MediaError('unconfigured', `${options.provider} 的 base URL 未配置`)
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const retries = options.retries ?? 1
  let last: MediaError | null = null

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs)
    try {
      const response = await fetchImpl(`${options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...authHeaders(options.provider, options.apiKey),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        last = httpError(options.provider, response.status, text)
        if (last.retryable && attempt < retries) {
          await sleep(300 * (attempt + 1))
          continue
        }
        throw last
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new MediaError('provider-error', `${label} returned invalid JSON`)
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new MediaError('provider-error', `${label} returned a non-object response`)
      }
      const record = parsed as Record<string, unknown>
      const envelope = checkEnvelope(options.provider, record)
      if (envelope !== null) {
        if (envelope.retryable && attempt < retries) {
          last = envelope
          await sleep(300 * (attempt + 1))
          continue
        }
        throw envelope
      }
      return record
    } catch (error) {
      if (error instanceof MediaError) throw error
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError') {
        last = new MediaError('timeout', `${label} request timed out after ${options.timeoutMs}ms`, { retryable: true })
        if (attempt < retries) {
          await sleep(300 * (attempt + 1))
          continue
        }
        throw last
      }
      last = new MediaError(
        'provider-error',
        `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true },
      )
      if (attempt < retries) {
        await sleep(300 * (attempt + 1))
        continue
      }
      throw last
    } finally {
      clearTimeout(timer)
    }
  }
  throw last ?? new MediaError('provider-error', `${label} request failed`)
}

export function errorCodeOf(error: unknown): MediaErrorCode | null {
  return error instanceof MediaError ? error.code : null
}
