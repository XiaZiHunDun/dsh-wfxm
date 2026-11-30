/**
 * agent-rag backend (Slice BR): the same `MemoryProvider` over the existing
 * HTTP contract (docs/15 §17.2). No new protocol — only `/v1/context`,
 * `/v1/recall`, `/v1/remember` and `/v1/feedback`.
 *
 * Failures throw; the caller decides whether a task may continue without memory
 * (the executor treats a recall failure as non-fatal, the tools report it).
 */

import type {
  AgentRagMemoryConfig,
  MemoryContextBlock,
  MemoryFeedbackInput,
  MemoryFeedbackResult,
  MemoryHit,
  MemoryProvider,
  MemoryRecallInput,
  MemoryRememberInput,
  MemoryRememberResult,
} from './memory-provider.js'

interface AgentRagRecord {
  id?: unknown
  scope?: unknown
  kind?: unknown
  title?: unknown
  text?: unknown
}

interface AgentRagHit {
  record?: AgentRagRecord
}

const FEEDBACK_ACTION = {
  adopted: 'adopted',
  corrected: 'corrected',
  ignored: 'ignored',
} as const

function asRecord(value: unknown): AgentRagRecord | null {
  return typeof value === 'object' && value !== null ? value as AgentRagRecord : null
}

function hitOf(value: unknown): MemoryHit | null {
  const hit = value as AgentRagHit | null
  const record = asRecord(hit?.record)
  if (record === null || typeof record.id !== 'string' || record.id === '') return null
  return {
    id: record.id,
    scope: record.scope === 'project' ? 'project' : 'user',
    kind: typeof record.kind === 'string' ? record.kind : 'note',
    title: typeof record.title === 'string' ? record.title : '',
    text: typeof record.text === 'string' ? record.text : '',
  }
}

function hitsOf(value: unknown): MemoryHit[] {
  if (!Array.isArray(value)) return []
  return value.map(hitOf).filter((hit): hit is MemoryHit => hit !== null)
}

export function createAgentRagProvider(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
): MemoryProvider {
  async function call(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetchImpl(`${config.url}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify({ ownerId: config.owner, ...body }),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`agent-rag ${path} failed: HTTP ${response.status}`)
    }
    const payload = (await response.json()) as unknown
    return typeof payload === 'object' && payload !== null
      ? payload as Record<string, unknown>
      : {}
  }

  return {
    name: 'agent-rag',

    async context(input = {}): Promise<MemoryContextBlock> {
      const payload = await call('/v1/context', {
        ...input.goal === undefined || input.goal.trim() === '' ? {} : { goal: input.goal },
        ...input.projectId === null || input.projectId === undefined
          ? {}
          : { projectId: input.projectId },
        maxChars: input.maxChars ?? config.maxChars,
      })
      const text = typeof payload.text === 'string' && payload.text.trim() !== ''
        ? payload.text.trim()
        : null
      const recordIds = [
        ...hitsOf(payload.userHits),
        ...hitsOf(payload.projectHits),
      ].map((hit) => hit.id)
      return { text, recordIds }
    },

    async recall(input: MemoryRecallInput): Promise<MemoryHit[]> {
      const payload = await call('/v1/recall', {
        text: input.text,
        ...input.projectId === null || input.projectId === undefined
          ? {}
          : { projectId: input.projectId },
        ...input.limit === undefined ? {} : { limit: input.limit },
      })
      return hitsOf(payload.hits)
    },

    async remember(input: MemoryRememberInput): Promise<MemoryRememberResult> {
      const payload = await call('/v1/remember', {
        scope: input.scope,
        ...input.projectId === null || input.projectId === undefined
          ? {}
          : { projectId: input.projectId },
        kind: input.kind,
        title: input.title,
        text: input.text,
        ...input.tags === undefined ? {} : { tags: input.tags },
        ...input.supersedes === undefined ? {} : { supersedes: input.supersedes },
        ...input.confidence === undefined ? {} : { confidence: input.confidence },
      })
      const record = asRecord(payload.record)
      const recordId = record !== null && typeof record.id === 'string' ? record.id : null
      return { written: recordId !== null, recordId, reason: 'stored in agent-rag' }
    },

    async feedback(input: MemoryFeedbackInput): Promise<MemoryFeedbackResult> {
      if (input.recordIds.length === 0) {
        return { accepted: 0, reason: 'no record ids' }
      }
      let accepted = 0
      let duplicates = 0
      for (const recordId of input.recordIds) {
        const payload = await call('/v1/feedback', {
          recordId,
          surface: 'inject',
          action: FEEDBACK_ACTION[input.action],
          ...input.query === undefined ? {} : { query: input.query },
          ...input.note === undefined ? {} : { reason: input.note },
        })
        if (typeof payload.accepted === 'number') accepted += payload.accepted
        if (typeof payload.duplicates === 'number') duplicates += payload.duplicates
      }
      return {
        accepted,
        reason: duplicates > 0 ? `${duplicates} duplicate signal(s) ignored` : 'feedback recorded',
      }
    },
  }
}
