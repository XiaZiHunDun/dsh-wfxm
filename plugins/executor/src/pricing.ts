/**
 * Built-in model price catalog (Slice S-BM).
 *
 * Why in code, not in config: the owner switches models, and a price that has
 * to be filled in by hand silently reads as "$0" the moment it is forgotten —
 * which is exactly what happened on 2026-12-18 (`cost_usd` was 0 for every
 * attempt because both env prices defaulted to 0). Prices are a property of the
 * model, so they live next to the code that knows the model and ship with each
 * release.
 *
 * Precedence: an explicit `pricing` option (host env override, for proxies and
 * self-hosted endpoints) wins; otherwise the catalog; otherwise `null`, which
 * means "unpriced" and must be stored as NULL rather than 0.
 *
 * Cache reads are billed at the cache-hit price when the catalog knows it.
 * Update this table (and `PRICING_UPDATED_AT`) when a provider changes prices.
 */

export interface ModelPrice {
  /** USD per million prompt tokens on a cache miss. */
  inputPerMTok: number
  /** USD per million prompt tokens served from cache. */
  cacheReadPerMTok: number
  /** USD per million completion tokens. */
  outputPerMTok: number
}

/** Freshness marker for receipts/ops: bump when any number below changes. */
export const PRICING_UPDATED_AT = '2026-12-18'

/** Longest prefix wins, so `deepseek-chat-0324` can differ from `deepseek-chat`. */
const CATALOG: ReadonlyArray<readonly [string, ModelPrice]> = [
  ['deepseek-chat', { inputPerMTok: 0.27, cacheReadPerMTok: 0.07, outputPerMTok: 1.1 }],
  ['deepseek-reasoner', { inputPerMTok: 0.55, cacheReadPerMTok: 0.14, outputPerMTok: 2.19 }],
]

/** `null` means the model is not in the catalog: callers must record NULL cost. */
export function priceFor(model: string | null | undefined): ModelPrice | null {
  if (typeof model !== 'string') return null
  const id = model.trim().toLowerCase()
  if (id === '') return null
  let best: { prefix: string; price: ModelPrice } | null = null
  for (const [prefix, price] of CATALOG) {
    if (id.startsWith(prefix) && (best === null || prefix.length > best.prefix.length)) {
      best = { prefix, price }
    }
  }
  return best === null ? null : best.price
}

export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/**
 * USD for one attempt. Cache reads are separated out of `inputTokens` by the
 * event stream (they are additive counters), so they are priced on their own.
 */
export function costUsdOf(price: ModelPrice, usage: UsageTokens): number {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cost = (usage.inputTokens / 1_000_000) * price.inputPerMTok
    + (cacheRead / 1_000_000) * price.cacheReadPerMTok
    + (usage.outputTokens / 1_000_000) * price.outputPerMTok
  return Number(cost.toFixed(6))
}
