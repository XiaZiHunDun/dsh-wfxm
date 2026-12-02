/**
 * docs/25 D-1: cross-session retrieval over the repository's SQLite FTS5 index.
 *
 * The store owns the DDL and the statements; this module is the small policy
 * layer the tools and the host call: trim/validate turns, default the window,
 * and build a readable snippet with a `session/turn` locator.
 */

import { readContextBudget, type ContextBudget } from './budget.js'
import type {
  MemoryStore,
  SessionSearchInput,
  SessionTurnHit,
  SessionTurnInput,
  SessionTurnRole,
} from './store.js'

export const SESSION_SEARCH_LIMIT = 10
export const SESSION_RETENTION_DAYS = 30

const ROLES: readonly SessionTurnRole[] = ['user', 'assistant', 'system']

export interface SessionSearchResult extends SessionTurnHit {
  /** `sessionId/turnId/role`, stable enough to quote back. */
  locator: string
}

/** Idempotent; empty text is ignored so a system ping never pollutes the index. */
export function indexSessionTurn(store: MemoryStore, turn: SessionTurnInput): boolean {
  if (!ROLES.includes(turn.role)) throw new Error(`session turn role must be one of ${ROLES.join(' / ')}`)
  return store.indexSessionTurn(turn)
}

/**
 * Query the index. `query` shorter than three characters falls back to LIKE
 * inside the store because the trigram tokenizer needs three characters.
 */
export function searchSessions(
  store: MemoryStore,
  input: SessionSearchInput,
  budget: ContextBudget = readContextBudget(),
): SessionSearchResult[] {
  if (typeof input.query !== 'string' || input.query.trim() === '') return []
  const limit = Math.min(50, Math.max(1, input.limit ?? SESSION_SEARCH_LIMIT))
  const hits = store.searchSessionTurns({
    query: input.query.slice(0, 400),
    ...input.projectId === undefined ? {} : { projectId: input.projectId },
    limit: Math.min(limit, budget.factCount * 5),
  })
  return hits.map((hit) => ({
    ...hit,
    snippet: snippetAround(hit.snippet, input.query, budget.injectChars),
    locator: `${hit.sessionId}/${hit.turnId}/${hit.role}`,
  }))
}

/** Delete turns older than `retentionDays` (default 30, docs/25 §7.1). */
export function pruneSessionTurns(
  store: MemoryStore,
  options: { before?: string; retentionDays?: number; now?: Date } = {},
): number {
  if (options.before !== undefined) return store.pruneSessionTurns(options.before)
  const days = options.retentionDays ?? SESSION_RETENTION_DAYS
  const now = options.now ?? new Date()
  const before = new Date(now.getTime() - days * 86_400_000).toISOString()
  return store.pruneSessionTurns(before)
}

/**
 * Keep the matched region of a long turn. `raw` may already be a stored
 * substring; this only trims around the first query token and caps the size.
 */
export function snippetAround(raw: string, query: string, maxChars = 400): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text
  const token = query.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const at = token === '' ? -1 : text.toLowerCase().indexOf(token)
  const radius = Math.max(40, Math.floor(maxChars / 2))
  const start = at === -1 ? 0 : Math.max(0, at - radius)
  const slice = text.slice(start, start + maxChars)
  return `${start > 0 ? '…' : ''}${slice}${start + maxChars < text.length ? '…' : ''}`
}
