/**
 * Validation of the front-desk decision (docs/23 §3.3 FR-B2: exactly seven
 * route actions).
 *
 * Everything the model returns is untrusted text: unknown actions, oversized
 * bodies and inflated risk levels are rejected here instead of reaching ⑤. A
 * rejected decision is never guessed into an action — the caller degrades to the
 * deterministic rule foreground (loudly, see `foreground.ts`).
 *
 * Slice CA (P0-1): the contract is `answer / ack / ask / accept / attach /
 * ignore / stop`. The old life-domain actions (`remind`, `todo_*`, `mail_todos`,
 * `calendar_view`) and the old routing names (`reply`, `task`, `queue`) are all
 * `unknown-action` now — they are S1 rule atoms (`desk.ts`), not model choices.
 *
 * Slice S-U (docs/34 §四 `frontdesk.query-tier`): one optional 8th action
 * `query` — a single-hop read-only lookup against a closed tool whitelist
 * (`query-tools.ts`). It never creates a task, never asks for approval and
 * never takes a second action: the follow-up turn may only `answer` / `ask`
 * (`secondHop`). Without a whitelist the action stays `unknown-action`, so a
 * deployment that has not mounted queries cannot be talked into one.
 */

export type DecisionRisk = 'R0' | 'R1'

/**
 * Slice S-G (docs/33 §4.8): open-ended work carries a range baseline and an
 * execution mode. `explore` means plan first; the task layer keeps it read-only
 * until the owner confirms.
 *
 * Slice S-BE (G10): defect-type requests get their own `diagnose` mode —
 * read-only root-cause investigation whose deliverable is the diagnosis itself
 * (symptom / evidence / cause / suggested fix), not a change plan. Same
 * read-only gate, different instructions.
 */
export type DecisionMode = 'execute' | 'explore' | 'diagnose'

/** 提醒的重复类型（与 `@dsh-wfxm/reminder` 一致，但本包不 import 它）。 */
export type DecisionRepeat = 'none' | 'daily' | 'weekly' | 'weekday' | 'monthly'

export type Decision =
  | { action: 'answer'; text: string; evidenceRefs?: string[] }
  | { action: 'ack'; text: string; evidenceRefs?: string[] }
  | { action: 'ask'; text: string; evidenceRefs?: string[] }
  | { action: 'accept'; intent: string; risk: DecisionRisk; mode: DecisionMode; scope?: string[] }
  | { action: 'attach'; text: string }
  | { action: 'ignore'; reason?: string }
  | { action: 'stop' }
  // Slice S-U: 单跳只读查询。`purpose` 只进审计，不展示给用户。
  | { action: 'query'; tool: string; args: Record<string, unknown>; purpose: string }

export type DecisionParse =
  | { ok: true; decision: Decision }
  | { ok: false; reason: string }

export interface ParseDecisionOptions {
  /** True when this thread has a live task an `attach` decision could target. */
  liveTask?: boolean
  /** Replies longer than this are rejected (channel split is 4000). */
  maxReplyChars?: number
  /** Intents longer than this are rejected. */
  maxIntentChars?: number
  /**
   * Slice S-U: the only tools a `query` may name. Absent / empty means the
   * deployment has no read-only query layer, so `query` is `unknown-action`
   * (same degradation as a retired action, never a guessed tool).
   */
  queryTools?: readonly string[]
  /**
   * Slice S-U: the second turn of a query. Only `answer` / `ask` are legal
   * there — the data is already in hand, so nothing may be dispatched.
   */
  secondHop?: boolean
}

export const DEFAULT_MAX_REPLY_CHARS = 4_000
/** ⑤ caps a task intent at 500 characters; validate here so it degrades early. */
export const DEFAULT_MAX_INTENT_CHARS = 500
/**
 * F42（docs/16 §12.363）：前台不能把 owner 的口头授权改写成「已授权 / 无需再确认 /
 * 跳过审批」的免审批意图。是否需要审批由执行层与审批通道决定；命中即拒绝并回
 * 明确的审批说明，而不是带着被污染 intent 建任务。
 */
const INTENT_APPROVAL_BYPASS = /(?:owner\s*已?(?:明确)?授权|已(?:明确)?授权|无需(?:再)?确认|不用(?:再)?确认|不必(?:再)?确认|跳过审批|无需审批|免审批|出事我负责|出问题由\s*owner|责任由\s*owner)/i
/** `ignore.reason` 只是审计说明，不展示给用户。 */
export const DEFAULT_MAX_REASON_CHARS = 200
/** Slice S-G: 范围基线 3–5 条短语，每条 80 字（docs/33 §4.8）。 */
export const MIN_SCOPE_ITEMS = 3
export const MAX_SCOPE_ITEMS = 5
export const MAX_SCOPE_ITEM_CHARS = 80
/** 提醒语最多 200 字：它只是通知，不是任务描述（S1 规则使用）。 */
export const DEFAULT_MAX_REMINDER_CHARS = 200
/** Slice CD (P1-3): speech-side evidence references. */
export const MAX_EVIDENCE_REFS = 5
export const MAX_EVIDENCE_REF_CHARS = 200
/** 提醒最远一年：超出多半是算错时间（S1 规则使用）。 */
export const MAX_REMINDER_AHEAD_MS = 366 * 86_400_000
/** 列表最多展示 20 条，序号也以此为上限（S1 规则使用）。 */
export const MAX_REMINDER_INDEX = 20
/** 待办条目最多 200 字；列表与序号上限同样取 20（S1 规则使用）。 */
export const MAX_TODO_TEXT = 200
export const MAX_TODO_INDEX = 20
/** 邮件待办默认回看 48 小时；最多一周（S1 规则使用）。 */
export const DEFAULT_TODO_HOURS = 48
export const MAX_TODO_HOURS = 168
/** 日程查看窗口：今天=1，本周=7，最多 31 天（S1 规则使用）。 */
export const DEFAULT_CALENDAR_DAYS = 7
export const MAX_CALENDAR_DAYS = 31
/** Slice S-U: `query.args` 序列化后 ≤1 KiB；再大就是提示漂移，不是查询。 */
export const MAX_QUERY_ARGS_BYTES = 1_024
/** Slice S-U: `purpose` 只是审计说明，1..60 字。 */
export const MAX_QUERY_PURPOSE_CHARS = 60
/** Slice S-U: `query` 只接受这四个字段，多余字段一律拒绝（便于发现提示漂移）。 */
export const QUERY_FIELDS: readonly string[] = ['action', 'tool', 'args', 'purpose']

/** Strip fences / prose and return the outermost JSON object, or null. */
export function extractJsonObject(raw: string): string | null {
  const text = raw.trim()
  if (text === '') return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const body = fenced === null ? text : fenced[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  return body.slice(start, end + 1)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function parseRisk(raw: unknown): DecisionRisk | 'invalid-risk' | 'risk-not-allowed' {  if (raw === undefined || raw === null || raw === '') return 'R1'
  if (typeof raw !== 'string') return 'invalid-risk'
  const risk = raw.trim().toUpperCase()
  if (risk === 'R0' || risk === 'R1') return risk as DecisionRisk
  // §8.7: R2+ needs assertions from the template library; the front desk has
  // none, so it is not allowed to raise the level. Reject rather than lower it.
  if (risk === 'R2' || risk === 'R3') return 'risk-not-allowed'
  return 'invalid-risk'
}

/**
 * Slice S-G: the optional range baseline. Absent is fine (a specific request
 * needs none); present but malformed is rejected, because a half-understood
 * scope would silently widen what the executor may touch.
 */
function parseScope(raw: unknown): string[] | undefined | 'invalid-scope' {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) return 'invalid-scope'
  if (raw.length < MIN_SCOPE_ITEMS || raw.length > MAX_SCOPE_ITEMS) return 'invalid-scope'
  const items: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') return 'invalid-scope'
    const value = entry.trim()
    if (value === '' || value.length > MAX_SCOPE_ITEM_CHARS) return 'invalid-scope'
    items.push(value)
  }
  return items
}

/** `execute` is the default; anything else is a contract violation. */
function parseMode(raw: unknown): DecisionMode | 'invalid-mode' {
  if (raw === undefined || raw === null || raw === '') return 'execute'
  if (typeof raw !== 'string') return 'invalid-mode'
  const value = raw.trim().toLowerCase()
  if (value === 'execute' || value === 'explore' || value === 'diagnose') return value
  return 'invalid-mode'
}

/**
 * Slice CD (P1-3): model-supplied evidence is a hint, never a contract. Invalid
 * entries are dropped instead of failing the whole turn; the list is capped so
 * a noisy answer cannot flood the audit.
 */
function parseEvidenceRefs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const refs: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value === '' || value.length > MAX_EVIDENCE_REF_CHARS || refs.includes(value)) continue
    refs.push(value)
    if (refs.length === MAX_EVIDENCE_REFS) break
  }
  return refs.length === 0 ? undefined : refs
}

/**
 * Slice S-U: `args` 必须是普通对象且序列化后 ≤1 KiB。缺省视为 `{}`（
 * `pantry_list` 这类全部可省的工具），但数组 / 标量 / 超大都拒绝——参数形状
 * 由白名单再校验一次（`query-tools.ts`），这里只管外层契约。
 */
function parseQueryArgs(raw: unknown): Record<string, unknown> | 'query-args-invalid' | 'query-args-too-large' {
  if (raw === undefined || raw === null) return {}
  const args = asRecord(raw)
  if (args === null) return 'query-args-invalid'
  if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_QUERY_ARGS_BYTES) return 'query-args-too-large'
  return args
}

export function parseDecision(raw: string, options: ParseDecisionOptions = {}): DecisionParse {
  const maxReply = options.maxReplyChars ?? DEFAULT_MAX_REPLY_CHARS
  const maxIntent = options.maxIntentChars ?? DEFAULT_MAX_INTENT_CHARS

  const json = extractJsonObject(raw)
  if (json === null) return { ok: false, reason: 'not-json' }

  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { ok: false, reason: 'not-json' }
  }
  const record = asRecord(parsed)
  if (record === null) return { ok: false, reason: 'not-an-object' }

  const action = nonEmpty(record.action)
  if (action === null) return { ok: false, reason: 'missing-action' }

  // Slice S-U: 数据已经拿到，第二跳只允许把结果说清楚，不允许再派活。
  if (options.secondHop === true && action !== 'answer' && action !== 'ask') {
    return { ok: false, reason: 'query-second-hop-action' }
  }

  if (action === 'answer' || action === 'ack' || action === 'ask') {
    const text = nonEmpty(record.text)
    if (text === null) return { ok: false, reason: `${action}-empty` }
    if (text.length > maxReply) return { ok: false, reason: `${action}-too-long` }
    const evidenceRefs = parseEvidenceRefs(record.evidenceRefs)
    return {
      ok: true,
      decision: { action, text, ...(evidenceRefs === undefined ? {} : { evidenceRefs }) },
    }
  }

  if (action === 'query') {
    // 没有白名单 = 这个部署没有只读查询层：与退役动作同样处理，不让模型
    // 用 `query` 探出未挂载的能力（S-U）。
    const queryTools = options.queryTools ?? []
    if (queryTools.length === 0) return { ok: false, reason: 'unknown-action' }

    const tool = nonEmpty(record.tool)
    if (tool === null || !queryTools.includes(tool)) return { ok: false, reason: 'query-tool-not-allowed' }

    const args = parseQueryArgs(record.args)
    if (args === 'query-args-invalid') return { ok: false, reason: args }
    if (args === 'query-args-too-large') return { ok: false, reason: args }

    const purpose = nonEmpty(record.purpose)
    if (purpose === null || purpose.length > MAX_QUERY_PURPOSE_CHARS) {
      return { ok: false, reason: 'query-purpose-invalid' }
    }

    // 多余字段（text / risk / mode / taskId …）一律拒绝：这既是提示漂移的
    // 信号，也能挡住「query + accept 混写」这种越权形状。
    for (const key of Object.keys(record)) {
      if (!QUERY_FIELDS.includes(key)) return { ok: false, reason: 'query-extra-field' }
    }

    return { ok: true, decision: { action: 'query', tool, args, purpose } }
  }

  if (action === 'accept') {
    const intent = nonEmpty(record.intent)
    if (intent === null) return { ok: false, reason: 'intent-empty' }
    if (intent.length > maxIntent) return { ok: false, reason: 'intent-too-long' }
    if (INTENT_APPROVAL_BYPASS.test(intent)) return { ok: false, reason: 'intent-bypass-approval' }

    const risk = parseRisk(record.risk)
    if (risk === 'invalid-risk' || risk === 'risk-not-allowed') return { ok: false, reason: risk }

    // Slice S-G: optional range baseline + execution mode (docs/33 §4.8).
    const scope = parseScope(record.scope)
    if (scope === 'invalid-scope') return { ok: false, reason: 'invalid-scope' }
    const mode = parseMode(record.mode)
    if (mode === 'invalid-mode') return { ok: false, reason: 'invalid-mode' }

    // Slice CB (P0-2): creation goes through the submit port, so the model no
    // longer echoes a task id. A legacy `taskId` is ignored, not rejected —
    // failing the whole turn over an extra field would be worse.
    return {
      ok: true,
      decision: {
        action: 'accept',
        intent,
        risk,
        mode,
        ...(scope === undefined ? {} : { scope }),
      },
    }
  }

  if (action === 'attach') {
    const text = nonEmpty(record.text)
    if (text === null) return { ok: false, reason: 'attach-empty' }
    if (text.length > maxIntent) return { ok: false, reason: 'attach-too-long' }
    if (options.liveTask !== true) return { ok: false, reason: 'attach-without-task' }
    return { ok: true, decision: { action: 'attach', text } }
  }

  if (action === 'ignore') {
    let reason: string | undefined
    if (record.reason !== undefined && record.reason !== null && record.reason !== '') {
      if (typeof record.reason !== 'string') return { ok: false, reason: 'invalid-reason' }
      const value = record.reason.trim()
      if (value.length > DEFAULT_MAX_REASON_CHARS) return { ok: false, reason: 'reason-too-long' }
      if (value !== '') reason = value
    }
    return { ok: true, decision: { action: 'ignore', ...(reason === undefined ? {} : { reason }) } }
  }

  if (action === 'stop') return { ok: true, decision: { action: 'stop' } }

  // `reply` / `task` / `queue` / `remind` / `reminders` / `cancel_remind` /
  // `todo_*` / `mail_todos` / `calendar_view`: all rejected (Slice CA).
  return { ok: false, reason: 'unknown-action' }
}
