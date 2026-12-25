/**
 * Map dsh probe-gated environment facts to agent-rag `facts` (docs/36 A.4.1).
 */

import type { PreparedFact } from './facts.js'

export type AgentRagEnvironmentFacts = Record<string, string>

/** Flat primitive map for `POST /v1/remember` when kind=environment. */
export function environmentFactsForAgentRag(
  fact: Pick<PreparedFact, 'subject' | 'predicate' | 'evidence'>,
): AgentRagEnvironmentFacts | null {
  const ev = fact.evidence
  if (ev === null || ev.probe === 'user-utterance') return null
  const verification = ev.verification ?? 'unverified'
  return {
    probe: ev.probe,
    verification,
    observedAt: ev.observedAt,
    fingerprint: ev.fingerprint,
    subject: fact.subject,
    predicate: fact.predicate,
    ...(ev.value === null ? {} : { observedValue: ev.value.slice(0, 200) }),
  }
}
