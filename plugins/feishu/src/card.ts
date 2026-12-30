/**
 * Feishu interactive cards for approvals (docs/14 §五/§六).
 *
 * Card JSON stays here on purpose: ① only carries a protocol-neutral payload
 * (`kind: 'approval_card' | 'approval_result'`), and this adapter is the only
 * place that knows what a Feishu card looks like (AR32).
 *
 * The buttons carry `approval_id` + `decision` + `nonce` + `channel_id`
 * (docs/14 §五). Decisions are never taken from card text — the button value is
 * the only thing trusted, and ③ remains the approval of record (AR10).
 */

import type { Json } from './transport.js'

export interface ApprovalCardPayload {
  readonly kind: 'approval_card'
  readonly approvalId: string
  readonly level: string
  readonly summary: string
  readonly nonce: string
  readonly impact?: Json
  /**
   * Slice S-G: the `accept.scope` baseline of the task being approved. Shown as
   * a numbered plan so the owner approves a range, not just an intent summary.
   */
  readonly plan?: readonly string[]
  /** `explore` adds 「确认前只读」 to the plan heading. */
  readonly mode?: string | null
  readonly expiresAt?: string | null
  readonly channelId?: string | null
  /** Fallback copy for channels that cannot render cards. */
  readonly text?: string
  /** Optional addressing hint when the thread lookup is not wired. */
  readonly chatId?: string | null
}

export interface ApprovalResultPayload {
  readonly kind: 'approval_result'
  readonly approvalId: string
  readonly decision: 'approved' | 'rejected' | 'expired'
  readonly status?: string | null
  readonly text?: string
  /** Card message to patch; absent or empty means "send text instead". */
  readonly externalMsgId?: string | null
}

/**
 * Slice BT: neutral presentation cards. ① describes `{ type, data }`; this file
 * is still the only place that knows the Feishu JSON shape (AR32). All strings
 * render as `plain_text` — task output is untrusted and never parsed as Markdown.
 */
export interface TaskResultCardData {
  readonly status?: string | null
  readonly title?: string
  readonly facts?: unknown
  readonly detailRef?: string | null
  readonly actions?: unknown
}

export interface AlertCardData {
  readonly title?: string
  readonly facts?: unknown
  readonly severity?: string | null
  readonly detailRef?: string | null
}

/** Read-only detail view (Slice L); rendered as a separate card, never a patch. */
export interface ApprovalDetailPayload {
  readonly kind: 'approval_detail'
  readonly approvalId: string
  readonly level: string
  readonly summary: string
  readonly status?: string | null
  readonly stage?: number | null
  readonly requestedAt?: string | null
  readonly expiresAt?: string | null
  readonly decidedAt?: string | null
  readonly decidedBy?: string | null
  readonly impact?: Json
  readonly task?: {
    readonly taskId?: string | null
    readonly taskRef?: string | null
    readonly intent?: string | null
    readonly riskLevel?: string | null
    readonly status?: string | null
    readonly plan?: Json
    readonly assertions?: readonly { kind?: string; status?: string; spec?: Json }[]
  } | null
  readonly text?: string
}

/** R3's second step (Slice L): patch the original card into an explicit confirm card. */
export interface ApprovalConfirmPayload {
  readonly kind: 'approval_confirm'
  readonly approvalId: string
  readonly level: string
  readonly summary: string
  readonly nonce: string
  readonly expiresAt?: string | null
  readonly externalMsgId?: string | null
  readonly text?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

export function isApprovalCardPayload(payload: Json): payload is Json & ApprovalCardPayload {
  const record = asRecord(payload)
  return record !== null
    && record.kind === 'approval_card'
    && nonEmpty(record.approvalId) !== null
    && nonEmpty(record.level) !== null
    && nonEmpty(record.summary) !== null
    && nonEmpty(record.nonce) !== null
}

export function isApprovalResultPayload(payload: Json): payload is Json & ApprovalResultPayload {
  const record = asRecord(payload)
  return record !== null
    && record.kind === 'approval_result'
    && nonEmpty(record.approvalId) !== null
    && (record.decision === 'approved' || record.decision === 'rejected' || record.decision === 'expired')
}

export function isApprovalDetailPayload(payload: Json): payload is Json & ApprovalDetailPayload {
  const record = asRecord(payload)
  return record !== null
    && record.kind === 'approval_detail'
    && nonEmpty(record.approvalId) !== null
    && nonEmpty(record.level) !== null
    && nonEmpty(record.summary) !== null
}

export function isApprovalConfirmPayload(payload: Json): payload is Json & ApprovalConfirmPayload {
  const record = asRecord(payload)
  return record !== null
    && record.kind === 'approval_confirm'
    && nonEmpty(record.approvalId) !== null
    && nonEmpty(record.level) !== null
    && nonEmpty(record.summary) !== null
    && nonEmpty(record.nonce) !== null
}

function shortTime(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null
  const iso = value.includes('T') ? value : value.replace(' ', 'T')
  const trimmed = iso.slice(0, 16).replace('T', ' ')
  return trimmed === '' ? null : trimmed
}

const MAX_IMPACT_LINES = 10
const MAX_IMPACT_CHARS = 200

/** Render `impact` as `key: value` lines; empty when nothing useful is there. */
export function formatImpact(impact: Json | undefined): string {
  if (impact === undefined || impact === null) return ''
  if (typeof impact === 'string') return impact.slice(0, MAX_IMPACT_CHARS)
  const record = asRecord(impact)
  if (record === null) return Array.isArray(impact) ? JSON.stringify(impact).slice(0, MAX_IMPACT_CHARS) : String(impact)
  return Object.entries(record)
    .slice(0, MAX_IMPACT_LINES)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return `${key}: ${(text ?? '').slice(0, MAX_IMPACT_CHARS)}`
    })
    .join('\n')
}

function actionValue(payload: ApprovalCardPayload, decision: 'approve' | 'reject' | 'details'): Json {
  const value: Record<string, Json> = {
    approval_id: payload.approvalId,
    decision,
    nonce: payload.nonce,
  }
  if (payload.channelId !== null && payload.channelId !== undefined && payload.channelId !== '') {
    value.channel_id = payload.channelId
  }
  return value
}

function button(text: string, type: 'primary' | 'default' | 'danger', value: Json): Json {
  return {
    tag: 'button',
    type,
    text: { tag: 'plain_text', content: text },
    value,
  }
}

const MAX_PLAN_LINES = 5
const MAX_PLAN_CHARS = 80

/** Numbered, bounded plan lines; model-supplied scope stays plain text. */
function approvalPlanLines(plan: readonly string[] | undefined | null): string[] {
  return (plan ?? [])
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .slice(0, MAX_PLAN_LINES)
    .map((line, index) => `${index + 1}. ${line.length <= MAX_PLAN_CHARS ? line : `${line.slice(0, MAX_PLAN_CHARS)}…`}`)
}

/** Build the "please confirm" card: title + summary + impact + validity + 2 buttons. */
export function buildApprovalCard(payload: ApprovalCardPayload): Json {
  const impact = formatImpact(payload.impact)
  const plan = approvalPlanLines(payload.plan)
  const expires = shortTime(payload.expiresAt)
  const meta = [`审批 ${payload.approvalId}`]
  if (expires !== null) meta.push(`有效期至 ${expires}`)

  const elements: Json[] = [
    { tag: 'div', text: { tag: 'lark_md', content: `**要做什么**\n${payload.summary}` } },
  ]
  if (plan.length > 0) {
    const heading = payload.mode === 'explore'
      ? '计划（探索模式：确认前只读）'
      : payload.mode === 'diagnose' ? '计划（诊断模式：确认前只读）' : '计划'
    elements.push({
      tag: 'div',
      text: { tag: 'plain_text', content: `${heading}\n${plan.join('\n')}` },
    })
  }
  if (impact !== '') {
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: `**影响**\n${impact}` } })
  }
  elements.push({ tag: 'hr' })
  elements.push({ tag: 'div', text: { tag: 'lark_md', content: meta.join('\n') } })
  elements.push({
    tag: 'action',
    actions: [
      button('批准', 'primary', actionValue(payload, 'approve')),
      button('拒绝', 'default', actionValue(payload, 'reject')),
      button('看详情', 'default', actionValue(payload, 'details')),
    ],
  })

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: `需要确认 · ${payload.level}` },
    },
    elements,
  }
}

/** Build the decided card (no buttons — the approval is already settled). */
export function buildApprovalResultCard(payload: {
  approvalId: string
  decision: 'approved' | 'rejected' | 'expired'
  decidedAt?: string | null
}): Json {
  const approved = payload.decision === 'approved'
  const expired = payload.decision === 'expired'
  const at = shortTime(payload.decidedAt)
  const content = [`审批 ${payload.approvalId}`]
  if (at !== null) content.push(`更新于 ${at}`)
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: approved ? 'green' : expired ? 'grey' : 'red',
      title: { tag: 'plain_text', content: approved ? '已批准' : expired ? '已过期' : '已拒绝' },
    },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: content.join('\n') } }],
  }
}

function stringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .slice(0, limit)
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Failure receipt card (Slice BT): title, up to three facts, details, and the
 * two text-equivalent actions. Buttons carry `{ action: id }`; they never add a
 * new callback — the backend keeps ignoring unknown card actions.
 */
export function buildTaskResultCard(data: TaskResultCardData): Json {
  const title = stringValue(data.title) || '任务失败'
  const facts = stringList(data.facts, 3)
  const detail = nonEmpty(data.detailRef)
  const actions = Array.isArray(data.actions)
    ? data.actions
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null)
      .map((item) => ({ id: stringValue(item.id), label: stringValue(item.label) }))
      .filter((item) => item.id !== '' && item.label !== '')
      .slice(0, 2)
    : []

  const elements: Json[] = [
    { tag: 'div', text: { tag: 'plain_text', content: title } },
  ]
  if (facts.length > 0) {
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: facts.join('\n') } })
  }
  if (detail !== null) {
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: `详情：${detail}` } })
  }
  if (actions.length > 0) {
    elements.push({
      tag: 'action',
      actions: actions.map((action) => button(action.label, 'default', { action: action.id })),
    })
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'red',
      title: { tag: 'plain_text', content: '任务失败' },
    },
    elements,
  }
}

const SEVERITY_LABELS: Readonly<Record<string, string>> = {
  fail: '失败',
  error: '失败',
  warn: '警告',
  warning: '警告',
}

/** Attention alert card (Slice BT): severity, facts, and a details locator. */
export function buildAlertCard(data: AlertCardData): Json {
  const severity = stringValue(data.severity) || 'warn'
  const label = SEVERITY_LABELS[severity] ?? severity
  const title = stringValue(data.title) || '需要注意'
  const facts = stringList(data.facts, 3)
  const detail = nonEmpty(data.detailRef)
  const template = severity === 'fail' || severity === 'error' ? 'red' : 'orange'

  const elements: Json[] = [
    { tag: 'div', text: { tag: 'plain_text', content: title } },
  ]
  if (facts.length > 0) {
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: facts.join('\n') } })
  }
  if (detail !== null) {
    elements.push({ tag: 'div', text: { tag: 'plain_text', content: `详情：${detail}` } })
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `注意 · ${label}` },
    },
    elements,
  }
}

/** Payload shape produced by ①'s presentation layer (`presentationPayload`). */
export interface PresentationCardPayload {
  readonly card: {
    readonly type: string
    readonly data: Record<string, unknown>
    readonly fallbackText?: string
  }
}

export function isPresentationCardPayload(payload: Json): payload is Json & PresentationCardPayload {
  const record = asRecord(payload)
  const card = asRecord(record?.card)
  return card !== null && typeof card.type === 'string' && asRecord(card.data) !== null
}

/**
 * Maps a neutral card to Feishu JSON; `null` means "no card for this type, use
 * the text fallback". Only implemented types are upgraded — unknown kinds stay
 * text (BT3).
 */
export function buildPresentationCard(type: string, data: Record<string, unknown>): Json | null {
  switch (type) {
    case 'task_result': return buildTaskResultCard(data as TaskResultCardData)
    case 'alert': return buildAlertCard(data as AlertCardData)
    default: return null
  }
}

const MAX_SECTION_CHARS = 600

function clip(value: string): string {
  return value.length <= MAX_SECTION_CHARS ? value : `${value.slice(0, MAX_SECTION_CHARS)}…`
}

function section(title: string, body: string): Json {
  return { tag: 'div', text: { tag: 'lark_md', content: `**${title}**\n${clip(body)}` } }
}

function planLines(plan: Json | undefined): string {
  if (plan === undefined || plan === null) return ''
  if (typeof plan === 'string') return plan
  if (Array.isArray(plan)) {
    return plan
      .slice(0, 8)
      .map((step, index) => `${index + 1}. ${typeof step === 'string' ? step : JSON.stringify(step)}`)
      .join('\n')
  }
  const record = asRecord(plan)
  if (record !== null) {
    return Object.entries(record)
      .slice(0, 8)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join('\n')
  }
  return String(plan)
}

function assertionLines(
  assertions: readonly { kind?: string; status?: string; spec?: Json }[] | undefined,
): string {
  if (assertions === undefined || assertions.length === 0) return ''
  return assertions
    .slice(0, 8)
    .map((item) => {
      const kind = item.kind ?? 'assertion'
      const detail = item.spec === undefined ? '' : ` ${JSON.stringify(item.spec)}`
      const status = item.status === undefined ? '' : `（${item.status}）`
      return `- ${kind}${detail}${status}`
    })
    .join('\n')
}

/**
 * Read-only detail card (Slice L): what the approval is about, why it is risky
 * (risk level, criteria, plan) and where it is in the timeline. It deliberately
 * carries no decision buttons — viewing must never change the approval.
 */
export function buildApprovalDetailCard(payload: ApprovalDetailPayload): Json {
  const task = payload.task ?? null
  const meta = [`审批 ${payload.approvalId}`, `风险 ${payload.level}`]
  const status = payload.status ?? 'pending'
  meta.push(status === 'pending' && (payload.stage ?? 0) > 0 ? '状态 pending（已点一次，待二次确认）' : `状态 ${status}`)
  const requested = shortTime(payload.requestedAt)
  const expires = shortTime(payload.expiresAt)
  const decided = shortTime(payload.decidedAt)
  if (requested !== null) meta.push(`发起 ${requested}`)
  if (expires !== null) meta.push(`有效期至 ${expires}`)
  if (decided !== null) meta.push(`决定 ${decided}${payload.decidedBy === null || payload.decidedBy === undefined ? '' : ` · ${payload.decidedBy}`}`)

  const elements: Json[] = [section('要做什么', payload.summary)]

  if (task !== null) {
    const taskMeta = [
      task.taskRef === null || task.taskRef === undefined ? null : `任务 ${task.taskRef}`,
      task.riskLevel === null || task.riskLevel === undefined ? null : `风险 ${task.riskLevel}`,
      task.status === null || task.status === undefined ? null : `状态 ${task.status}`,
      task.intent === null || task.intent === undefined ? null : `目标 ${task.intent}`,
    ].filter((line): line is string => line !== null)
    if (taskMeta.length > 0) elements.push(section('任务', taskMeta.join('\n')))
  }

  const impact = formatImpact(payload.impact)
  if (impact !== '') elements.push(section('影响', impact))

  const criteria = assertionLines(task?.assertions)
  elements.push(section('判据', criteria === '' ? '未登记可执行判据' : criteria))

  const plan = planLines(task?.plan)
  if (plan !== '') elements.push(section('计划', plan))

  elements.push({ tag: 'hr' })
  elements.push({ tag: 'div', text: { tag: 'lark_md', content: meta.join('\n') } })
  elements.push({
    tag: 'div',
    text: { tag: 'lark_md', content: '_只读视图：查看详情不会改变审批状态，也不会消耗确认次数。_' },
  })

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `审批详情 · ${payload.level}` },
    },
    elements,
  }
}

/**
 * R3 second step (Slice L): the confirmation card replaces the original one.
 * Its primary button carries `decision: 'confirm'`, so only an explicit second
 * action settles the approval; another "approve" click changes nothing.
 */
export function buildApprovalConfirmCard(payload: ApprovalConfirmPayload): Json {
  const expires = shortTime(payload.expiresAt)
  const meta = [`审批 ${payload.approvalId}`, `风险 ${payload.level}`]
  if (expires !== null) meta.push(`有效期至 ${expires}`)

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'red',
      title: { tag: 'plain_text', content: `${payload.level} · 请再次确认` },
    },
    elements: [
      section('要做什么', payload.summary),
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: '这是高风险操作：刚才的「批准」只记录了第一步，**点击「确认执行」才会真正放行**。',
        },
      },
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'lark_md', content: meta.join('\n') } },
      {
        tag: 'action',
        actions: [
          button('确认执行', 'danger', {
            approval_id: payload.approvalId,
            decision: 'confirm',
            nonce: payload.nonce,
          }),
          button('拒绝', 'default', {
            approval_id: payload.approvalId,
            decision: 'reject',
            nonce: payload.nonce,
          }),
        ],
      },
    ],
  }
}
