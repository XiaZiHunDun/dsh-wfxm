/**
 * G5: resolve a pending memory proposal (shared by mem_resolve tool and S1 desk).
 */

import { environmentFactsForAgentRag } from './agent-rag-environment.js'
import { agentRagPreferenceTarget } from './agent-rag-scope.js'
import { MemoryError, prepareFact, type FactKind, type PreparedFact } from './facts.js'
import type { MemoryProvider, MemoryRememberInput } from './memory-provider.js'
import type { MemoryProposal } from './proposals.js'
import type { MemoryStore } from './store.js'
import { gateFact, type FactProbe } from './verify.js'

const PREFERENCE_OWNER_MESSAGE =
  'kind=preference is owned by agent-rag (user scope); record it with memory_report_session or remember there. dsh memory_facts accepts environment facts only.'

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
  })
  return fact
}

export interface MemoryResolveDeps {
  store: MemoryStore
  provider?: MemoryProvider
  probe?: FactProbe
  predicates?: readonly string[]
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
  stillOrphaned: number
  errors: string[]
}

/**
 * docs/36 A.6: retry agent-rag writes for proposals already marked confirmed
 * but missing `fact_id` (crash window or historical drift).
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
    return { scanned: 0, fixed: 0, stillOrphaned: 0, errors: [] }
  }
  const now = deps.now ?? (() => new Date())
  const at = now().toISOString()
  const orphans = deps.store
    .listProposals({ status: 'confirmed', limit: options?.limit ?? 100 })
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
  return {
    scanned: orphans.length,
    fixed,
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
  if (result.errors.length > 0) {
    const preview = result.errors.slice(0, 2).join('; ')
    const more = result.errors.length > 2 ? ` 等 ${result.errors.length} 条` : ''
    lines.push(`G5 对账错误：${preview}${more}`)
  }
  return lines.length === 0 ? null : lines.join('\n')
}
