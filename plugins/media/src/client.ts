/**
 * Thin MiniMax HTTP client: one JSON POST, bounded timeout, one retry for
 * transient failures, and a single place that maps provider error codes.
 *
 * `fetchImpl` is injectable so every verify suite runs without network.
 */

import { MediaError, type MediaErrorCode } from './model.js'

export interface MinimaxRequestOptions {
  readonly apiKey: string | null
  readonly baseUrl: string
  readonly timeoutMs: number
  readonly retries?: number
  readonly fetchImpl?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function providerError(statusCode: number, statusMessage: string): MediaError {
  const message = statusMessage === '' ? `MiniMax error ${statusCode}` : statusMessage
  switch (statusCode) {
    case 1002:
      return new MediaError('rate-limited', message, { retryable: true, providerCode: statusCode })
    case 1004:
    case 2049:
      return new MediaError('auth', message, { providerCode: statusCode })
    case 1008:
      return new MediaError('quota', message, { providerCode: statusCode })
    case 1026:
      return new MediaError('content-blocked', message, { providerCode: statusCode })
    case 2013:
      return new MediaError('invalid-input', message, { providerCode: statusCode })
    default:
      return new MediaError('provider-error', message, { providerCode: statusCode })
  }
}

function httpError(status: number, body: string): MediaError {
  if (status === 401 || status === 403) {
    return new MediaError('auth', `MiniMax authentication failed (HTTP ${status})`)
  }
  if (status === 429) {
    return new MediaError('rate-limited', 'MiniMax rate limit reached (HTTP 429)', { retryable: true })
  }
  if (status >= 500) {
    return new MediaError('provider-error', `MiniMax is unavailable (HTTP ${status})`, { retryable: true })
  }
  return new MediaError('provider-error', `MiniMax rejected the request (HTTP ${status}): ${body.slice(0, 200)}`)
}

/** POST one JSON body; returns the parsed object or throws `MediaError`. */
export async function minimaxJson(
  path: string,
  body: unknown,
  options: MinimaxRequestOptions,
): Promise<Record<string, unknown>> {
  if (options.apiKey === null || options.apiKey === '') {
    throw new MediaError('unconfigured', 'MINIMAX_API_KEY is not configured')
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
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        last = httpError(response.status, text)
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
        throw new MediaError('provider-error', 'MiniMax returned invalid JSON')
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new MediaError('provider-error', 'MiniMax returned a non-object response')
      }
      const record = parsed as Record<string, unknown>
      const base = record.base_resp
      if (typeof base === 'object' && base !== null && !Array.isArray(base)) {
        const statusCode = Number((base as Record<string, unknown>).status_code ?? 0)
        if (Number.isFinite(statusCode) && statusCode !== 0) {
          const statusMessage = String((base as Record<string, unknown>).status_msg ?? '')
          const error = providerError(statusCode, statusMessage)
          if (error.retryable && attempt < retries) {
            last = error
            await sleep(300 * (attempt + 1))
            continue
          }
          throw error
        }
      }
      return record
    } catch (error) {
      if (error instanceof MediaError) throw error
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError') {
        last = new MediaError('timeout', `MiniMax request timed out after ${options.timeoutMs}ms`, { retryable: true })
        if (attempt < retries) {
          await sleep(300 * (attempt + 1))
          continue
        }
        throw last
      }
      last = new MediaError(
        'provider-error',
        `MiniMax request failed: ${error instanceof Error ? error.message : String(error)}`,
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
  throw last ?? new MediaError('provider-error', 'MiniMax request failed')
}

export function errorCodeOf(error: unknown): MediaErrorCode | null {
  return error instanceof MediaError ? error.code : null
}
