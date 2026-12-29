/**
 * G5: resolve a pending memory proposal (shared by mem_resolve tool and S1 desk).
 */

import { environmentFactsForAgentRag } from './agent-rag-environment.js'
import type { AgentRagRecordState } from './agent-rag-provider.js'
import { agentRagPreferenceTarget } from './agent-rag-scope.js'
import { MemoryError, normalizeFactValue, normalizePreferenceValue, prepareFact, type FactKind, type PreparedFact } from './facts.js'
import type { MemoryProvider, MemoryRememberInput } from './memory-provider.js'
import type { MemoryProposal } from './proposals.js'
import type { MemoryStore } from './store.js'
import { gateFact, type FactProbe } from './verify.js'

const PREFERENCE_OWNER_MESSAGE =
  'kind=preference is owned by agent-rag (user scope); record it with memory_report_session or remember there. dsh memory_facts accepts environment/convention/decision facts only.'

function assertDshFactKind(kind: FactKind, provider: MemoryProvider['name']): void {
  if (kind === 'preference' && provider === 'agent-rag') {
    throw new MemoryError('invalid-fact', PREFERENCE_OWNER_MESSAGE)
  }
}

/**
 * G5 confirm → agent-rag (docs/36 P0): preferences and project conventions must
 * land in the recall/inject正本. Conventions are filed as `kind=environment` +
 * `scope=project` proposals without probe evidence; on confirm they become
 * agent-rag `kind=convention`. Probe-backed environment facts use
 * agent-rag `kind=environment` + probe `facts` (36 A.4 甲).
 */
function agentRagConfirmWrite(
  fact: PreparedFact,
  providerName: MemoryProvider['name'],
): MemoryRememberInput | null {
  if (providerName !== 'agent-rag') return null
  const title = `${fact.subject}.${fact.predicate}`
  if (fact.kind === 'preference') {
    const { scope, projectId } = agentRagPreferenceTarget({
      scope: fact.scope === 'project' ? 'project' : 'global',
      ...(fact.projectId === null ? {} : { projectId: fact.projectId }),
      subject: fact.subject,
    })
    return {
      scope,
      ...(projectId === null ? {} : { projectId }),
      kind: 'preference',
      title,
      text: fact.value,
      ...(fact.tags.length === 0 ? {} : { tags: fact.tags }),
      ...(fact.confidence === null ? {} : { confidence: fact.confidence }),
    }
  }
  if (
    (fact.kind === 'convention' || fact.kind === 'decision')
    && fact.scope === 'project'
    && fact.projectId !== null
  ) {
    return {
      scope: 'project',
      projectId: fact.projectId,
      kind: fact.kind,
      title,
      text: fact.value,
      ...(fact.tags.length === 0 ? {} : { tags: fact.tags }),
      ...(fact.confidence === null ? {} : { confidence: fact.confidence }),
    }
  }
  const conventionEvidence =
    fact.evidence === null || fact.evidence.probe === 'user-utterance'
  if (
    fact.kind === 'environment'
    && fact.scope === 'project'
    && fact.projectId !== null
    && (fact.predicate === 'convention' || conventionEvidence)
  ) {
    return {
      scope: 'project',
      projectId: fact.projectId,
      kind: 'convention',
      title,
      text: fact.value,
      ...(fact.tags.length === 0 ? {} : { tags: fact.tags }),
      ...(fact.confidence === null ? {} : { confidence: fact.confidence }),
    }
  }
  const probeFacts = environmentFactsForAgentRag(fact)
  if (
    fact.kind === 'environment'
    && fact.scope === 'project'
    && fact.projectId !== null
    && probeFacts !== null
  ) {
    return {
      scope: 'project',
      projectId: fact.projectId,
      kind: 'environment',
      title,
      text: fact.value,
      facts: probeFacts,
      ...(fact.tags.length === 0 ? {} : { tags: fact.tags }),
      ...(fact.confidence === null ? {} : { confidence: fact.confidence }),
    }
  }
  return null
}

function factOf(proposal: MemoryProposal) {
  const { fact } = prepareFact({
    subject: proposal.subject,
    predicate: proposal.predicate,
    value: proposal.value,
    kind: proposal.kind,
    source: proposal.source,
    scope: proposal.scope,
    projectId: proposal.projectId,
    confidence: proposal.confidence,
    evidence: proposal.evidence,
    validFrom: proposal.validFrom,
    tags: proposal.tags,
  })
  return fact
}

export interface MemoryResolveDeps {
  store: MemoryStore
  provider?: MemoryProvider
  probe?: FactProbe
  predicates?: readonly string[]
  /**
   * Tri-state agent-rag presence probe (docs/36 A.6). When provided, reconcile
   * also retires confirmed proposals whose `fact_id` no longer has a corpus
   * record; without it the drift pass is skipped.
   */
  recordState?: (recordId: string) => Promise<AgentRagRecordState>
  now?: () => Date
}

export interface MemoryResolveResult {
  resolved: boolean
  status: string
  factId: string | null
  superseded: boolean
  reason: string
}

export function createMemoryProposalPort(deps: MemoryResolveDeps) {
  return {
    resolve: (input: { proposalId: string; decision: 'confirm' | 'reject' }) => resolveMemoryProposal(
      deps,
      { id: input.proposalId, decision: input.decision },
    ),
  }
}

export async function resolveMemoryProposal(
  deps: MemoryResolveDeps,
  args: { id: string; decision: 'confirm' | 'reject' },
): Promise<MemoryResolveResult> {
  const now = deps.now ?? (() => new Date())
  const provider = deps.provider ?? { name: 'local' as const }
  const providerName = provider.name
  const at = now()
  deps.store.expireProposals(at.toISOString())
  const proposal = deps.store.getProposal(args.id)
  if (proposal === null) {
    throw new MemoryError('not-found', `proposal ${JSON.stringify(args.id)} does not exist`)
  }
  if (proposal.status !== 'pending') {
    return {
      resolved: false,
      status: proposal.status,
      factId: proposal.factId,
      superseded: false,
      reason: `proposal is already ${proposal.status}`,
    }
  }
  if (args.decision === 'reject') {
    deps.store.resolveProposal(proposal.id, 'rejected', { at: at.toISOString() })
    return {
      resolved: true,
      status: 'rejected',
      factId: null,
      superseded: false,
      reason: 'owner declined',
    }
  }

  const fact = factOf(proposal)
  const ragWrite = agentRagConfirmWrite(fact, providerName)
  if (ragWrite !== null && 'remember' in provider && typeof provider.remember === 'function') {
    let writePayload = ragWrite
    if (ragWrite.kind === 'environment') {
      const gate = await gateFact(fact, {
        ...deps.probe === undefined ? {} : { probe: deps.probe },
        ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
      })
      if (gate.decision === 'reject') {
        deps.store.resolveProposal(proposal.id, 'rejected', { at: at.toISOString() })
        return {
          resolved: false,
          status: 'rejected',
          factId: null,
          superseded: false,
          reason: gate.reason,
        }
      }
      const verified = {
        ...fact,
        evidence: fact.evidence === null
          ? null
          : { ...fact.evidence, verification: gate.verification },
      }
      const probeFacts = environmentFactsForAgentRag(verified)
      if (probeFacts === null) {
        deps.store.resolveProposal(proposal.id, 'rejected', { at: at.toISOString() })
        return {
          resolved: false,
          status: 'rejected',
          factId: null,
          superseded: false,
          reason: 'environment proposal missing probe evidence',
        }
      }
      writePayload = { ...ragWrite, facts: probeFacts }
    }
    const stored = await provider.remember(writePayload)
    if (!stored.written) {
      deps.store.resolveProposal(proposal.id, 'rejected', { at: at.toISOString() })
      return {
        resolved: false,
        status: 'rejected',
        factId: null,
        superseded: false,
        reason: stored.reason,
      }
    }
    deps.store.resolveProposal(proposal.id, 'confirmed', {
      ...(stored.recordId === null ? {} : { factId: stored.recordId }),
      at: at.toISOString(),
    })
    deps.store.expireConfirmedProposalsInSlot(
      {
        scope: proposal.scope,
        projectId: proposal.projectId,
        kind: proposal.kind,
        subject: proposal.subject,
        predicate: proposal.predicate,
      },
      proposal.id,
      at.toISOString(),
    )
    return {
      resolved: true,
      status: 'confirmed',
      factId: stored.recordId,
      superseded: false,
      reason: 'stored in agent-rag',
    }
  }
  assertDshFactKind(fact.kind, providerName)
  const gate = await gateFact(fact, {
    ...deps.probe === undefined ? {} : { probe: deps.probe },
    ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
  })
  if (gate.decision === 'reject') {
    deps.store.resolveProposal(proposal.id, 'rejected', { at: at.toISOString() })
    return {
      resolved: false,
      status: 'rejected',
      factId: null,
      superseded: false,
      reason: gate.reason,
    }
  }

  // docs/36 #4: another channel may have written the same fact while this
  // proposal was pending. Reuse the live row instead of creating a duplicate.
  const live = deps.store.liveFacts({
    scope: fact.scope,
    ...(fact.projectId === null ? {} : { projectId: fact.projectId }),
    subject: fact.subject,
    predicate: fact.predicate,
  })
  const normalizeValue = fact.kind === 'preference' ? normalizePreferenceValue : normalizeFactValue
  const existing = live.find((row) => normalizeValue(row.value) === normalizeValue(fact.value))
  if (existing !== undefined) {
    deps.store.resolveProposal(proposal.id, 'confirmed', {
      factId: existing.id,
      at: at.toISOString(),
    })
    deps.store.expireConfirmedProposalsInSlot(
      {
        scope: proposal.scope,
        projectId: proposal.projectId,
        kind: proposal.kind,
        subject: proposal.subject,
        predicate: proposal.predicate,
      },
      proposal.id,
      at.toISOString(),
    )
    return {
      resolved: true,
      status: 'confirmed',
      factId: existing.id,
      superseded: false,
      reason: 'already-live',
    }
  }

  const stored = deps.store.insertFact({
    ...fact,
    evidence: fact.evidence === null
      ? null
      : { ...fact.evidence, verification: gate.verification },
  })
  let superseded = false
  if (proposal.supersedes !== null) {
    const target = deps.store.getFact(proposal.supersedes)
    if (target !== null && target.supersededBy === null) {
      superseded = deps.store.supersedeFact(target.id, stored.id)
    }
  }
  deps.store.resolveProposal(proposal.id, 'confirmed', {
    factId: stored.id,
    at: at.toISOString(),
  })
  if (superseded) {
    deps.store.expireConfirmedProposalsInSlot(
      {
        scope: proposal.scope,
        projectId: proposal.projectId,
        kind: proposal.kind,
        subject: proposal.subject,
        predicate: proposal.predicate,
      },
      proposal.id,
      at.toISOString(),
    )
  }
  return {
    resolved: true,
    status: 'confirmed',
    factId: stored.id,
    superseded,
    reason: gate.reason,
  }
}

export interface AgentRagProposalReconcileResult {
  scanned: number
  fixed: number
  /** Confirmed proposals retired because their corpus record is gone. */
  expired: number
  /** Older same-slot confirmed proposals retired (ledger keeps one per slot). */
  deduped: number
  stillOrphaned: number
  errors: string[]
}

/**
 * docs/36 A.6: keep `memory_proposals` and the agent-rag corpus in step.
 *
 * 1. crash window / historical orphans: confirmed but `fact_id IS NULL` → replay
 *    `remember` and attach the new record id;
 * 2. drift: `fact_id` present but the corpus record is gone (user forgot it or
 *    the corpus was reset) → mark the proposal `expired`. Replaying `remember`
 *    here would resurrect content the user asked to forget, so the ledger gives
 *    way instead. Only a definitive `absent` triggers this; `unknown` (corpus
 *    down / old version) is left for the next cycle.
 */
export async function reconcileAgentRagConfirmedProposals(
  deps: MemoryResolveDeps,
  options?: { limit?: number },
): Promise<AgentRagProposalReconcileResult> {
  const provider = deps.provider
  if (
    provider === undefined
    || provider.name !== 'agent-rag'
    || !('remember' in provider)
    || typeof provider.remember !== 'function'
  ) {
    return { scanned: 0, fixed: 0, expired: 0, deduped: 0, stillOrphaned: 0, errors: [] }
  }
  const now = deps.now ?? (() => new Date())
  const at = now().toISOString()
  const limit = options?.limit ?? 100
  const orphans = deps.store
    .listProposals({ status: 'confirmed', limit })
    .filter((row) => row.factId === null)
  let fixed = 0
  const errors: string[] = []
  for (const proposal of orphans) {
    const fact = factOf(proposal)
    const ragWrite = agentRagConfirmWrite(fact, provider.name)
    if (ragWrite === null) {
      errors.push(`${proposal.id}: not an agent-rag confirm payload`)
      continue
    }
    try {
      let writePayload = ragWrite
      if (ragWrite.kind === 'environment') {
        const gate = await gateFact(fact, {
          ...deps.probe === undefined ? {} : { probe: deps.probe },
          ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
        })
        if (gate.decision === 'reject') {
          errors.push(`${proposal.id}: ${gate.reason}`)
          continue
        }
        const verified = {
          ...fact,
          evidence: fact.evidence === null
            ? null
            : { ...fact.evidence, verification: gate.verification },
        }
        const probeFacts = environmentFactsForAgentRag(verified)
        if (probeFacts === null) {
          errors.push(`${proposal.id}: environment proposal missing probe evidence`)
          continue
        }
        writePayload = { ...ragWrite, facts: probeFacts }
      }
      const stored = await provider.remember(writePayload)
      if (!stored.written || stored.recordId === null) {
        errors.push(`${proposal.id}: ${stored.reason}`)
        continue
      }
      const patched = deps.store.attachConfirmedProposalFactId(proposal.id, stored.recordId)
      if (!patched) {
        errors.push(`${proposal.id}: could not attach fact_id (proposal state changed)`)
        continue
      }
      fixed += 1
    } catch (error) {
      errors.push(`${proposal.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const recordState = deps.recordState
  const drifted = recordState === undefined
    ? []
    : deps.store
      .listProposals({ status: 'confirmed', limit })
      .filter((row) => typeof row.factId === 'string' && row.factId.trim() !== '')
  let expired = 0
  if (recordState !== undefined) {
    for (const proposal of drifted) {
      const factId = (proposal.factId as string).trim()
      try {
        if (await recordState(factId) !== 'absent') continue
        const retired = deps.store.expireConfirmedProposal(proposal.id, at)
        if (!retired) {
          errors.push(`${proposal.id}: could not expire drifted proposal (state changed)`)
          continue
        }
        expired += 1
      } catch (error) {
        errors.push(`${proposal.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  // Ledger slot dedupe: one confirmed proposal per slot, keep the newest.
  // Covers historical accumulation from before confirm-time retirement.
  let deduped = 0
  const confirmedRows = deps.store.listProposals({ status: 'confirmed', limit: 500 })
  const slots = new Map<string, typeof confirmedRows>()
  for (const row of confirmedRows) {
    const key = [row.scope, row.projectId ?? '', row.kind, row.subject, row.predicate].join('\u0000')
    const bucket = slots.get(key) ?? []
    bucket.push(row)
    slots.set(key, bucket)
  }
  for (const bucket of slots.values()) {
    if (bucket.length < 2) continue
    const newest = [...bucket].sort((left, right) => {
      const leftAt = Date.parse(left.resolvedAt ?? left.createdAt)
      const rightAt = Date.parse(right.resolvedAt ?? right.createdAt)
      return (Number.isNaN(rightAt) ? 0 : rightAt) - (Number.isNaN(leftAt) ? 0 : leftAt)
        || right.createdAt.localeCompare(left.createdAt)
    })[0]!
    deduped += deps.store.expireConfirmedProposalsInSlot(
      {
        scope: newest.scope,
        projectId: newest.projectId,
        kind: newest.kind,
        subject: newest.subject,
        predicate: newest.predicate,
      },
      newest.id,
      at,
    )
  }
  return {
    scanned: orphans.length + drifted.length,
    fixed,
    expired,
    deduped,
    stillOrphaned: orphans.length - fixed,
    errors,
  }
}

/** docs/36 A.6: patrol / digest line for G5 reconcile (read-only summary). */
export function formatAgentRagProposalReconcile(
  result: AgentRagProposalReconcileResult,
): string | null {
  const lines: string[] = []
  if (result.fixed > 0) {
    lines.push(`G5 对账：已补写 ${result.fixed} 条 confirmed 提案到 agent-rag`)
  }
  const failed = result.stillOrphaned
  if (failed > 0) {
    lines.push(`G5 对账：仍有 ${failed} 条 confirmed 未绑定 fact_id（已重试 remember，需人工查日志）`)
  }
  if (result.expired > 0) {
    lines.push(`G5 对账：${result.expired} 条 confirmed 的 fact_id 已不在 agent-rag，已标 expired（尊重遗忘，不再计入漂移）`)
  }
  if (result.deduped > 0) {
    lines.push(`G5 对账：${result.deduped} 条同槽旧 confirmed 提案已标 expired（每槽保留最新一条）`)
  }
  if (result.errors.length > 0) {
    const preview = result.errors.slice(0, 2).join('; ')
    const more = result.errors.length > 2 ? ` 等 ${result.errors.length} 条` : ''
    lines.push(`G5 对账错误：${preview}${more}`)
  }
  return lines.length === 0 ? null : lines.join('\n')
}
