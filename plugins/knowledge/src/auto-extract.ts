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

import { agentRagScopeForCandidate } from './agent-rag-scope.js'
import { normalizeFactValue, normalizePreferenceValue, prepareFact, type FactKind, type FactScope, type MemoryFact } from './facts.js'
import { proposalExpiry, type MemoryProposal } from './proposals.js'
import type { MemoryProvider } from './memory-provider.js'
import type { MemoryStore } from './store.js'

export type CaptureTier = 'direct' | 'proposal'

export interface ExtractedMemoryCandidate {
  tier: CaptureTier
  /** `commitment` is agent-rag-only (docs/36 #9 J11 linkage). */
  kind: FactKind | 'commitment'
  scope: FactScope
  projectId: string | null
  subject: string
  predicate: string
  value: string
  reason: string
  /** ISO expiry for `commitment` (validTo). */
  validTo?: string
}

export interface AutoCaptureInput {
  text: string
  projectId: string | null
  now?: Date
  /** Explicit commitment capture (J11): bypasses preference rules. */
  kind?: 'preference' | 'commitment'
  validTo?: string
}

export interface AutoCaptureOutcome {
  action: 'written' | 'superseded' | 'proposed' | 'duplicate' | 'skipped'
  tier?: CaptureTier
  fact?: MemoryFact
  proposal?: MemoryProposal
  reason: string
}

export interface AutoCaptureOptions {
  /**
   * Optional async LLM extractor invoked only when deterministic rules find no
   * match and the utterance passes all noise gates (non-question, non-ephemeral,
   * no secrets). Receives the prompt built by `buildMemoryExtractionPrompt`.
   */
  llmExtract?: ((prompt: string) => Promise<string>) | null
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
    pattern: /^(?:不对|不是|错了|改一下|更正一下)[：:，,\s]*(?:我其实|现在|改成|改用|换成|应该用|要用)?(.+)$/,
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
    // Local memory_facts: preferences stay global (docs/15). agent-rag project scope is chosen in persistCandidate.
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

function commitmentCandidate(input: AutoCaptureInput): ExtractedMemoryCandidate | null {
  const value = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : ''
  if (value.length < 2 || value.length > MAX_CAPTURE_CHARS) return null
  if (SECRET_RE.test(value)) return null
  const validTo = typeof input.validTo === 'string' ? input.validTo.trim() : ''
  if (validTo === '' || !Number.isFinite(Date.parse(validTo))) return null
  return {
    tier: 'direct',
    kind: 'commitment',
    scope: 'global',
    projectId: null,
    subject: 'owner',
    predicate: 'commitment',
    value,
    reason: 'explicit-commitment',
    validTo,
  }
}

/**
 * Check whether an utterance is eligible for the async LLM fallback extractor.
 * Blocks questions, ephemeral commands, reminders, secrets, and very short/long text.
 */
export function isEligibleForLlmExtract(text: string): boolean {
  const raw = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (raw.length < 6 || raw.length > MAX_CAPTURE_CHARS) return false
  if (SECRET_RE.test(raw)) return false
  if (EPHEMERAL_RE.test(raw)) return false
  if (QUESTION_RE.test(raw)) return false
  // Skip pure knowledge/writing requests ("解释一下…", "给我列一份…", "用一句话总结…", "帮我想…").
  if (/^(?:解释|说明|介绍|总结|列一份|给我列|写一份|帮我想|翻译|对比|聊聊)/.test(raw)) return false
  return true
}

/** Concise prompt asking the resident model to extract durable personal memory as strict JSON. */
export function buildMemoryExtractionPrompt(text: string): string {
  return [
    '你是个人助手的长期记忆提取器。只从下面这句用户原话中提取**具有跨天长期价值**的个人记忆。',
    '允许提取的类别：个人偏好/习惯、饮食/健康禁忌与旧伤、家庭/子女/宠物/车辆等长期背景、常驻城市/办公地点、团队或个人已敲定的长期规则/固定排期。',
    '提取要求：1) 保留关键细节（时间、频率、地点、位置、型号、禁忌等），不要漏掉后半句信息；一句话含多个独立长期事实时可拆成 1～3 条。',
    '2) 常见键名尽量统一：常驻城市/办公地点用 work_location，车辆/充电桩用 vehicle_info 或 vehicle_charging，子女教育/课外安排用 child_schedule，家人健康用 family_health，饮食偏好/禁忌用 diet_preference。',
    '禁止提取：闲聊寒暄、技术/科普问答、一次性任务请求、情绪感叹、未确认的猜测。无长期价值时必须输出 {"candidates":[]}。',
    '只输出一行 JSON，不要任何解释文字：',
    '{"candidates":[{"predicate":"简短英文snake_case键名","value":"忠实精炼的中文陈述","confidence":0.0到1.0}]}',
    `用户原话：${text}`,
  ].join('\n')
}

/** Parse strict JSON (with optional markdown code fence) returned by the LLM extractor. */
export function parseLlmExtractionJson(raw: string): ExtractedMemoryCandidate[] {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = (fenced ? fenced[1]! : trimmed).trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(body.slice(start, end + 1))
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const items = (parsed as { candidates?: unknown }).candidates
  if (!Array.isArray(items)) return []

  const out: ExtractedMemoryCandidate[] = []
  for (const item of items.slice(0, 3)) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const predRaw = typeof rec.predicate === 'string' ? rec.predicate.trim().toLowerCase() : ''
    const predicate = predRaw.replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'personal_note'
    const value = typeof rec.value === 'string' ? rec.value.replace(/\s+/g, ' ').trim() : ''
    const confidence = typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) ? rec.confidence : 0
    if (value.length < 4 || value.length > 160) continue
    if (SECRET_RE.test(value)) continue
    if (confidence < 0.6) continue

    out.push({
      tier: confidence >= 0.85 ? 'direct' : 'proposal',
      kind: 'preference',
      scope: 'global',
      projectId: null,
      subject: 'owner',
      predicate,
      value,
      reason: confidence >= 0.85 ? 'llm-implicit-durable' : 'llm-implicit-proposal',
    })
  }
  return out
}

/** Utterance signals a state transition / replacement of a previous fact. */
const UPDATE_SIGNAL_RE = /(?:改用|改为|换成|换了|调去|搬到|搬去|以后常驻|不再|戒了|取消了)/

/**
 * F35/F37 (docs/16 §12.357): these predicates are free-form buckets, not a
 * logical slot — two unrelated "记住 X" statements must coexist instead of
 * the second one superseding the first. Slot predicates (package_manager,
 * port, …) keep the existing replace-on-update behaviour.
 */
const GENERIC_FREE_PREDICATES = new Set(['explicit_memory', 'correction', 'standing_preference'])

/**
 * True when two `subject.predicate` titles refer to the same logical slot
 * (exact match, or one is a prefix extension of the other like
 * `owner.work_location` and `owner.work_location_city` during an update).
 */
function sameSlotTitle(a: string, b: string, allowPrefix: boolean): boolean {
  if (a === b) return true
  if (!allowPrefix) return false
  return a.startsWith(`${b}_`) || b.startsWith(`${a}_`)
}

async function persistCandidate(
  store: MemoryStore,
  candidate: ExtractedMemoryCandidate,
  input: AutoCaptureInput,
  provider?: MemoryProvider | null,
): Promise<AutoCaptureOutcome> {
  // docs/36 #9 (J11): structured commitments live in agent-rag with validTo.
  if (candidate.tier === 'direct' && candidate.kind === 'commitment') {
    if (provider == null || provider.name !== 'agent-rag') {
      return { action: 'skipped', tier: 'direct', reason: 'commitment-requires-agent-rag' }
    }
    if (candidate.validTo === undefined) {
      return { action: 'skipped', tier: 'direct', reason: 'commitment-missing-valid-to' }
    }
    const title = `承诺：${candidate.value}`
    const hits = await provider.recall({ text: candidate.value, projectId: null, limit: 5 })
    const existing = hits.find((hit) => hit.kind === 'commitment' && hit.text === candidate.value)
    if (existing !== undefined && existing.validTo === candidate.validTo) {
      return { action: 'duplicate', tier: 'direct', reason: 'already-live' }
    }
    const stored = await provider.remember({
      scope: 'user',
      kind: 'commitment',
      title,
      text: candidate.value,
      confidence: 0.95,
      validTo: candidate.validTo,
      ...(existing === undefined ? {} : { supersedes: [existing.id] }),
    })
    if (!stored.written) {
      return { action: 'skipped', tier: 'direct', reason: `provider-rejected: ${stored.reason}` }
    }
    return {
      action: existing === undefined ? 'written' : 'superseded',
      tier: 'direct',
      reason: candidate.reason,
    }
  }
  if (candidate.kind === 'commitment') {
    return { action: 'skipped', tier: candidate.tier, reason: 'commitment-unsupported' }
  }

  // agent-rag mode: preference direct-writes belong to the provider's store.
  if (
    candidate.tier === 'direct'
    && candidate.kind === 'preference'
    && provider != null
    && provider.name === 'agent-rag'
  ) {
    const title = `${candidate.subject}.${candidate.predicate}`
    const { scope: ragScope, projectId: ragProjectId } = agentRagScopeForCandidate(candidate, input.projectId)
    const isUpdate = UPDATE_SIGNAL_RE.test(input.text) || UPDATE_SIGNAL_RE.test(candidate.value)
    const byTitle = await provider.recall({
      text: title,
      projectId: ragScope === 'project' ? ragProjectId : null,
      limit: 5,
    })
    // docs/36 #4: always look up the value too — another channel may have
    // written the same preference under a different normalized slot title.
    const byValue = await provider.recall({
      text: candidate.value,
      projectId: ragScope === 'project' ? ragProjectId : null,
      limit: 5,
    })
    const seen = new Map<string, { id: string; scope: string; kind: string; title: string; text: string }>()
    for (const hit of [...byTitle, ...byValue]) {
      if (!seen.has(hit.id)) seen.set(hit.id, hit)
    }
    const candidatesToCheck = [...seen.values()]
    const targetValue = normalizePreferenceValue(candidate.value)
    if (candidatesToCheck.some(
      (hit) => hit.scope === ragScope
        && hit.kind === 'preference'
        && normalizePreferenceValue(hit.text) === targetValue,
    )) {
      return { action: 'duplicate', tier: 'direct', reason: 'already-live' }
    }
    const supersedeIds = GENERIC_FREE_PREDICATES.has(candidate.predicate)
      ? []
      : candidatesToCheck
        .filter((hit) => hit.scope === ragScope && sameSlotTitle(hit.title, title, isUpdate))
        .map((hit) => hit.id)
    const stored = await provider.remember({
      scope: ragScope,
      ...(ragProjectId === null ? {} : { projectId: ragProjectId }),
      kind: 'preference',
      title,
      text: candidate.value,
      confidence: 0.95,
      ...(supersedeIds.length > 0 ? { supersedes: supersedeIds } : {}),
    })
    if (!stored.written) {
      return { action: 'skipped', tier: 'direct', reason: `provider-rejected: ${stored.reason}` }
    }
    return {
      action: supersedeIds.length > 0 ? 'superseded' : 'written',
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

  const compareValue = (value: string): string =>
    candidate.kind === 'preference' ? normalizePreferenceValue(value) : normalizeFactValue(value)
  if (live.some((f) => compareValue(f.value) === compareValue(prepared.value))) {
    return { action: 'duplicate', tier: candidate.tier, reason: 'already-live' }
  }

  if (candidate.tier === 'direct') {
    const inserted = store.insertFact(prepared)
    if (live.length === 1 && !GENERIC_FREE_PREDICATES.has(candidate.predicate)) {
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

  // docs/36 #4: a preference already active in agent-rag (possibly written
  // from another channel) must not file a second proposal.
  if (candidate.kind === 'preference' && provider != null && provider.name === 'agent-rag') {
    const { scope: ragScope, projectId: ragProjectId } = agentRagScopeForCandidate(candidate, input.projectId)
    try {
      const hits = await provider.recall({
        text: candidate.value,
        projectId: ragScope === 'project' ? ragProjectId : null,
        limit: 5,
      })
      if (hits.some(
        (hit) => hit.scope === ragScope
          && hit.kind === 'preference'
          && normalizePreferenceValue(hit.text) === normalizePreferenceValue(prepared.value),
      )) {
        return { action: 'duplicate', tier: 'proposal', reason: 'already-live' }
      }
    } catch {
      // Best-effort lookup: a provider hiccup must not block local proposal capture.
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
      && compareValue(p.value) === compareValue(prepared.value),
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

/**
 * End-to-end auto-capture:
 *   - Fast path: deterministic rules (< 1ms).
 *   - Fallback path: optional async `llmExtract` for natural/indirect speech
 *     (persists up to 3 independent facts from one utterance).
 *   - `direct`   -> `insertFact` or `provider.remember` (agent-rag preference,
 *                   with `supersedes` when updating an existing slot).
 *   - `proposal` -> `insertProposal` (deduped against live facts & pending proposals).
 */
/**
 * S1 explicit remember (docs/35 product path): only the fast `direct` rule tier —
 * no LLM fallback. Shared by host auto-capture and orchestrator desk.
 */
export async function captureExplicitMemoryFromChat(
  store: MemoryStore,
  input: AutoCaptureInput,
  provider?: MemoryProvider | null,
): Promise<AutoCaptureOutcome> {
  const candidate = input.kind === 'commitment'
    ? commitmentCandidate(input)
    : extractMemoryCandidate(input)
  if (candidate === null || candidate.tier !== 'direct') {
    return { action: 'skipped', reason: 'no-direct-candidate' }
  }
  return persistCandidate(store, candidate, input, provider)
}

export function createMemoryExplicitCapturePort(deps: {
  store: MemoryStore
  provider?: MemoryProvider | null
}) {
  return {
    rememberFromChat: (input: AutoCaptureInput) =>
      captureExplicitMemoryFromChat(deps.store, input, deps.provider ?? null),
  }
}

export async function captureMemoryFromTurn(
  store: MemoryStore,
  input: AutoCaptureInput,
  provider?: MemoryProvider | null,
  options?: AutoCaptureOptions,
): Promise<AutoCaptureOutcome> {
  const fast = extractMemoryCandidate(input)
  let candidates: ExtractedMemoryCandidate[] = fast !== null ? [fast] : []
  if (candidates.length === 0 && options?.llmExtract != null && isEligibleForLlmExtract(input.text)) {
    try {
      const raw = await options.llmExtract(buildMemoryExtractionPrompt(input.text))
      candidates = parseLlmExtractionJson(raw)
    } catch {
      return { action: 'skipped', reason: 'llm-extract-failed' }
    }
  }
  if (candidates.length === 0) {
    return { action: 'skipped', reason: 'no-candidate' }
  }

  let primary: AutoCaptureOutcome = { action: 'skipped', reason: 'no-candidate' }
  for (const candidate of candidates) {
    const out = await persistCandidate(store, candidate, input, provider)
    if (
      primary.action === 'skipped'
      || (primary.action === 'duplicate' && out.action !== 'duplicate' && out.action !== 'skipped')
    ) {
      primary = out
    }
  }
  return primary
}
