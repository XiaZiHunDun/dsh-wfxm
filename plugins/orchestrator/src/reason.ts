/**
 * Front-desk reason vocabulary (docs/33 §3.2 P7, slice S-A).
 *
 * Every `note` / `reason` a front-desk outcome carries — and therefore every
 * `route_decisions.reason` the host records for a turn — is built here. Before
 * this module they were free strings (`desk:` / `quick-answer:` / `decision:`
 * / `orchestrator-fallback:` …), so a new branch could invent a spelling that
 * no dashboard, alert or test knew about.
 *
 * Members:
 *
 * - `FRONT_DESK_REASONS` — closed literals.
 * - Four closed families, `prefix:value`, whose value set is the union of the
 *   module that produces them (desk kinds, quick-answer kinds, decision
 *   actions, bypass targets). The `Record<Kind, true>` literals below make the
 *   list exhaustive at compile time: adding a kind without registering it is a
 *   type error.
 * - Four open families (`orchestrator-fallback: <detail>`, `ignored:<reason>`,
 *   `risk-escalated:<reasons>`, `suggestion:<id>`) that carry a free-form
 *   detail which must not be normalised away. The guard only requires a
 *   non-empty suffix.
 *
 * Slice S-B adds one audited suffix: `context:trimmed:<block>[+<block>]`,
 * appended to the note of a model decision when the ContextPack had to drop
 * content (docs/33 §4.4). It is not a reason on its own, so it lives outside
 * `FrontDeskReason` and is validated by `isFrontDeskNote`.
 *
 * `isFrontDeskReason` / `isFrontDeskNote` are the single acceptance rules; the
 * orchestrator suite asserts them over every outcome (docs/33 §六 invariant 2).
 */

import type { RouteTarget } from '@dsh-wfxm/gateway'
import { TRIM_ORDER, type ContextBlockId } from './context-pack.js'
import type { Decision } from './decision.js'
import type { DeskMatch } from './desk.js'
import type { QuickRequestKind } from './quick-answer.js'
import type { StructuredKind } from './structured.js'

/** Closed literal reasons: one per deterministic branch, plus the empty ones. */
export const FRONT_DESK_REASONS = [
  'duplicate',
  'no-thread',
  'ignored',
  'mail-todos',
  'mail-todos-empty',
  'mail-todos-failed',
  'mail-todos-unavailable',
  'calendar-view',
  'calendar-missing',
  'calendar-view-failed',
  'calendar-unavailable',
  'project-switch-blocked',
  'project-query',
  'project-switch',
  'project-switch-missing',
  'memory-unavailable',
  'cross-project-memory-refusal',
  // Slice S-BI: the reply anchor belongs to a task in an archived project.
  'anchor-project-archived',
  'intent-too-long',
  'waiting-input-not-supplement',
  'attach-without-task',
  'task-submit-unavailable',
  'task-cancel-unavailable',
  'task-queue-unavailable',
  // Slice S-P: `plan.compose` 的两个降级分支。它们不是 desk 原子（不来自
  // `matchDeskAction`），所以显式列在这里，不挤进 `DESK_KINDS`。
  'desk:plan-compose-unavailable',
  'desk:plan-compose-partial',
  // Slice S-Q: 预算端口缺失时的降级 note，同样不进 `DESK_KINDS`。
  'desk:budget-set-unavailable',
  // Slice S-V: 喝水写入成功的 note 用能力 ID（`health.log`），与 match kind
  // `health-water` 刻意不同；端口缺失时单独一个降级 note。
  'desk:health-log',
  'desk:health-log-unavailable',
  // Slice S-X: 邮件规则同样用能力 ID（`mail.rule`）作成功 note（注意与 match kind
  // `mail-rule-create` 不同，语料 L30 的 expect 就是这个值）；确认闭环与端口缺失
  // 各一个独立 note。
  'desk:mail-rule',
  'desk:mail-rule-unavailable',
  'desk:mail-rule-resolve',
  'desk:memory-proposal-unavailable',
  'desk:memory-explicit-unavailable',
  // Slice S-AA: 时段批量取消时提醒端口缺失的降级 note（成功 note 走
  // `desk:reminder-cancel-filter`，由 `DESK_KINDS` 统一生成）。
  'desk:reminder-cancel-filter-unavailable',
  // Slice S-U: 第二跳（整理查询结果）失败。第一次查询本身成功，所以不是
  // 查询失败；它是「有数据但没能说清楚」，单独一个字面量便于对账。
  'frontdesk-query-second-hop-invalid',
  // Slice S-BD（docs/33 G4）：多活任务时模型要写（接续 / 停止 / 新建）却没有
  // 指明哪一条，前台改问。只读回答不受影响。
  'ambiguous-task',
] as const

/**
 * `Record<Kind, true>` → runtime member list. The literal is the exhaustive
 * check; the array is what the guard compares against, so the two cannot drift.
 */
function closedFamily<const T extends string>(members: Record<T, true>): readonly T[] {
  return Object.keys(members) as T[]
}

/** S1 rule atoms (`desk.ts`): `<kind>` of `desk:<kind>`. */
export const DESK_KINDS = closedFamily<DeskMatch['kind']>({
  'reminder-list': true,
  'reminder-cancel': true,
  // Slice S-AA: `reminder.filter`（取消一个时段，保留句里那一条）。
  'reminder-cancel-filter': true,
  // Slice S-AM: 按提醒原文片段取消（「取消开会的提醒」）。
  'reminder-cancel-text': true,
  'reminder-create': true,
  'reminder-need-time': true,
  'todo-add': true,
  'todo-list': true,
  'todo-done': true,
  'todo-done-text': true,
  'todo-update': true,
  'todo-query-old': true,
  // J11: 到期事项（账单/订阅/证件/续费）。
  'expiry-create': true,
  'expiry-list': true,
  'expiry-done': true,
  'expiry-delete': true,
  // J8: 网页监控订阅（定时抓取 + diff + 变化通知）。
  'watch-add': true,
  'watch-list': true,
  'watch-delete': true,
  // Slice S-P: `plan.compose`（一条消息同时写待办 + 提醒）。
  'plan-compose': true,
  // Slice S-Q: `finance_budget`（本月/下月分类预算，超支由宿主巡逻提醒）。
  'budget-set': true,
  // Slice S-V: `health.log`（前台直接记饮水几杯）。
  'health-water': true,
  // Slice S-X: 邮件规则订阅（登记「关键词 → 高优先级待办 + 先问我」）。
  'mail-rule-create': true,
  // Slice S-X: 命中确认闭环（「确认 / 忽略 <hitId>」）。
  'mail-rule-resolve': true,
  'memory-proposal-confirm': true,
  'memory-proposal-reject': true,
  'memory-explicit-remember': true,
  'memory-commitment': true,
})

/** Local read-only checks (`quick-answer.ts`): `<kind>` of `quick-answer:<kind>`. */
export const QUICK_ANSWER_KINDS = closedFamily<QuickRequestKind>({
  resources: true,
  tasks: true,
  units: true,
  ports: true,
  logs: true,
})

/** The seven route actions: `<action>` of `decision:<action>`. */
export const DECISION_ACTIONS = closedFamily<Decision['action']>({
  answer: true,
  ack: true,
  ask: true,
  accept: true,
  attach: true,
  ignore: true,
  stop: true,
  // Slice S-U: 第 8 个可选动作；它的成功路径不走 `decision:<action>`，
  // 但契约成员必须在这里穷举，否则编译期就会漏掉。
  query: true,
})

/** Bypass targets ① may resolve before the front desk: `<kind>` of `target:<kind>`. */
export const BYPASS_TARGET_KINDS = closedFamily<Exclude<RouteTarget['kind'], 'orchestrator'>>({
  task: true,
  approval: true,
  control: true,
  project: true,
  eval: true,
  diag: true,
  hint: true,
  unsupported: true,
  ask: true,
  incident: true,
  none: true,
})

/**
 * S-BB（docs/33 G7）：结构化消息的确定性分支。前缀 `structured:`，
 * 后缀就是渠道 wire 家族，审计里一眼能看出「这条为什么没进模型」。
 */
export const STRUCTURED_KINDS = closedFamily<StructuredKind>({
  sticker: true,
  location: true,
  merge_forward: true,
  share_chat: true,
  share_user: true,
  calendar: true,
  vote: true,
  todo: true,
  other: true,
})

interface ClosedFamily {
  name: string
  members: readonly string[]
}

export const CLOSED_REASON_FAMILIES: readonly ClosedFamily[] = [
  { name: 'desk', members: DESK_KINDS },
  { name: 'quick-answer', members: QUICK_ANSWER_KINDS },
  { name: 'decision', members: DECISION_ACTIONS },
  { name: 'target', members: BYPASS_TARGET_KINDS },
  { name: 'structured', members: STRUCTURED_KINDS },
]

/**
 * Prefixes whose suffix is a free-form detail. `orchestrator-fallback: ` keeps
 * the space it has always had in logs; changing it would break existing greps.
 */
export const OPEN_REASON_FAMILIES: readonly string[] = [
  'orchestrator-fallback: ',
  'ignored:',
  'risk-escalated:',
  'suggestion:',
  // Slice S-U: 只读查询的四种结局，后缀是工具名（开放族，白名单扩容不用改词表）。
  'frontdesk-query:',
  'frontdesk-query-empty:',
  'frontdesk-query-unavailable:',
  'frontdesk-query-failed:',
]

export type FrontDeskReason =
  | (typeof FRONT_DESK_REASONS)[number]
  | `desk:${DeskMatch['kind']}`
  | `quick-answer:${QuickRequestKind}`
  | `decision:${Decision['action']}`
  | `target:${Exclude<RouteTarget['kind'], 'orchestrator'>}`
  | `structured:${StructuredKind}`
  | `orchestrator-fallback: ${string}`
  | `ignored:${string}`
  | `risk-escalated:${string}`
  | `suggestion:${string}`
  | `frontdesk-query:${string}`
  | `frontdesk-query-empty:${string}`
  | `frontdesk-query-unavailable:${string}`
  | `frontdesk-query-failed:${string}`

export const deskReason = (kind: DeskMatch['kind']): FrontDeskReason => `desk:${kind}`

export const quickAnswerReason = (kind: QuickRequestKind): FrontDeskReason => `quick-answer:${kind}`

export const decisionReason = (action: Decision['action']): FrontDeskReason => `decision:${action}`

export const targetReason = (kind: Exclude<RouteTarget['kind'], 'orchestrator'>): FrontDeskReason =>
  `target:${kind}`

/** S-BB：结构化消息走了确定性分支（没进模型）。 */
export const structuredReason = (kind: StructuredKind): FrontDeskReason => `structured:${kind}`

/** A failed / rejected decision run: the detail stays free text, the prefix does not. */
export const degradedReason = (detail: string): FrontDeskReason => `orchestrator-fallback: ${detail}`

/** `ignore` without a model-supplied reason is still one auditable value. */
export const ignoredReason = (reason?: string): FrontDeskReason =>
  reason === undefined ? 'ignored' : `ignored:${reason}`

/** Slice S-U: 查询成功（`rows > 0`）。 */
export const queryReason = (tool: string): FrontDeskReason => `frontdesk-query:${tool}`

/** Slice S-U: 查询成功但结果是空的（照着「没查到」回答，不编造）。 */
export const queryEmptyReason = (tool: string): FrontDeskReason => `frontdesk-query-empty:${tool}`

/** Slice S-U: 端口没挂 / 工具不在白名单。 */
export const queryUnavailableReason = (tool: string): FrontDeskReason =>
  `frontdesk-query-unavailable:${tool}`

/** Slice S-U: 端口 `ok:false` / 抛错 / 超时。 */
export const queryFailedReason = (tool: string): FrontDeskReason => `frontdesk-query-failed:${tool}`

export function isFrontDeskReason(value: string): value is FrontDeskReason {
  if ((FRONT_DESK_REASONS as readonly string[]).includes(value)) return true
  for (const family of CLOSED_REASON_FAMILIES) {
    const prefix = `${family.name}:`
    if (!value.startsWith(prefix)) continue
    return family.members.includes(value.slice(prefix.length))
  }
  for (const prefix of OPEN_REASON_FAMILIES) {
    if (!value.startsWith(prefix)) continue
    return value.slice(prefix.length).trim() !== ''
  }
  return false
}

/** Prefix of the audited suffix a trimmed ContextPack appends to a note. */
export const CONTEXT_TRIMMED_PREFIX = 'context:trimmed:'

export type ContextTrimmedReason = `context:trimmed:${string}`

/** `decision:accept; context:trimmed:history+receipt` (docs/33 §4.4). */
export type FrontDeskNote = FrontDeskReason | `${FrontDeskReason}; ${ContextTrimmedReason}`

export const contextTrimmedReason = (blocks: readonly ContextBlockId[]): ContextTrimmedReason =>
  `${CONTEXT_TRIMMED_PREFIX}${blocks.join('+')}`

/**
 * Append the trimmed blocks in `TRIM_ORDER` (so two turns that lost the same
 * content spell the note the same way). No blocks → the reason unchanged.
 */
export function withContextTrim(note: FrontDeskReason, blocks: readonly ContextBlockId[]): FrontDeskNote {
  const ordered = TRIM_ORDER.filter((block) => blocks.includes(block))
  if (ordered.length === 0) return note
  return `${note}; ${contextTrimmedReason(ordered)}`
}

/** Accepts a single reason or one reason plus its `context:trimmed:` suffix. */
export function isFrontDeskNote(value: string): boolean {
  const marker = `; ${CONTEXT_TRIMMED_PREFIX}`
  const at = value.indexOf(marker)
  if (at < 0) return isFrontDeskReason(value)
  if (!isFrontDeskReason(value.slice(0, at))) return false
  const blocks = value.slice(at + marker.length).split('+')
  return blocks.length > 0 && blocks.every((block) => (TRIM_ORDER as readonly string[]).includes(block))
}
