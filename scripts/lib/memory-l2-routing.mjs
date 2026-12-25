/**
 * Docs/35 §8.5 L2 memory routing — deterministic judges for CI (no model / no network).
 *
 * Live 22-turn dev-web replay stays manual; this module pins the routing contract
 * when the decision model follows `frontdesk.rules@10` (answer vs accept vs S1 desk).
 */

/** Shared fixture id (orchestrator desk + pmem-feishu-p2p). */
export const L2_PROPOSAL_UUID = 'a012b595-8c2b-4560-9324-343b0cd5f9a7'

/** Project split fixture (gateway sticky memory vs named project). */
export function l2CrossProjectBinding() {
  return {
    available: true,
    projectId: 'proj_alpha',
    name: 'alpha',
    matchedBy: 'explicit',
    ambiguous: false,
    candidates: [{ projectId: 'proj_alpha', name: 'alpha' }],
    memoryProjectId: 'proj_beta',
    memoryName: 'beta',
    memoryMatchedBy: 'sticky',
    memoryRouteSplit: true,
  }
}

/**
 * @param {unknown} outcome
 * @param {{ submit?: unknown[] }} calls
 * @param {{
 *   action: string
 *   note?: string
 *   reason?: string
 *   textIncludes?: string
 *   submitCount?: number
 *   decided?: number
 * }} expect
 * @param {{ decided: number }} counters
 */
export function assertL2RoutingTurn(outcome, calls, expect, counters = { decided: 0 }) {
  if (!outcome || typeof outcome !== 'object') return false
  if (outcome.action !== expect.action) return false
  if (expect.note !== undefined && outcome.note !== expect.note) return false
  if (expect.reason !== undefined && outcome.reason !== expect.reason) return false
  if (expect.textIncludes !== undefined) {
    if (typeof outcome.text !== 'string' || !outcome.text.includes(expect.textIncludes)) return false
  }
  const submits = calls?.submit ?? []
  const wantSubmit = expect.submitCount ?? 0
  if (submits.length !== wantSubmit) return false
  if (expect.decided !== undefined && counters.decided !== expect.decided) return false
  return true
}