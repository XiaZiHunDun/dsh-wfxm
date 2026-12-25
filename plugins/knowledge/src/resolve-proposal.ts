/**
 * G5: resolve a pending memory proposal (shared by mem_resolve tool and S1 desk).
 */

import { agentRagPreferenceTarget } from './agent-rag-scope.js'
import { MemoryError, prepareFact, type FactKind } from './facts.js'
import type { MemoryProvider } from './memory-provider.js'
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
  if (fact.kind === 'preference' && providerName === 'agent-rag' && provider.remember != null) {
    const { scope, projectId } = agentRagPreferenceTarget({
      scope: fact.scope === 'project' ? 'project' : 'global',
      ...(fact.projectId === null ? {} : { projectId: fact.projectId }),
      subject: fact.subject,
    })
    const stored = await provider.remember({
      scope,
      ...(projectId === null ? {} : { projectId }),
      kind: 'preference',
      title: `${fact.subject}.${fact.predicate}`,
      text: fact.value,
      ...(fact.confidence === null ? {} : { confidence: fact.confidence }),
    })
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
