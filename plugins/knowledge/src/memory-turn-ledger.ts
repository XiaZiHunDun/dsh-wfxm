/**
 * Per-turn desk recall ids for MemoryAssembler (docs/36 §4.3).
 * In-process buffer plus optional `memory_turn_ledger` sqlite persistence.
 */

import type { MemoryStore } from './store.js'

let pendingDeskRecordIds: string[] = []

export function setPendingDeskMemoryRecordIds(ids: readonly string[]): void {
  pendingDeskRecordIds = [...ids]
}

export function takePendingDeskMemoryRecordIds(): readonly string[] {
  const out = pendingDeskRecordIds
  pendingDeskRecordIds = []
  return out
}

export function turnLedgerKeyFromMsgId(msgId: string | null | undefined): string | null {
  const trimmed = typeof msgId === 'string' ? msgId.trim() : ''
  return trimmed === '' ? null : `msg:${trimmed}`
}

/** Prefer in-process ledger; fall back to sqlite when task spawn is later in the same turn. */
export function resolveDeskRecordIdsForTask(
  store: MemoryStore | null | undefined,
  originMsgId: string | null | undefined,
  pendingFromProcess: readonly string[],
): readonly string[] {
  if (pendingFromProcess.length > 0) return pendingFromProcess
  if (store === undefined || store === null) return []
  const key = turnLedgerKeyFromMsgId(originMsgId)
  if (key === null) return []
  return store.getTurnLedger(key) ?? []
}

/** Union desk + task ids for `DSH_WFXM_MEMORY_INJECTED_IDS` de-duplication. */
export function mergeInjectedMemoryRecordIds(
  taskRecordIds: readonly string[],
  deskRecordIds: readonly string[],
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of [...deskRecordIds, ...taskRecordIds]) {
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}
