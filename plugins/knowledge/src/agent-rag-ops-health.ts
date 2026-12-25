/**
 * O2 extension when agent-rag is the preference/convention corpus (docs/36 B.1 #13 P1).
 * Read-only: local split-corpus drift + confirmed proposal fact_id presence.
 */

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
  recordExists: (recordId: string) => Promise<boolean>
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
    const exists = await options.recordExists(factId)
    if (exists) continue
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
