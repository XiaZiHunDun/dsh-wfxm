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
  'intent-too-long',
  'waiting-input-not-supplement',
  'attach-without-task',
  'task-submit-unavailable',
  'task-cancel-unavailable',
  'task-queue-unavailable',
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
  'reminder-create': true,
  'reminder-need-time': true,
  'todo-add': true,
  'todo-list': true,
  'todo-done': true,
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

interface ClosedFamily {
  name: string
  members: readonly string[]
}

export const CLOSED_REASON_FAMILIES: readonly ClosedFamily[] = [
  { name: 'desk', members: DESK_KINDS },
  { name: 'quick-answer', members: QUICK_ANSWER_KINDS },
  { name: 'decision', members: DECISION_ACTIONS },
  { name: 'target', members: BYPASS_TARGET_KINDS },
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
]

export type FrontDeskReason =
  | (typeof FRONT_DESK_REASONS)[number]
  | `desk:${DeskMatch['kind']}`
  | `quick-answer:${QuickRequestKind}`
  | `decision:${Decision['action']}`
  | `target:${Exclude<RouteTarget['kind'], 'orchestrator'>}`
  | `orchestrator-fallback: ${string}`
  | `ignored:${string}`
  | `risk-escalated:${string}`
  | `suggestion:${string}`

export const deskReason = (kind: DeskMatch['kind']): FrontDeskReason => `desk:${kind}`

export const quickAnswerReason = (kind: QuickRequestKind): FrontDeskReason => `quick-answer:${kind}`

export const decisionReason = (action: Decision['action']): FrontDeskReason => `decision:${action}`

export const targetReason = (kind: Exclude<RouteTarget['kind'], 'orchestrator'>): FrontDeskReason =>
  `target:${kind}`

/** A failed / rejected decision run: the detail stays free text, the prefix does not. */
export const degradedReason = (detail: string): FrontDeskReason => `orchestrator-fallback: ${detail}`

/** `ignore` without a model-supplied reason is still one auditable value. */
export const ignoredReason = (reason?: string): FrontDeskReason =>
  reason === undefined ? 'ignored' : `ignored:${reason}`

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
