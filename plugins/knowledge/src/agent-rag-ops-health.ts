/**
 * O2 extension when agent-rag is the preference/convention corpus (docs/36 B.1 #13 P1).
 * Read-only: local split-corpus drift + confirmed proposal fact_id presence.
 */

import {
  fetchAgentRagAuditRun,
  fetchAgentRagSlotConflicts,
  type AgentRagAuditSummary,
  type AgentRagRecordState,
} from './agent-rag-provider.js'
import type { AgentRagMemoryConfig } from './memory-provider.js'
import type { MemoryStore } from './store.js'

export interface AgentRagOpsHealthReport {
  checkedAt: string
  /** Live `memory_facts` rows that should not stay when provider=agent-rag. */
  localSplitCount: number
  localSplitSample: string[]
  /** Confirmed proposals whose fact_id has no agent-rag history chain. */
  proposalDriftCount: number
  proposalDriftSample: string[]
}

export interface AgentRagOpsHealthOptions {
  store: MemoryStore
  /**
   * Tri-state probe: only `absent` counts as drift. `unknown` (corpus down or
   * old version without `/v1/history`) must not raise drift alarms.
   */
  recordState: (recordId: string) => Promise<AgentRagRecordState>
  proposalDriftLimit?: number
  now?: Date
}

export async function checkAgentRagOpsHealth(
  options: AgentRagOpsHealthOptions,
): Promise<AgentRagOpsHealthReport> {
  const now = options.now ?? new Date()
  const driftLimit = options.proposalDriftLimit ?? 50
  const splitFacts = options.store.liveFacts().filter((fact) => fact.kind === 'preference')
  const localSplitSample = splitFacts
    .slice(0, 3)
    .map((fact) => `${fact.kind}:${fact.id.slice(0, 8)}`)

  const confirmed = options.store
    .listProposals({ status: 'confirmed', limit: 500 })
    .filter((row) => typeof row.factId === 'string' && row.factId.trim() !== '')
  const driftSample: string[] = []
  let proposalDriftCount = 0
  for (const row of confirmed.slice(0, driftLimit)) {
    const factId = row.factId as string
    const state = await options.recordState(factId)
    if (state !== 'absent') continue
    proposalDriftCount += 1
    if (driftSample.length < 3) {
      driftSample.push(`${row.id.slice(0, 8)}→${factId.slice(0, 8)}`)
    }
  }

  return {
    checkedAt: now.toISOString(),
    localSplitCount: splitFacts.length,
    localSplitSample,
    proposalDriftCount,
    proposalDriftSample: driftSample,
  }
}

export interface AgentRagCorpusHealthSnapshot {
  localPreferenceSplit: number
  proposalDrift: number
  confirmedWithoutFactId: number
  activeSlotConflictGroups: number
  localSplitSample: readonly string[]
  proposalDriftSample: readonly string[]
  orphanProposalIds: readonly string[]
  conflictSamples: readonly string[]
  audit: AgentRagAuditSummary | null
}

export interface SnapshotAgentRagCorpusOptions extends AgentRagOpsHealthOptions {
  orphanProposalLimit?: number
  agentRag?: AgentRagMemoryConfig | null
  fetchImpl?: typeof fetch
}

export async function snapshotAgentRagCorpusHealth(
  options: SnapshotAgentRagCorpusOptions,
): Promise<AgentRagCorpusHealthSnapshot> {
  const ops = await checkAgentRagOpsHealth(options)
  const orphanLimit = options.orphanProposalLimit ?? 20
  const orphanProposalIds = options.store
    .listProposals({ status: 'confirmed', limit: orphanLimit })
    .filter((row) => row.factId === null)
    .map((row) => row.id)
  let activeSlotConflictGroups = 0
  let conflictSamples: readonly string[] = []
  let audit: AgentRagAuditSummary | null = null
  if (options.agentRag !== undefined && options.agentRag !== null) {
    const conflicts = await fetchAgentRagSlotConflicts(options.agentRag, options.fetchImpl)
    activeSlotConflictGroups = conflicts.groupCount
    conflictSamples = conflicts.samples
    audit = await fetchAgentRagAuditRun(options.agentRag, options.fetchImpl)
  }
  return {
    localPreferenceSplit: ops.localSplitCount,
    proposalDrift: ops.proposalDriftCount,
    confirmedWithoutFactId: orphanProposalIds.length,
    activeSlotConflictGroups,
    localSplitSample: ops.localSplitSample,
    proposalDriftSample: ops.proposalDriftSample,
    orphanProposalIds,
    conflictSamples,
    audit,
  }
}

export function formatAgentRagCorpusSnapshot(snapshot: AgentRagCorpusHealthSnapshot): string {
  const lines: string[] = []
  if (snapshot.localPreferenceSplit > 0) {
    const sample = snapshot.localSplitSample.length === 0
      ? ''
      : ` (${snapshot.localSplitSample.join(', ')})`
    lines.push(`agent-rag corpus: ${snapshot.localPreferenceSplit} live local preference(s)${sample}`)
  }
  if (snapshot.confirmedWithoutFactId > 0) {
    const sample = snapshot.orphanProposalIds.length === 0
      ? ''
      : ` ids ${snapshot.orphanProposalIds.slice(0, 3).join(', ')}`
    lines.push(`G5: ${snapshot.confirmedWithoutFactId} confirmed proposal(s) without fact_id${sample}`)
  }
  if (snapshot.proposalDrift > 0) {
    const sample = snapshot.proposalDriftSample.length === 0
      ? ''
      : ` (${snapshot.proposalDriftSample.join(', ')})`
    lines.push(`G5: ${snapshot.proposalDrift} fact_id(s) missing in agent-rag${sample}`)
  }
  if (snapshot.activeSlotConflictGroups > 0) {
    const sample = snapshot.conflictSamples.length === 0
      ? ''
      : ` (${snapshot.conflictSamples.join(', ')})`
    lines.push(`agent-rag O2: ${snapshot.activeSlotConflictGroups} 组同槽多 active${sample}`)
  }
  if (snapshot.audit !== null && snapshot.audit.findings > 0) {
    const counts = snapshot.audit.counts
    const sample = snapshot.audit.samples.length === 0
      ? ''
      : ` (${snapshot.audit.samples.join(', ')})`
    lines.push(
      `agent-rag O2 五类: 冲突 ${counts.conflict} / 过期 ${counts.expired} / 无来源 ${counts['no-source']}`
      + ` / 孤儿 ${counts.orphan} / 失效 ${counts.stale}${sample}`,
    )
  }
  if (lines.length === 0) return 'agent-rag corpus: ok (no split, drift, or orphan proposals)'
  return lines.join('\n')
}

export function formatAgentRagOpsHealth(report: AgentRagOpsHealthReport | null): string | null {
  if (report === null) return null
  const lines: string[] = []
  if (report.localSplitCount > 0) {
    const sample = report.localSplitSample.length === 0
      ? ''
      : `（如 ${report.localSplitSample.join(', ')}）`
    lines.push(`agent-rag 正本：本地仍活 preference ${report.localSplitCount} 条${sample}`)
  }
  if (report.proposalDriftCount > 0) {
    const sample = report.proposalDriftSample.length === 0
      ? ''
      : `（如 ${report.proposalDriftSample.join(', ')}）`
    lines.push(`G5 提案：confirmed 的 fact_id 在 agent-rag 无记录 ${report.proposalDriftCount} 条${sample}`)
  }
  return lines.length === 0 ? null : lines.join('\n')
}
