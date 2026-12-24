/**
 * docs/35 M3: deterministic, tiered auto-capture pipeline for long-term memory.
 *
 * Owner-approved policy (tiered):
 *   - `direct`   — explicit declarations ("记住…", "以后都…") and user
 *                  corrections ("不对，改用…", "别用 X 了，改用 Y") write
 *                  directly to `memory_facts` (superseding conflicting live
 *                  values; never deleting).
 *   - `proposal` — implicit preferences, constraints, background, and project
 *                  conventions ("我习惯…", "我对…过敏", "本项目用…") file a
 *                  pending `memory_proposals` card for owner confirmation.
 *
 * Noise gates keep precision high and false-positive writes near zero:
 * questions, one-off commands, reminders, pasted logs (> 200 chars), and
 * credential-like strings are always skipped.
 */

import { prepareFact, type FactKind, type FactScope, type MemoryFact } from './facts.js'
import { proposalExpiry, type MemoryProposal } from './proposals.js'
import type { MemoryProvider } from './memory-provider.js'
import type { MemoryStore } from './store.js'

export type CaptureTier = 'direct' | 'proposal'

export interface ExtractedMemoryCandidate {
  tier: CaptureTier
  kind: FactKind
  scope: FactScope
  projectId: string | null
  subject: string
  predicate: string
  value: string
  reason: string
}

export interface AutoCaptureInput {
  text: string
  projectId: string | null
  now?: Date
}

export interface AutoCaptureOutcome {
  action: 'written' | 'superseded' | 'proposed' | 'duplicate' | 'skipped'
  tier?: CaptureTier
  fact?: MemoryFact
  proposal?: MemoryProposal
  reason: string
}

const MAX_CAPTURE_CHARS = 200
const MIN_CAPTURE_CHARS = 4

/** Credential-like patterns that must never be auto-captured. */
const SECRET_RE = /(?:sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{10,}|(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+)/i

/** Questions are queries, not facts to store. */
const QUESTION_RE = /[?？]\s*$|(?:^|[\s，,])(?:请问|能不能|可以吗|是不是|有没有|为什么|怎么|什么|多少|哪个|哪里|谁|吗|呢)(?:[?？\s]|$)/

/** One-off tasks, reminders, and ephemeral chatter must not pollute memory. */
const EPHEMERAL_RE = /(?:提醒我|定个闹钟|帮我(?:查|看|写|改|修|跑|算|发|删|建|做)|停止\s+[0-9a-z-]{4,}|^\/[a-z]+|重启|部署一下|刚才|这次先|临时)/

interface RuleSpec {
  tier: CaptureTier
  kind: FactKind
  projectScoped?: boolean
  pattern: RegExp
  subject: string
  predicate: string
  reason: string
  extractValue: (match: RegExpMatchArray) => string
}

const RULES: readonly RuleSpec[] = [
  // --- Direct tier: explicit declarations ---
  {
    tier: 'direct',
    kind: 'preference',
    pattern: /^(?:请)?(?:记住|记一下|别忘了|帮我记住)[：:，,\s]*(.+)$/,
    subject: 'owner',
    predicate: 'explicit_memory',
    reason: 'explicit-declaration',
    extractValue: (m) => m[1]!.trim(),
  },
  {
    tier: 'direct',
    kind: 'preference',
    pattern: /^(?:以后|之后|往后)(?:都|统一|一律|默认|请)?[：:，,\s]*(.+)$/,
    subject: 'owner',
    predicate: 'standing_preference',
    reason: 'explicit-standing-rule',
    extractValue: (m) => m[1]!.trim(),
  },
  // --- Direct tier: user corrections ---
  {
    tier: 'direct',
    kind: 'preference',
    pattern: /^(?:不对|不是|错了|改一下|更正一下)[，,\s]*(?:我其实|现在|改成|改用|换成|应该用|要用)?(.+)$/,
    subject: 'owner',
    predicate: 'correction',
    reason: 'user-correction',
    extractValue: (m) => m[1]!.trim(),
  },
  {
    tier: 'direct',
    kind: 'preference',
    pattern: /^(?:别用|不要再用|不用).{1,30}?(?:了)?[，,\s]*(?:改用|换成|统一用|用)(.+)$/,
    subject: 'owner',
    predicate: 'tool_preference',
    reason: 'user-correction-switch',
    extractValue: (m) => `改用${m[1]!.trim()}`,
  },
  // --- Proposal tier: implicit preferences & constraints ---
  {
    tier: 'proposal',
    kind: 'preference',
    pattern: /(?:我(?:平时|一般|通常|习惯|偏好|喜欢|更喜欢|默认)(?:都)?(?:用|使用|写|看|喝|吃)?)(.{2,80})/,
    subject: 'owner',
    predicate: 'habit_or_preference',
    reason: 'implicit-preference',
    extractValue: (m) => m[0].trim(),
  },
  {
    tier: 'proposal',
    kind: 'preference',
    pattern: /(?:我对.{1,20}?过敏|我(?:不吃|不能吃|忌口|乳糖不耐受|不喜欢).{1,50})/,
    subject: 'owner',
    predicate: 'diet_or_constraint',
    reason: 'implicit-constraint',
    extractValue: (m) => m[0].trim(),
  },
  {
    tier: 'proposal',
    kind: 'preference',
    pattern: /(?:我(?:叫|住在|在.+工作|的职业是|是一名|是做).{2,50})/,
    subject: 'owner',
    predicate: 'profile',
    reason: 'implicit-profile',
    extractValue: (m) => m[0].trim(),
  },
  // --- Proposal tier: project-scoped conventions (requires active projectId) ---
  {
    tier: 'proposal',
    kind: 'environment',
    projectScoped: true,
    pattern: /(?:本项目|这个项目|项目里)(?:统一|默认|目前|现在)?(?:用|使用|监听|跑在|部署在|分支是|端口是)(.{2,80})/,
    subject: 'project',
    predicate: 'convention',
    reason: 'implicit-project-convention',
    extractValue: (m) => m[0].trim(),
  },
]

function normalizeSubjectAndPredicate(
  rule: RuleSpec,
  value: string,
): { subject: string; predicate: string } {
  // Refine common tool/package-manager preferences so conflicts supersede cleanly.
  if (/(?:pnpm|npm|yarn|bun)/i.test(value)) {
    return { subject: rule.subject, predicate: 'package_manager' }
  }
  if (/(?:postgres|postgresql|mysql|sqlite|mongodb|redis)/i.test(value)) {
    return { subject: rule.subject, predicate: 'database' }
  }
  if (/(?:中文|英文|简洁|简短|长篇大论|回复风格|总结风格)/.test(value)) {
    return { subject: rule.subject, predicate: 'response_style' }
  }
  if (/(?:过敏|忌口|不吃|不能吃|乳糖)/.test(value)) {
    return { subject: rule.subject, predicate: 'diet_constraint' }
  }
  if (/(?:端口|port)\s*[:：=]?\s*\d{2,5}/i.test(value)) {
    return { subject: rule.subject, predicate: 'port' }
  }
  return { subject: rule.subject, predicate: rule.predicate }
}

/**
 * Pure extraction step: turns one user utterance into at most one structured
 * memory candidate, or `null` when it is noise/ephemeral/a question.
 */
export function extractMemoryCandidate(
  input: AutoCaptureInput,
): ExtractedMemoryCandidate | null {
  const raw = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : ''
  if (raw.length < MIN_CAPTURE_CHARS || raw.length > MAX_CAPTURE_CHARS) return null
  if (SECRET_RE.test(raw)) return null
  if (EPHEMERAL_RE.test(raw)) return null

  for (const rule of RULES) {
    // Explicit "记住…" is allowed even if phrased politely; other rules skip questions.
    if (rule.reason !== 'explicit-declaration' && QUESTION_RE.test(raw)) continue
    if (rule.projectScoped && !input.projectId) continue

    const match = raw.match(rule.pattern)
    if (!match) continue

    const value = rule.extractValue(match).replace(/[。！!]+$/, '').trim()
    if (value.length < 2) continue
    // F26 (docs/35 L2): "记住 <proposal-id>" is a confirmation command, not
    // preference content. A bare machine id must never be stored as a fact.
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{3,4}){2,}(?:-[0-9a-f]+)?$/.test(value)) continue
    if (/^\d{7,}$/.test(value)) continue

    const { subject, predicate } = normalizeSubjectAndPredicate(rule, value)
    // AGENTS.md §5 #3: preferences are always global; only environment facts can be project-scoped.
    const scope: FactScope = rule.projectScoped && rule.kind === 'environment' ? 'project' : 'global'
    const projectId = scope === 'project' ? input.projectId : null

    return {
      tier: rule.tier,
      kind: rule.kind,
      scope,
      projectId,
      subject,
      predicate,
      value,
      reason: rule.reason,
    }
  }

  return null
}

/**
 * End-to-end auto-capture:
 *   - `direct`   -> `insertFact` (supersedes differing live value on same key; skips exact duplicate).
 *                   When `provider` is the `agent-rag` backend and the candidate
 *                   is a preference, the write goes through `provider.remember`
 *                   instead (preferences are owned by agent-rag in that mode).
 *   - `proposal` -> `insertProposal` (skips exact duplicate in live facts or pending proposals);
 *                   proposals stay in the local store under both backends,
 *                   matching mem_propose/mem_resolve.
 */
export async function captureMemoryFromTurn(
  store: MemoryStore,
  input: AutoCaptureInput,
  provider?: MemoryProvider | null,
): Promise<AutoCaptureOutcome> {
  const candidate = extractMemoryCandidate(input)
  if (candidate === null) {
    return { action: 'skipped', reason: 'no-candidate' }
  }

  // agent-rag mode: preference direct-writes belong to the provider's store.
  if (
    candidate.tier === 'direct'
    && candidate.kind === 'preference'
    && provider != null
    && provider.name === 'agent-rag'
  ) {
    const title = `${candidate.subject}.${candidate.predicate}`
    const existing = await provider.recall({
      text: title,
      projectId: null,
      limit: 5,
    })
    if (existing.some((hit) => hit.text === candidate.value)) {
      return { action: 'duplicate', tier: 'direct', reason: 'already-live' }
    }
    const stored = await provider.remember({
      scope: 'user',
      kind: 'preference',
      title,
      text: candidate.value,
      confidence: 0.95,
    })
    if (!stored.written) {
      return { action: 'skipped', tier: 'direct', reason: `provider-rejected: ${stored.reason}` }
    }
    return {
      action: 'written',
      tier: 'direct',
      reason: candidate.reason,
    }
  }

  const now = input.now ?? new Date()
  const { fact: prepared } = prepareFact({
    subject: candidate.subject,
    predicate: candidate.predicate,
    value: candidate.value,
    kind: candidate.kind,
    source: candidate.tier === 'direct' ? 'user-confirmed' : 'inferred',
    scope: candidate.scope,
    projectId: candidate.projectId,
    confidence: candidate.tier === 'direct' ? 0.95 : 0.7,
    validFrom: now.toISOString(),
    ...(candidate.kind === 'environment'
      ? {
          evidence: {
            probe: 'user-utterance',
            value: candidate.value,
            observedAt: now.toISOString(),
          },
        }
      : {}),
  })

  const live = store.liveFacts({
    scope: candidate.scope,
    ...(candidate.projectId !== null ? { projectId: candidate.projectId } : {}),
    subject: candidate.subject,
    predicate: candidate.predicate,
  })

  if (live.some((f) => f.value === prepared.value)) {
    return { action: 'duplicate', tier: candidate.tier, reason: 'already-live' }
  }

  if (candidate.tier === 'direct') {
    const inserted = store.insertFact(prepared)
    if (live.length === 1) {
      store.supersedeFact(live[0]!.id, inserted.id)
      return {
        action: 'superseded',
        tier: 'direct',
        fact: inserted,
        reason: candidate.reason,
      }
    }
    return {
      action: 'written',
      tier: 'direct',
      fact: inserted,
      reason: candidate.reason,
    }
  }

  // Proposal tier: avoid filing duplicate pending proposals.
  store.expireProposals(now.toISOString())
  const pending = store.listProposals({ status: 'pending', limit: 100 })
  const dupPending = pending.some(
    (p) =>
      p.scope === candidate.scope
      && p.projectId === candidate.projectId
      && p.subject === candidate.subject
      && p.predicate === candidate.predicate
      && p.value === prepared.value,
  )
  if (dupPending) {
    return { action: 'duplicate', tier: 'proposal', reason: 'already-pending' }
  }

  const supersedes = live.length === 1 ? live[0]!.id : null
  const proposal = store.insertProposal({
    fact: prepared,
    reason: `auto-capture:${candidate.reason}`,
    expiresAt: proposalExpiry(now),
    supersedes,
  })
  return {
    action: 'proposed',
    tier: 'proposal',
    proposal,
    reason: candidate.reason,
  }
}
