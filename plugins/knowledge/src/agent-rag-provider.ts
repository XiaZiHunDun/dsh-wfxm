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
  MemoryCompactInput,
  MemoryCompactResult,
  MemoryContextBlock,
  MemoryExpireInput,
  MemoryExpireResult,
  MemoryFeedbackInput,
  MemoryFeedbackResult,
  MemoryForgetInput,
  MemoryForgetResult,
  MemoryForgottenInput,
  MemoryForgottenItem,
  MemoryForgottenResult,
  MemoryHit,
  MemoryProvider,
  MemoryProviderHealth,
  MemoryButlerAssembleResult,
  MemoryButlerSlice,
  MemoryRecallInput,
  MemoryRememberInput,
  MemoryRememberResult,
  MemoryRestoreInput,
  MemoryRestoreResult,
} from './memory-provider.js'

interface AgentRagRecord {
  id?: unknown
  scope?: unknown
  kind?: unknown
  title?: unknown
  text?: unknown
  validTo?: unknown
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
    ...(typeof record.validTo === 'string' && record.validTo !== ''
      ? { validTo: record.validTo }
      : {}),
  }
}

function hitsOf(value: unknown): MemoryHit[] {
  if (!Array.isArray(value)) return []
  return value.map(hitOf).filter((hit): hit is MemoryHit => hit !== null)
}

function forgottenItemsOf(value: unknown): MemoryForgottenItem[] {
  if (!Array.isArray(value)) return []
  const items: MemoryForgottenItem[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.id !== 'string' || rec.id === '') continue
    items.push({
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : '',
      reason: typeof rec.reason === 'string' ? rec.reason : '',
    })
  }
  return items
}

function stringListOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item !== '')
}

/** GET /v1/history — non-empty chain means the record id is known to agent-rag. */
export interface AgentRagSlotConflictSummary {
  scanned: number
  groupCount: number
  samples: string[]
}

/** GET /v1/audit/conflicts — multiple active records on same kind+title+scope. */
export async function fetchAgentRagSlotConflicts(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<AgentRagSlotConflictSummary> {
  try {
    const search = new URLSearchParams({ ownerId: config.owner, limit: '20' })
    const response = await fetchImpl(`${config.url}/v1/audit/conflicts?${search.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) {
      return { scanned: 0, groupCount: 0, samples: [] }
    }
    const payload = (await response.json()) as {
      scanned?: unknown
      groups?: Array<{ kind?: unknown; title?: unknown; recordIds?: unknown }>
    }
    const groups = Array.isArray(payload.groups) ? payload.groups : []
    const samples = groups.slice(0, 3).map((group) => {
      const kind = typeof group.kind === 'string' ? group.kind : '?'
      const title = typeof group.title === 'string' ? group.title : '?'
      const count = Array.isArray(group.recordIds) ? group.recordIds.length : 0
      return `${kind}:${title} (${count} ids)`
    })
    return {
      scanned: typeof payload.scanned === 'number' ? payload.scanned : 0,
      groupCount: groups.length,
      samples,
    }
  } catch {
    return { scanned: 0, groupCount: 0, samples: [] }
  }
}

export interface AgentRagAuditCounts {
  conflict: number
  expired: number
  'no-source': number
  orphan: number
  stale: number
}

export interface AgentRagAuditSummary {
  status: 'ok' | 'warn'
  scanned: number
  findings: number
  counts: AgentRagAuditCounts
  samples: string[]
}

/** POST /v1/audit/run — O2 five-class audit over the agent-rag corpus (read-only). */
export async function fetchAgentRagAuditRun(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<AgentRagAuditSummary | null> {
  try {
    const response = await fetchImpl(`${config.url}/v1/audit/run`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ownerId: config.owner }),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) return null
    const payload = (await response.json()) as {
      status?: unknown
      scanned?: unknown
      counts?: Record<string, unknown>
      findings?: Array<{ check?: unknown; title?: unknown; recordId?: unknown }>
    }
    if (typeof payload.status !== 'string' || typeof payload.counts !== 'object' || payload.counts === null) {
      return null
    }
    const rawCounts = payload.counts as Record<string, unknown>
    const count = (key: string): number => {
      const value = rawCounts[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }
    const findings = Array.isArray(payload.findings) ? payload.findings : []
    const samples = findings.slice(0, 3).map((finding) => {
      const check = typeof finding.check === 'string' ? finding.check : '?'
      const title = typeof finding.title === 'string' && finding.title !== ''
        ? finding.title
        : typeof finding.recordId === 'string' ? finding.recordId.slice(0, 8) : '?'
      return `${check}:${title}`
    })
    return {
      status: payload.status === 'warn' ? 'warn' : 'ok',
      scanned: typeof payload.scanned === 'number' ? payload.scanned : 0,
      findings: findings.length,
      counts: {
        conflict: count('conflict'),
        expired: count('expired'),
        'no-source': count('no-source'),
        orphan: count('orphan'),
        stale: count('stale'),
      },
      samples,
    }
  } catch {
    return null
  }
}

/**
 * Tri-state presence probe. `unknown` means the corpus could not answer
 * (non-2xx, bad payload, timeout) — callers must not treat it as "record gone".
 */
export type AgentRagRecordState = 'exists' | 'absent' | 'unknown'

export function createAgentRagRecordStateProbe(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
): (recordId: string) => Promise<AgentRagRecordState> {
  return async (recordId: string) => {
    const trimmed = recordId.trim()
    if (trimmed === '') return 'absent'
    try {
      const search = new URLSearchParams({ ownerId: config.owner, id: trimmed })
      const response = await fetchImpl(`${config.url}/v1/history?${search.toString()}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${config.token}` },
        signal: AbortSignal.timeout(config.timeoutMs),
      })
      if (!response.ok) return 'unknown'
      const payload = (await response.json()) as unknown
      if (typeof payload !== 'object' || payload === null) return 'unknown'
      const history = (payload as { history?: unknown }).history
      if (!Array.isArray(history)) return 'unknown'
      return history.length > 0 ? 'exists' : 'absent'
    } catch {
      return 'unknown'
    }
  }
}

export type ProjectIdResolver = (projectId: string) => Promise<string> | string

export function createAgentRagProvider(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
  options: { resolveProjectId?: ProjectIdResolver } = {},
): MemoryProvider {
  const projectIdCache = new Map<string, Promise<string>>()
  /**
   * docs/15 §17.13: agent-rag identifies projects by its own `prj_` id, while
   * dsh callers pass the dsh project UUID. Resolve once (cache) and fall back
   * to the original id when the registry lookup fails, so memory stays usable.
   */
  async function mapProjectId(projectId: string | null | undefined): Promise<string | null | undefined> {
    if (projectId === null || projectId === undefined || projectId === '') return projectId
    if (options.resolveProjectId === undefined) return projectId
    let pending = projectIdCache.get(projectId)
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => options.resolveProjectId!(projectId))
        .then(
          (resolved) => resolved.trim() === '' ? projectId : resolved.trim(),
          () => projectId,
        )
      projectIdCache.set(projectId, pending)
    }
    return pending
  }
  async function call(
    path: string,
    body: Record<string, unknown>,
    options: { injectOwner?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    // /v1/forget with id|source rejects ownerId (mutually exclusive). Default
    // paths still inject the configured owner so callers stay concise.
    const injectOwner = options.injectOwner !== false
    const response = await fetchImpl(`${config.url}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(injectOwner ? { ownerId: config.owner, ...body } : body),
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

  async function callGet(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const search = new URLSearchParams({ ownerId: config.owner, ...params })
    const response = await fetchImpl(`${config.url}${path}?${search.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${config.token}` },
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
      try {
        const projectId = await mapProjectId(input.projectId)
        const excludeRecordIds = (input.omitRecordIds ?? [])
          .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        const payload = await call('/v1/context', {
          ...input.goal === undefined || input.goal.trim() === '' ? {} : { goal: input.goal },
          ...projectId === null || projectId === undefined
            ? {}
            : { projectId },
          maxChars: input.maxChars ?? config.maxChars,
          ...excludeRecordIds.length === 0 ? {} : { excludeRecordIds },
        })
        const text = typeof payload.text === 'string' && payload.text.trim() !== ''
          ? payload.text.trim()
          : null
        const recordIds = [
          ...hitsOf(payload.userHits),
          ...hitsOf(payload.projectHits),
        ].map((hit) => hit.id)
        return { text, recordIds, degradedReason: null }
      } catch (error) {
        // docs/25 D-4: an unavailable provider is reported, not rendered as
        // "this owner has no memory".
        return {
          text: null,
          recordIds: [],
          degradedReason: `memory provider agent-rag unavailable: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },

    async recall(input: MemoryRecallInput): Promise<MemoryHit[]> {
      const projectId = await mapProjectId(input.projectId)
      const payload = await call('/v1/recall', {
        text: input.text,
        rankBy: 'feedback',
        ...projectId === null || projectId === undefined
          ? {}
          : { projectId },
        ...input.limit === undefined ? {} : { limit: input.limit },
      })
      return hitsOf(payload.hits)
    },

    async assembleButler(input): Promise<MemoryButlerAssembleResult> {
      const limits: Record<string, number> = {}
      if (input.maxChars !== undefined) limits.maxChars = input.maxChars
      if (input.maxRecords !== undefined) limits.maxRecords = input.maxRecords
      const projectId = await mapProjectId(input.projectId)
      const payload = await call('/v1/assemble/butler', {
        ...projectId === null || projectId === undefined || projectId === ''
          ? {}
          : { projectId },
        query: input.query,
        ...Object.keys(limits).length === 0 ? {} : { limits },
      })
      const rawSlices = Array.isArray(payload.slices) ? payload.slices : []
      const slices: MemoryButlerSlice[] = []
      for (const raw of rawSlices) {
        if (typeof raw !== 'object' || raw === null) continue
        const item = raw as Record<string, unknown>
        if (typeof item.recordId !== 'string' || item.recordId === '') continue
        slices.push({
          recordId: item.recordId,
          kind: typeof item.kind === 'string' ? item.kind : 'note',
          scope: item.scope === 'project' ? 'project' : 'user',
          title: typeof item.title === 'string' ? item.title : '',
          text: typeof item.text === 'string' ? item.text : '',
        })
      }
      return { slices, degraded: payload.degraded === true }
    },

    async remember(input: MemoryRememberInput): Promise<MemoryRememberResult> {
      const explicitSupersedes = input.supersedes ?? []
      const projectId = await mapProjectId(input.projectId)
      const projectScope = input.scope === 'project'
        && projectId !== null
        && projectId !== undefined
      let slotIds: string[] = []
      if (explicitSupersedes.length === 0) {
        // docs/36 §3.5: one active record per slot. Recall the scope without a
        // lexical query and filter to the same kind+title so repeated writes
        // revise the existing record (supersede chain) instead of duplicating.
        try {
          const payload = await call('/v1/recall', {
            text: '',
            ...projectScope ? { projectId } : {},
            kinds: [input.kind],
            limit: 50,
          })
          const title = input.title.trim().toLowerCase()
          slotIds = hitsOf(payload.hits)
            .filter((hit) => hit.scope === input.scope
              && hit.kind === input.kind
              && hit.title.trim().toLowerCase() === title)
            .map((hit) => hit.id)
        } catch {
          // Best-effort: a failed lookup must not block the write.
          slotIds = []
        }
      }
      if (explicitSupersedes.length === 0 && slotIds.length === 1) {
        const payload = await call('/v1/revise', {
          id: slotIds[0],
          ...projectScope ? { projectId } : {},
          patch: {
            text: input.text,
            ...input.facts === undefined ? {} : { facts: input.facts },
            ...input.tags === undefined ? {} : { tags: input.tags },
            ...input.confidence === undefined ? {} : { confidence: input.confidence },
            ...input.validTo === undefined ? {} : { validTo: input.validTo },
          },
        })
        const record = asRecord(payload.record)
        const recordId = record !== null && typeof record.id === 'string' ? record.id : null
        return {
          written: recordId !== null,
          recordId,
          reason: 'revised existing slot record in agent-rag',
        }
      }
      const supersedes = [
        ...explicitSupersedes,
        ...slotIds.filter((id) => !explicitSupersedes.includes(id)),
      ]
      const payload = await call('/v1/remember', {
        scope: input.scope,
        ...projectId === null || projectId === undefined
          ? {}
          : { projectId },
        kind: input.kind,
        title: input.title,
        text: input.text,
        ...input.facts === undefined ? {} : { facts: input.facts },
        ...input.tags === undefined ? {} : { tags: input.tags },
        ...supersedes.length === 0 ? {} : { supersedes },
        ...input.confidence === undefined ? {} : { confidence: input.confidence },
        ...input.validTo === undefined ? {} : { validTo: input.validTo },
      })
      const record = asRecord(payload.record)
      const recordId = record !== null && typeof record.id === 'string' ? record.id : null
      return { written: recordId !== null, recordId, reason: 'stored in agent-rag' }
    },

    async health(): Promise<MemoryProviderHealth> {
      try {
        const response = await fetchImpl(`${config.url}/health`, {
          method: 'GET',
          headers: { authorization: `Bearer ${config.token}` },
          signal: AbortSignal.timeout(config.timeoutMs),
        })
        if (!response.ok) {
          return { provider: 'agent-rag', ok: false, reason: `HTTP ${response.status}`, degraded: true }
        }
        return { provider: 'agent-rag', ok: true, reason: 'reachable', degraded: false }
      } catch (error) {
        return {
          provider: 'agent-rag',
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
          degraded: true,
        }
      }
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

    async listForgotten(input: MemoryForgottenInput = {}): Promise<MemoryForgottenResult> {
      const params: Record<string, string> = {}
      const projectId = await mapProjectId(input.projectId)
      if (projectId !== null && projectId !== undefined && projectId !== '') {
        params.projectId = projectId
      }
      if (input.limit !== undefined) params.limit = String(input.limit)
      const payload = await callGet('/v1/forgotten', params)
      const items = forgottenItemsOf(payload.forgotten ?? payload.items)
      return { supported: true, items, reason: `${items.length} forgotten record(s)` }
    },

    async restore(input: MemoryRestoreInput): Promise<MemoryRestoreResult> {
      if (input.ids.length === 0) {
        return { supported: true, restored: [], reason: 'no record ids' }
      }
      const projectId = await mapProjectId(input.projectId)
      const payload = await call('/v1/restore', {
        ids: input.ids,
        ...projectId === null || projectId === undefined
          ? {}
          : { projectId },
        ...input.now === undefined ? {} : { now: input.now },
      })
      const restored = stringListOf(payload.restored)
      return { supported: true, restored, reason: `restored ${restored.length} record(s)` }
    },

    async expire(input: MemoryExpireInput = {}): Promise<MemoryExpireResult> {
      const projectId = await mapProjectId(input.projectId)
      const payload = await call('/v1/expire', {
        ...projectId === null || projectId === undefined
          ? {}
          : { projectId },
        ...input.ttlDays === undefined ? {} : { ttlDays: input.ttlDays },
        ...input.now === undefined ? {} : { now: input.now },
      })
      const forgotten = forgottenItemsOf(payload.forgotten)
      return { supported: true, forgotten, reason: `archived ${forgotten.length} expired record(s)` }
    },

    async compact(input: MemoryCompactInput = {}): Promise<MemoryCompactResult> {
      const projectId = await mapProjectId(input.projectId)
      const payload = await call('/v1/compact', {
        ...projectId === null || projectId === undefined
          ? {}
          : { projectId },
        ...input.maxChars === undefined ? {} : { maxChars: input.maxChars },
        ...input.apply === undefined ? {} : { apply: input.apply },
      })
      const summary = typeof payload.summary === 'string' ? payload.summary : ''
      const total = typeof payload.total === 'number' ? payload.total : 0
      const kept = typeof payload.kept === 'number' ? payload.kept : 0
      const dropped = typeof payload.dropped === 'number' ? payload.dropped : 0
      const applied = payload.applied === true
      const supersededIds = stringListOf(payload.supersededIds)
      return {
        supported: true,
        summary,
        total,
        kept,
        dropped,
        applied,
        supersededIds,
        reason: applied
          ? `compacted and superseded ${supersededIds.length} record(s)`
          : `compaction preview: kept ${kept}/${total}, dropped ${dropped}`,
      }
    },

    async forget(input: MemoryForgetInput): Promise<MemoryForgetResult> {
      const id = input.id?.trim() || undefined
      const source = input.source?.trim() || undefined
      if (id !== undefined && source !== undefined) {
        throw new Error('mem_forget: id and source are mutually exclusive')
      }
      if (id === undefined && source === undefined) {
        // Scope wipe keeps the configured owner; projectId is optional.
        const projectId = await mapProjectId(input.projectId)
        const payload = await call('/v1/forget', {
          confirm: true,
          ...projectId === null || projectId === undefined
            ? {}
            : { projectId },
        })
        const deleted = typeof payload.deleted === 'number' ? payload.deleted : 0
        return { supported: true, deleted, reason: `deleted ${deleted} record(s) in scope` }
      }
      // id/source must not carry ownerId — agent-rag rejects the mix.
      const payload = await call('/v1/forget', {
        confirm: true,
        ...id === undefined ? {} : { id },
        ...source === undefined ? {} : { source },
      }, { injectOwner: false })
      const deleted = typeof payload.deleted === 'number' ? payload.deleted : 0
      return {
        supported: true,
        deleted,
        reason: deleted === 0
          ? 'no matching record to forget'
          : `deleted ${deleted} record(s)`,
      }
    },
  }
}
