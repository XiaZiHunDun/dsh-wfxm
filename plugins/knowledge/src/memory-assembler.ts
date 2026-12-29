/**
 * MemoryAssembler hooks (docs/36 §4.1) — embedded ButlerView / TaskView (phase 2 incremental).
 */

import type {
  DeskMemoryReadPort,
  DeskMemoryReadSearchOptions,
  DeskMemoryView,
  MemoryContextBlock,
  MemoryProvider,
} from './memory-provider.js'
import type { MemoryStore } from './store.js'
import {
  mergeInjectedMemoryRecordIds,
  setPendingDeskMemoryRecordIds,
} from './memory-turn-ledger.js'

export interface WrapMemoryReadPortOptions {
  persistTurnLedger?: MemoryStore
}

export function wrapMemoryReadPortWithLedger(
  port: DeskMemoryReadPort,
  options?: WrapMemoryReadPortOptions,
): DeskMemoryReadPort {
  return {
    search(query, projectId, searchOptions?) {
      const run = async () => {
        const views = await Promise.resolve(port.search(query, projectId, searchOptions))
        const ids = views
          .map((view) => view.recordId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
        setPendingDeskMemoryRecordIds(ids)
        const ledgerKey = searchOptions?.ledgerKey?.trim() ?? ''
        if (ledgerKey !== '' && options?.persistTurnLedger !== undefined) {
          options.persistTurnLedger.upsertTurnLedger(ledgerKey, ids, new Date().toISOString())
        }
        return views
      }
      return run()
    },
  }
}

export interface AssembleButlerInput {
  query: string
  projectId: string | null
}

export async function assembleButlerMemoryView(
  port: DeskMemoryReadPort,
  input: AssembleButlerInput,
): Promise<{ views: readonly DeskMemoryView[]; recordIds: string[] }> {
  const views = await Promise.resolve(port.search(input.query, input.projectId))
  const recordIds = views
    .map((view) => view.recordId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  return { views, recordIds }
}

export interface AssembleTaskInput {
  goal: string
  projectId: string | null
  maxChars?: number
  omitRecordIds?: readonly string[]
}

/** TaskMemoryView: goal recall with optional desk-turn omissions (§4.3). */
export async function assembleTaskMemoryView(
  provider: MemoryProvider,
  input: AssembleTaskInput,
): Promise<MemoryContextBlock> {
  return provider.context({
    goal: input.goal,
    projectId: input.projectId,
    ...input.maxChars === undefined ? {} : { maxChars: input.maxChars },
    ...input.omitRecordIds === undefined || input.omitRecordIds.length === 0
      ? {}
      : { omitRecordIds: input.omitRecordIds },
  })
}

/**
 * AR13 task-side wording (2026-12-29): keep one canonical phrase across the
 * butler prompt, task memory zone and user-facing reply, so an outage is
 * never rendered as "this owner has no memory".
 */
export const TASK_MEMORY_UNAVAILABLE_LINE =
  '记忆事实：（长期记忆服务当前不可用，本次未读取；请勿假设已知记忆，需要记忆时说明服务不可用）'
export const TASK_NO_MEMORY_LINE = '记忆事实：（本次无长期记忆）'

/** Merge task block record ids with the butler ledger for executor env injection. */
export function finalizeTaskMemoryContext(
  block: MemoryContextBlock,
  deskRecordIds: readonly string[],
): { text: string; recordIds: string[] } | null {
  if (block.text !== null) {
    return {
      text: block.text,
      recordIds: mergeInjectedMemoryRecordIds(block.recordIds, deskRecordIds),
    }
  }
  const degraded = typeof block.degradedReason === 'string' && block.degradedReason.trim() !== ''
  return {
    text: degraded ? TASK_MEMORY_UNAVAILABLE_LINE : TASK_NO_MEMORY_LINE,
    recordIds: [],
  }
}

export type { DeskMemoryView }
