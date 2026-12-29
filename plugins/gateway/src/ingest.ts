/**
 * Inbound ingest: admission → dedup → thread anchor → triage → route.
 *
 * Order is fixed by docs/11 §5.3 and §13.3: an unpaired identity is rejected
 * before triage, an approval answer / structured control command bypasses the
 * model entirely, and a message that hits a task anchor is delivered to that
 * task instead of the foreground orchestrator.
 *
 * Module ① never reads ⑤'s tables: anchors come from the read-only view
 * `v_task_anchors` (docs/15 §9.5), and delivery to a task is left to ⑤ (the
 * result carries the target; this slice records the disposition only).
 */

import {
  type Actor,
  type InboxItem,
  type InboxKind,
  type Json,
  type JsonObject,
  type RouteDecision,
  type ThreadRecord,
} from './model.js'
import type { GatewayStore } from './store.js'
import {
  parseCardAction,
  type ApprovalAnswerOutcome,
  type ApprovalAnswerPort,
  type ApprovalAnswerReport,
  type ApprovalDetailOutcome,
  type ApprovalDetailPort,
} from './approval.js'
import { relayToTask, type TaskRelayPort, type TaskRelayReport } from './task-relay.js'
import { parseEvalCommand, type EvalCommand } from './eval-command.js'
import { parseDiagCommand, type DiagCommand } from './diag-command.js'
import {
  controlGlobally,
  controlTask,
  type GlobalControlPort,
  type GlobalControlReport,
  type TaskControlPort,
  type TaskControlReport,
} from './task-control.js'
import { wakeTask, type GrantCheckPort, type TaskWakePort, type WakeReport } from './wake.js'
import type { AdmissionPort, AdmissionRejectCode } from './admission.js'
import {
  listProjectChoices,
  parseProjectCommand,
  parseProjectDirective,
  parseProjectMention,
  resolveProject,
  type ProjectChoice,
  type ProjectLookupPort,
  type ProjectResolution,
} from './project-resolver.js'
import { inboundText } from './text.js'
import { classifyInbound, isConversationalInbound, type InboundClass } from './protocol.js'

export type TriageIntent =
  | 'approval_answer'
  | 'control'
  | 'event'
  | 'chat'
  | 'command'
  | 'unsupported'

export const TRIAGE_INTENTS: readonly TriageIntent[] = [
  'approval_answer',
  'control',
  'event',
  'chat',
  'command',
  'unsupported',
]

/** Structured control commands that bypass the model (11 §5.3). */
export const CONTROL_COMMANDS: readonly string[] = [
  'stop',
  'pause',
  'resume',
  'rollback',
  'status',
  'halt',
  'resume_all',
  'status_all',
]

/**
 * H4: global stop never animates a task, so it may be sent bare (no task ref).
 * `status_all` exists so "全局状态" is distinguishable from an anchored status.
 */
const GLOBAL_ALIASES: Record<string, 'halt' | 'resume_all' | 'status_all'> = {
  halt: 'halt',
  'stop all': 'halt',
  'stop-all': 'halt',
  resume_all: 'resume_all',
  'resume-all': 'resume_all',
  'resume all': 'resume_all',
  status_all: 'status_all',
  'status all': 'status_all',
  'status-all': 'status_all',
  全局停止: 'halt',
  全部停止: 'halt',
  停止全部: 'halt',
  全局恢复: 'resume_all',
  全部恢复: 'resume_all',
  恢复全部: 'resume_all',
  全局状态: 'status_all',
}

/**
 * Owner-facing aliases for a bare chat command. Chinese is the product language,
 * and the stall notice tells the owner to reply `停止 <ref>` — without these the
 * message would be routed as a new task instead of a control frame.
 */
const CONTROL_ALIASES: Record<string, string> = {
  stop: 'stop',
  pause: 'pause',
  resume: 'resume',
  rollback: 'rollback',
  status: 'status',
  停止: 'stop',
  暂停: 'pause',
  继续: 'resume',
  恢复: 'resume',
  回滚: 'rollback',
  状态: 'status',
  // Prompt examples use these phrasings; without aliases they were routed as
  // supplements to the live task and restarted it instead of stopping it.
  停止任务: 'stop',
  停止这个任务: 'stop',
  取消任务: 'stop',
  取消这个任务: 'stop',
  停掉: 'stop',
  停掉任务: 'stop',
  停掉这个任务: 'stop',
  // 2026-12-03 真机：「先停一下」是最自然的手机口语，但此前被当作补充指令
  // 重启任务（随后 stale-lease 失败）。整句匹配，仍不会误伤「先停一下手头的事」。
  先停一下: 'stop',
  先停下: 'stop',
  先停下来: 'stop',
  先停: 'stop',
  停一下: 'stop',
  停下: 'stop',
  停下来: 'stop',
}

export type BypassReason =
  | 'duplicate'
  | 'unpaired'
  | 'pairing'
  | 'approval'
  | 'control'
  | 'project'
  | 'eval'
  | 'diag'
  | 'system-message'
  | 'system-event'
  | 'unsupported-type'
  | 'task-anchor'
  | 'ambiguous-task'
  | 'ambiguous-project'
  | 'unknown-command'
  | 'incident-report'
  | 'channel-not-allowed'
  /** 2026-12-18 G1 的历史码，仍出现在旧审计行里。 */
  | 'group-chat-unsupported'
  | 'group-not-mentioned'
  | 'group-not-owner'
  | 'rate-limited'
  | 'content-too-large'

export type RouteTarget =
  | { kind: 'orchestrator'; sessionKind: 'orchestrator' }
  | { kind: 'task'; taskId: string }
  | { kind: 'approval' }
  | { kind: 'control'; command: string; taskId?: string }
  | {
    kind: 'project'
    command: 'use' | 'list'
    projectId: string | null
    name: string | null
    candidates: ProjectChoice[]
  }
  | { kind: 'eval'; command: EvalCommand }
  | { kind: 'diag'; command: DiagCommand }
  | { kind: 'hint' }
  | { kind: 'unsupported'; messageType: string | null }
  | { kind: 'ask'; candidates: string[] }
  | { kind: 'incident'; ref: string; taskId?: string }
  | { kind: 'none' }

export interface FollowUpResolution {
  /** False when ⑤ has not created `v_task_anchors` yet; callers fail soft. */
  available: boolean
  taskId: string | null
  status: string | null
  round: number | null
  /** Frozen project of the anchored task (⑤ v4); null when ⑤ has not recorded one. */
  projectId: string | null
  /** More than one live / wakeable task in the chat: ask which one. */
  ambiguous: boolean
  candidates: string[]
  matchedBy: 'anchor' | 'single-live' | 'single-wakeable' | null
  /** A finished task may only be woken after Grant re-verification (AR37). */
  requiresGrantCheck: boolean
}

export interface FollowUpQuery {
  channelId: string
  chatId: string
  threadId?: string | null
  replyToMsgId?: string | null
  /**
   * S-BH (docs/33 G4 / docs/27 P-14): the project this turn resolved to. A live
   * task frozen to another project is new work, not a candidate; an unknown
   * project on either side keeps the old behaviour.
   */
  projectId?: string | null
  /** Anchoring a paused task is only correct for structured control frames. */
  includePaused?: boolean
  /**
   * Only structured control frames may fall back to "the only finished task in
   * this chat". Chat text must use an explicit reply anchor, otherwise every new
   * message becomes a wake attempt (2026-11-27 实测噪音).
   */
  includeSingleFinished?: boolean
}

export interface IngestInboundInput {
  channelId: string
  msgId: string
  /** Channel identity (Feishu open_id); absent means unpaired. */
  externalUserId?: string | null
  kind?: InboxKind
  content: Json
  chatId?: string | null
  /** G1: channel chat type (`p2p` / `group`); absent = unknown, no gate. */
  chatType?: string | null
  /** S-BS: 这条消息是否 @ 了机器人；群聊准入只认 `true`。 */
  mentionedBot?: boolean | null
  topicId?: string | null
  rootMsgId?: string | null
  replyToMsgId?: string | null
  projectId?: string | null
  now?: Date
}

/** A model-backed triage may return `null` to fall back to `defaultTriage`. */
export type TriageClassifier = (
  input: IngestInboundInput,
) => TriageIntent | null | Promise<TriageIntent | null>

export interface IngestDeps {
  store: GatewayStore
  classify?: TriageClassifier
  /** Host-composed relay onto ⑤'s module API; absent means routing only. */
  relay?: TaskRelayPort | null
  /** Host-composed control onto ⑤'s `task_control`; absent means routing only. */
  control?: TaskControlPort | null
  /** H4: host-composed global stop (no task anchor); absent means unavailable. */
  global?: GlobalControlPort | null
  /** Host-composed re-check onto ③'s `verify` (AR37); absent = never wake. */
  grantCheck?: GrantCheckPort | null
  /** Host-composed wake onto ⑤'s `wakeTask` (AR37); absent = never wake. */
  wake?: TaskWakePort | null
  /** Host-composed read onto ⑥'s project API (11 §5.3.1); absent means anchor-only. */
  project?: ProjectLookupPort | null
  /** Host-composed answer onto ③'s `approvals.answer`; absent = approvals unwired. */
  approval?: ApprovalAnswerPort | null
  /** Host-composed read onto ③/⑤ for the read-only "details" button. */
  approvalDetails?: ApprovalDetailPort | null
  /** H2: channel allowlist / per-subject rate limit / payload cap. Absent = allow. */
  admission?: AdmissionPort | null
  /**
   * Slice AO.1: identical plain-text messages in one thread inside this window
   * are treated as duplicates (default 60s, `0` disables). Guards against a
   * client retry/double-send being mistaken for a supplement and aborting the
   * live attempt.
   */
  duplicateWindowMs?: number
  /**
   * 15 §9.6: does this text read like a supplement to a `waiting_input` task?
   * Host-composed from ⑤'s rule (`isSupplementForLiveInput`). Absent keeps the
   * old anchor-always behaviour; a `false` answer sends the message to the front
   * desk instead of relaying it into a parked task that would never consume it.
   */
  supplementCheck?: ((text: string, status: string) => boolean) | null
  /**
   * Slice AS: does this text belong to the deterministic front-desk rules
   * (reminder cancel/list/create, todo, ...)? Host-composed from
   * `matchDeskAction`. A `true` answer keeps the message out of a live task even
   * while it is `running`: 「取消第 1 条提醒」 must not be appended as a
   * supplement, which would abort and restart the attempt (2026-12-17 真机).
   */
  deskCommandCheck?: ((text: string) => boolean) | null
}

export interface IngestResult {
  inbox: InboxItem
  duplicate: boolean
  actor: Actor | null
  thread: ThreadRecord | null
  intent: TriageIntent | null
  target: RouteTarget
  bypassReason: BypassReason | null
  disposition: RouteDecision | null
  followUp: FollowUpResolution | null
  /** Present when the message hit a task anchor (delivery to ⑤). */
  relay?: TaskRelayReport | null
  /** Present for a structured control command (stop / pause / resume / status). */
  control?: TaskControlReport | null
  /** Present for H4 global halt / resume / status. */
  global?: GlobalControlReport | null
  /** Present when a finished task was considered for a wake (AR37). */
  wake?: WakeReport | null
  /** Which project this turn was bound to, and how (11 §5.3.1). */
  project?: ProjectResolution | null
  /** Present for an approval card action, whether or not ③ accepted it. */
  approval?: ApprovalAnswerOutcome | null
  /** Present for the read-only "details" button; never a decision. */
  details?: ApprovalDetailOutcome | null
  /** `triage-unavailable` / `relay-unavailable` / `control-unavailable` / `wake-unavailable` / `approval-unavailable`. */
  error:
    | 'triage-unavailable'
    | 'relay-unavailable'
    | 'control-unavailable'
    | 'wake-unavailable'
    | 'approval-unavailable'
    | null
}

const LIVE_STATUSES: readonly string[] = [
  'queued',
  'running',
  'waiting_input',
  'waiting_approval',
  // `paused` only anchors when the inbound *is* a control frame: there is no chat
  // entry to resume/stop one, so a plain message must start a new task instead of
  // queueing into a task that can never run again (2026-11-13 实测).
  'paused',
]

const WAKEABLE_STATUSES: readonly string[] = ['succeeded']

/**
 * 2026-12-29 真机：线程里有 live 任务时，跨项目切换会被前台以
 * `project-switch-blocked` 拦下。拦截时不能先把线程/会话/记忆项目粘性改掉，
 * 否则回复说“未切换”而粘性已变。这里只读 `v_task_anchors`，与前台判定同源。
 */
function hasLiveTaskInOtherProject(
  store: GatewayStore,
  query: { channelId: string; chatId: string; threadId: string },
  targetProjectId: string,
): boolean {
  const threadIds: string[] = [query.threadId]
  for (const thread of store.listThreads({
    channelId: query.channelId,
    chatId: query.chatId,
    limit: 200,
  })) {
    if (!threadIds.includes(thread.id)) threadIds.push(thread.id)
  }
  for (const threadId of threadIds) {
    for (const anchor of store.listTaskAnchors(threadId)) {
      if (anchor.status === null || !LIVE_STATUSES.includes(anchor.status)) continue
      if (anchor.projectId === null || anchor.projectId === '') continue
      if (anchor.projectId !== targetProjectId) return true
    }
  }
  return false
}

function isJsonObject(value: Json): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function controlCommand(content: Json): string | null {
  if (!isJsonObject(content)) return null
  for (const key of ['control', 'command']) {
    const value = content[key]
    if (typeof value === 'string' && CONTROL_COMMANDS.includes(value)) return value
  }
  // A bare chat command (`停止 <ref>` / `stop <ref>`): the whole message must be
  // the command plus an optional task ref, so a sentence that merely mentions
  // 停止 still goes to the model instead of stopping something by accident.
  const text = content.text
  if (typeof text === 'string') {
    // H4: global stop/resume/status is a whole-message phrase, never a prefix,
    // so "停止一下手头的事" still goes to the model.
    const trimmed = text.trim()
    // Owners type sentence punctuation naturally ("停止。" / "stop."). Strip it
    // before whole-message matching so it stays a control frame instead of being
    // treated as a supplement to the live task (2026-12-03 真机).
    const clean = trimmed.replace(/[。．.!！?？,，;；、\s]+$/u, '')
    const global = GLOBAL_ALIASES[clean] ?? GLOBAL_ALIASES[clean.toLowerCase()]
    if (global !== undefined) return global
    // English may stand alone (`stop`). For Chinese, 停止/暂停/状态 may also stand
    // alone: a whole message of just "停止" is a stop, not a supplement (2026-11-27
    // 实测：它被当成补充指令，任务重跑后还以 succeeded 回执「已按停止终止」).
    // 继续/恢复 stay ref-only — "继续" alone is ordinary chat.
    const english = /^\s*(stop|pause|resume|rollback|status)(?:\s+[A-Za-z0-9_-]{4,})?\s*$/i.exec(clean)
    const bareChinese = /^\s*(停止|暂停|状态|停掉(?:这个)?任务|停掉|停止(?:这个)?任务|取消(?:这个)?任务|先停(?:一下|下|下来)?|停(?:一下|下|下来))\s*$/u.exec(clean)
    const chinese = /^\s*(停止|暂停|继续|恢复|回滚|状态)\s+[A-Za-z0-9_-]{4,}\s*$/u.exec(clean)
    const token = english?.[1] ?? bareChinese?.[1] ?? chinese?.[1]
    if (token !== undefined) {
      const canonical = CONTROL_ALIASES[token] ?? CONTROL_ALIASES[token.toLowerCase()]
      if (canonical !== undefined) return canonical
    }
  }
  return null
}

/** `rollback` only: the step to undo; absent = whole task. */
function controlCheckpointId(content: Json): string | null {
  if (!isJsonObject(content)) return null
  const value = content.checkpointId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function textOf(content: Json): string | null {
  if (!isJsonObject(content)) return null
  const text = content.text
  return typeof text === 'string' ? text : null
}

/** Wire type declared by the channel (`content.messageType`), for audit copy. */
function messageTypeOf(content: Json): string | null {
  if (!isJsonObject(content)) return null
  const messageType = content.messageType
  return typeof messageType === 'string' && messageType !== '' ? messageType : null
}

/**
 * docs/29 D3: quoting a failed outbox message and saying it broke is a report,
 * not a new task. It must run before triage so the model never sees it.
 */
const INCIDENT_REPORT_PATTERN = /有问题|报错|出错|上报|失败了|没反应|怎么回事|什么情况/

function incidentReportFor(
  store: GatewayStore,
  input: IngestInboundInput,
  messageText: string | null,
): { ref: string; taskId: string | null } | null {
  const replyTo = input.replyToMsgId
  if (replyTo === undefined || replyTo === null || replyTo === '') return null
  if (messageText === null || !INCIDENT_REPORT_PATTERN.test(messageText)) return null
  const quoted = store.findOutboxByExternalMsgId(replyTo)
  if (quoted === null || !isJsonObject(quoted.payload)) return null
  const ref = quoted.payload.incidentRef
  if (typeof ref !== 'string' || ref === '') return null
  const payloadTaskId = quoted.payload.taskId
  const taskId = typeof payloadTaskId === 'string' && payloadTaskId !== ''
    ? payloadTaskId
    : quoted.taskId
  return { ref, taskId }
}

/**
 * docs/14 §四 pairing handshake: an unpaired `/bind <code>` message consumes a
 * one-time code and binds the identity. Returns the bound actor on success;
 * `null` for "not a bind attempt" and for any failure (the caller then falls
 * through to the silent reject — no oracle about the pairing system).
 */
function tryConsumePairingCode(store: GatewayStore, input: IngestInboundInput): Actor | null {
  if (input.externalUserId === undefined || input.externalUserId === null) return null
  const text = textOf(input.content)
  if (text === null) return null
  const match = /^\s*\/bind\s+([A-Za-z0-9][A-Za-z0-9-]*)\s*$/.exec(text)
  if (match === null || match[1] === undefined) return null
  try {
    const { actor } = store.consumePairingCode({
      code: match[1],
      channelId: input.channelId,
      externalUserId: input.externalUserId,
    })
    return actor
  } catch {
    return null
  }
}

/**
 * H2: admission refusals still land in the inbox and `route_decisions` (audit),
 * but never reach triage, the model, or an outbox reply.
 */
function admissionRejection(
  store: GatewayStore,
  inbox: InboxItem,
  code: AdmissionRejectCode,
  reason: string,
  actor: Actor | null,
  thread: ThreadRecord | null,
): IngestResult {
  const rejected = store.updateInboxStatus(inbox.id, 'rejected', code)
  const disposition = store.appendRouteDecision({
    triggerId: rejected.id,
    action: 'ignore',
    reason: `admission: ${reason}`,
    threadId: thread?.id ?? null,
  })
  return {
    inbox: rejected,
    duplicate: false,
    actor,
    thread,
    intent: null,
    target: { kind: 'none' },
    bypassReason: code,
    disposition,
    followUp: null,
    error: null,
  }
}

/** Deterministic, protocol-agnostic triage (11 §5.3); a model may override it. */
export function defaultTriage(input: IngestInboundInput): TriageIntent {
  if (input.kind === 'card_action') return 'approval_answer'
  if (input.kind === 'control') return 'control'
  const inboundClass = classifyInbound(input)
  if (inboundClass === 'system') return 'event'
  if (inboundClass === 'unmapped') return 'unsupported'
  if (isJsonObject(input.content)) {
    if (typeof input.content.event === 'string' || input.content.type === 'event') return 'event'
    if (controlCommand(input.content) !== null) return 'control'
    const text = input.content.text
    if (typeof text === 'string' && text.trim().startsWith('/')) return 'command'
  }
  return 'chat'
}

interface AnchorAggregate {
  taskId: string
  status: string | null
  round: number | null
  projectId: string | null
  anchors: Set<string>
}

/** S-BH: a task frozen to another project must not be offered as a candidate. */
function projectMismatch(
  entry: AnchorAggregate,
  projectId: string | null | undefined,
): boolean {
  return typeof projectId === 'string' && projectId !== ''
    && entry.projectId !== null
    && entry.projectId !== projectId
}

/**
 * Resolve a follow-up against the live task anchors of a chat (13 §3.3).
 * Isolated anchors beat "the only live task"; without an anchor a single live
 * task is still unambiguous, two or more require asking. A *finished* task is
 * only wakeable through an explicit reply anchor — never through "it is the
 * only one". Nothing is inferred from the text itself (13 §3.3 硬规则).
 */
export function resolveFollowUp(
  store: GatewayStore,
  query: FollowUpQuery,
): FollowUpResolution {
  if (!store.hasTaskAnchorView()) {
    return {
      available: false,
      taskId: null,
      status: null,
      round: null,
      projectId: null,
      ambiguous: false,
      candidates: [],
      matchedBy: null,
      requiresGrantCheck: false,
    }
  }

  const threadIds: string[] = []
  if (query.threadId !== undefined && query.threadId !== null && query.threadId !== '') {
    threadIds.push(query.threadId)
  }
  for (const thread of store.listThreads({
    channelId: query.channelId,
    chatId: query.chatId,
    limit: 200,
  })) {
    if (!threadIds.includes(thread.id)) threadIds.push(thread.id)
  }

  const anchors = new Map<string, AnchorAggregate>()
  for (const threadId of threadIds) {
    for (const anchor of store.listTaskAnchors(threadId)) {
      const existing = anchors.get(anchor.taskId)
      if (existing === undefined) {
        anchors.set(anchor.taskId, {
          taskId: anchor.taskId,
          status: anchor.status,
          round: anchor.round,
          projectId: anchor.projectId ?? null,
          anchors: new Set(anchor.anchorMsgId === null ? [] : [anchor.anchorMsgId]),
        })
      } else if (anchor.anchorMsgId !== null) {
        existing.anchors.add(anchor.anchorMsgId)
        if (existing.projectId === null) existing.projectId = anchor.projectId ?? null
      }
    }
  }

  const all = [...anchors.values()]

  if (query.replyToMsgId !== undefined && query.replyToMsgId !== null && query.replyToMsgId !== '') {
    const hit = all.find((entry) => entry.anchors.has(query.replyToMsgId as string))
    if (hit !== undefined) {
      return {
        available: true,
        taskId: hit.taskId,
        status: hit.status,
        round: hit.round,
        projectId: hit.projectId,
        ambiguous: false,
        candidates: [hit.taskId],
        matchedBy: 'anchor',
        requiresGrantCheck: hit.status !== null && WAKEABLE_STATUSES.includes(hit.status),
      }
    }
  }

  const live = all.filter((entry) => entry.status !== null
    && LIVE_STATUSES.includes(entry.status)
    && (entry.status !== 'paused' || query.includePaused === true)
    && !projectMismatch(entry, query.projectId))
  if (live.length === 1) {
    return {
      available: true,
      taskId: live[0].taskId,
      status: live[0].status,
      round: live[0].round,
      projectId: live[0].projectId,
      ambiguous: false,
      candidates: [live[0].taskId],
      matchedBy: 'single-live',
      requiresGrantCheck: false,
    }
  }
  if (live.length > 1) {
    return {
      available: true,
      taskId: null,
      status: null,
      round: null,
      projectId: null,
      ambiguous: true,
      candidates: live.map((entry) => entry.taskId),
      matchedBy: null,
      requiresGrantCheck: false,
    }
  }

  // A finished task is **not** guessed from "the only one in this chat": every
  // unanchored message would otherwise become a wake attempt (and, when denied,
  // a noisy "无权继续任务 X" bubble). 2026-11-27 实测：线程里只有一条已结束任务
  // 时，新任务消息先被当成唤醒。Chat text now requires an explicit reply anchor
  // (the `replyToMsgId` branch above); structured control frames opt in below.
  if (query.includeSingleFinished === true) {
    const wakeable = all.filter(
      (entry) => entry.status !== null && WAKEABLE_STATUSES.includes(entry.status),
    )
    if (wakeable.length === 1) {
      return {
        available: true,
        taskId: wakeable[0].taskId,
        status: wakeable[0].status,
        round: wakeable[0].round,
        projectId: wakeable[0].projectId,
        ambiguous: false,
        candidates: [wakeable[0].taskId],
        matchedBy: 'single-wakeable',
        requiresGrantCheck: true,
      }
    }
    if (wakeable.length > 1) {
      return {
        available: true,
        taskId: null,
        status: null,
        round: null,
        projectId: null,
        ambiguous: true,
        candidates: wakeable.map((entry) => entry.taskId),
        matchedBy: null,
        requiresGrantCheck: false,
      }
    }
  }


  return {
    available: true,
    taskId: null,
    status: null,
    round: null,
    projectId: null,
    ambiguous: false,
    candidates: [],
    matchedBy: null,
    requiresGrantCheck: false,
  }
}

const ORCHESTRATOR: RouteTarget = { kind: 'orchestrator', sessionKind: 'orchestrator' }

const DEFAULT_DUPLICATE_WINDOW_MS = 60_000

/**
 * True when this message repeats the immediately previous user message in the
 * same thread inside the window. The current row is already stored, so history
 * ends with it; compare the last two user turns.
 */
function repeatsPrevious(
  store: GatewayStore,
  threadId: string | null,
  text: string | null,
  now: Date,
  windowMs: number,
): boolean {
  if (threadId === null || text === null || text === '' || windowMs <= 0) return false
  const users = store.threadHistory(threadId, 6).filter((turn) => turn.role === 'user')
  if (users.length < 2) return false
  const last = users[users.length - 1]
  const previous = users[users.length - 2]
  if (last.text !== text || previous.text !== text) return false
  const delta = now.getTime() - Date.parse(previous.at)
  return Number.isFinite(delta) && delta >= 0 && delta <= windowMs
}

function lastDecision(store: GatewayStore, triggerId: string): RouteDecision | null {
  const decisions = store.listRouteDecisions({ triggerId })
  return decisions.length === 0 ? null : decisions[decisions.length - 1]
}

function duplicateResult(store: GatewayStore, inbox: InboxItem): IngestResult {
  return {
    inbox,
    duplicate: true,
    actor: inbox.actorId === null ? null : store.getActor(inbox.actorId),
    thread: inbox.threadId === null ? null : store.getThread(inbox.threadId),
    intent: null,
    target: { kind: 'none' },
    bypassReason: 'duplicate',
    disposition: lastDecision(store, inbox.id),
    followUp: null,
    error: null,
  }
}

/**
 * Normalize one inbound message. The row is stored before anything else so a
 * replay can never be processed twice (AR28) and an unpaired identity is still
 * auditable.
 */
export async function ingestInbound(
  deps: IngestDeps,
  input: IngestInboundInput,
): Promise<IngestResult> {
  const { store } = deps
  const now = input.now ?? new Date()

  const existing = store.findInbox(input.channelId, input.msgId)
  if (existing !== null) return duplicateResult(store, existing)

  const resolved = input.externalUserId === undefined || input.externalUserId === null
    ? null
    : store.resolveActor(input.channelId, input.externalUserId)

  // Unpaired: silent reject, but the row and the reason are kept (11 §5.3).
  if (resolved === null) {
    const stored = store.acceptInbound({
      channelId: input.channelId,
      msgId: input.msgId,
      ...input.kind === undefined ? {} : { kind: input.kind },
      actorId: null,
      content: input.content,
      chatId: input.chatId ?? null,
      threadId: null,
      replyToMsgId: input.replyToMsgId ?? null,
    })
    if (stored.duplicate) return duplicateResult(store, stored.inbox)

    // H2: limit/flood control applies before a pairing code can be claimed.
    // S-BS: 未配对的身份还不知道是不是 owner，群聊按「不是 owner」处理。
    const gate = deps.admission?.check({
      channelId: input.channelId,
      subject: input.externalUserId ?? 'anonymous',
      subjectKind: null,
      content: input.content,
      chatType: input.chatType ?? null,
      mentionedBot: input.mentionedBot ?? null,
      now,
    })
    if (gate !== undefined && !gate.admit) {
      return admissionRejection(
        store,
        stored.inbox,
        gate.code ?? 'channel-not-allowed',
        gate.reason ?? 'admission refused',
        null,
        null,
      )
    }

    // docs/14 §四: an unpaired identity may claim a one-time pairing code with
    // `/bind <code>`. Any failure (unknown / expired / consumed code) falls
    // through to the same silent reject — the channel must not learn whether
    // a pairing system exists.
    const pairedActor = tryConsumePairingCode(store, input)
    if (pairedActor !== null) {
      const done = store.updateInboxStatus(stored.inbox.id, 'done')
      const disposition = store.appendRouteDecision({
        triggerId: done.id,
        action: 'accept',
        // Never include the code itself; it lives only in the inbox row (audit).
        reason: `pairing code consumed; identity bound to actor ${pairedActor.id}`,
        threadId: null,
      })
      return {
        inbox: done,
        duplicate: false,
        actor: pairedActor,
        thread: null,
        intent: null,
        target: { kind: 'none' },
        bypassReason: 'pairing',
        disposition,
        followUp: null,
        error: null,
      }
    }

    const rejected = store.updateInboxStatus(stored.inbox.id, 'rejected', 'unpaired')
    const disposition = store.appendRouteDecision({
      triggerId: rejected.id,
      action: 'ignore',
      reason: 'unpaired identity: silent reject (audit only)',
      threadId: null,
    })
    return {
      inbox: rejected,
      duplicate: false,
      actor: null,
      thread: null,
      intent: null,
      target: { kind: 'none' },
      bypassReason: 'unpaired',
      disposition,
      followUp: null,
      error: null,
    }
  }

  const thread = input.chatId === undefined || input.chatId === null
    ? null
    : store.resolveThread({
      channelId: input.channelId,
      chatId: input.chatId,
      topicId: input.topicId ?? null,
      rootMsgId: input.rootMsgId ?? null,
      projectId: input.projectId ?? null,
      chatType: input.chatType ?? null,
      now,
    })

  const stored = store.acceptInbound({
    channelId: input.channelId,
    msgId: input.msgId,
    ...input.kind === undefined ? {} : { kind: input.kind },
    actorId: resolved.actor.id,
    content: input.content,
    chatId: input.chatId ?? null,
    threadId: thread?.id ?? null,
    replyToMsgId: input.replyToMsgId ?? null,
  })
  if (stored.duplicate) return duplicateResult(store, stored.inbox)
  const inbox = stored.inbox
  const threadId = thread?.id ?? null
  const inboundClass: InboundClass = classifyInbound(input)

  // Slice AO.1: a client retry (new msg id, same text) must not be mistaken for
  // a supplement — that would abort a healthy running attempt. Only plain
  // messages can be duplicates; controls and card actions are always handled.
  const duplicateWindowMs = deps.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS
  const messageText = (input.kind ?? 'message') === 'message' && isConversationalInbound(inboundClass)
    ? inboundText(input.content)
    : null
  if (repeatsPrevious(store, threadId, messageText, now, duplicateWindowMs)) {
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: 'ignore',
      reason: `duplicate content within ${Math.round(duplicateWindowMs / 1000)}s`,
      threadId,
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'done'),
      duplicate: true,
      actor: resolved.actor,
      thread,
      intent: null,
      target: { kind: 'none' },
      bypassReason: 'duplicate',
      disposition,
      followUp: null,
      error: null,
    }
  }

  // docs/29 D3: a quote of a failed message plus a "it broke" phrase is an
  // incident report. Acknowledge it here; never send it through the model.
  const incident = incidentReportFor(store, input, messageText)
  if (incident !== null) {
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: 'ack',
      reason: `incident-report:quote ${incident.ref}`,
      threadId,
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'triaged'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent: null,
      target: {
        kind: 'incident',
        ref: incident.ref,
        ...incident.taskId === null ? {} : { taskId: incident.taskId },
      },
      bypassReason: 'incident-report',
      disposition,
      followUp: null,
      error: null,
    }
  }

  // H2: channel allowlist, per-actor rate limit and payload cap run before
  // triage; a refusal is audited and never reaches the model.
  const gate = deps.admission?.check({
    channelId: input.channelId,
    subject: resolved.actor.id,
    subjectKind: resolved.actor.kind,
    content: input.content,
    chatType: input.chatType ?? null,
    mentionedBot: input.mentionedBot ?? null,
    now,
  })
  if (gate !== undefined && !gate.admit) {
    return admissionRejection(
      store,
      inbox,
      gate.code ?? 'channel-not-allowed',
      gate.reason ?? 'admission refused',
      resolved.actor,
      thread,
    )
  }

  // Protocol classes that must never reach the model (docs/14 §三 · protocol.ts):
  // - `system`: recall / reaction / membership changes update context only; they
  //   are never answered (a reply to a recall is noise).
  // - `unmapped`: an unregistered wire type is audited and answered exactly once;
  //   turning it into a task or a supplement would act on content we cannot read.
  if (inboundClass === 'system') {
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: 'ignore',
      reason: `system event ${messageTypeOf(input.content) ?? 'unknown'}: context only, never replies`,
      threadId,
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'done'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent: 'event',
      target: { kind: 'none' },
      bypassReason: 'system-event',
      disposition,
      followUp: null,
      error: null,
    }
  }

  if (inboundClass === 'unmapped') {
    const messageType = messageTypeOf(input.content)
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: 'ask',
      reason: `unsupported inbound type ${messageType ?? 'unknown'}: audited, receipt sent, never reaches the model`,
      threadId,
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'done'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent: 'unsupported',
      target: { kind: 'unsupported', messageType },
      bypassReason: 'unsupported-type',
      disposition,
      followUp: null,
      error: null,
    }
  }

  let intent: TriageIntent
  try {
    const classified = deps.classify === undefined ? null : await deps.classify(input)
    intent = classified ?? defaultTriage(input)
  } catch {
    // Fail-closed: no execution, row stays `accepted` for a later retry.
    return {
      inbox,
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent: null,
      target: { kind: 'none' },
      bypassReason: null,
      disposition: null,
      followUp: null,
      error: 'triage-unavailable',
    }
  }

  // 1. Approval answer: bypass the model, ③ owns consumption of the nonce.
  // The card is a view (AR10): only the button value is trusted, and only ③
  // may decide whether the nonce is still valid.
  if (intent === 'approval_answer') {
    const parsed = parseCardAction(input.content)
    const action = parsed.action

    // Not a decision (malformed value): audit and leave the approval untouched —
    // never consume a nonce by accident.
    if (action === null) {
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'ignore',
        reason: `card action ignored: ${parsed.problem}`,
        threadId,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'done'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'approval' },
        bypassReason: 'approval',
        disposition,
        followUp: null,
        approval: null,
        error: null,
      }
    }

    // Read-only "details" (Slice L): ③ is read, never answered, so status and
    // nonce are untouched. A missing store is loud in the disposition, not a
    // silent no-op.
    if (action.decision === 'details') {
      let details: ApprovalDetailOutcome
      if (deps.approvalDetails === undefined || deps.approvalDetails === null) {
        details = { ok: false, code: 'approval-unavailable', approvalId: action.approvalId }
      } else {
        try {
          const report = deps.approvalDetails.details({
            approvalId: action.approvalId,
            actorId: resolved.actor.id,
          })
          details = { ...report, approvalId: action.approvalId }
        } catch {
          details = { ok: false, code: 'approval-unavailable', approvalId: action.approvalId }
        }
      }
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'answer',
        reason: details.ok
          ? `approval ${action.approvalId} details shown (read-only)`
          : `approval ${action.approvalId} details unavailable: ${details.code}`,
        threadId,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'done'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'approval' },
        bypassReason: 'approval',
        disposition,
        followUp: null,
        approval: null,
        details,
        error: null,
      }
    }

    // The card's `confirm` button is ③'s `confirmed` decision.
    const decision: 'approved' | 'rejected' | 'confirmed'
      = action.decision === 'confirm' ? 'confirmed' : action.decision

    let report: ApprovalAnswerReport | null = null
    if (deps.approval !== undefined && deps.approval !== null) {
      try {
        report = deps.approval.answer({
          approvalId: action.approvalId,
          decision,
          actorId: resolved.actor.id,
          nonce: action.nonce,
        })
      } catch {
        report = null
      }
    }

    // AR13: no store (or a throwing one) is loud, never a silent no-op.
    if (report === null) {
      const failed = store.updateInboxStatus(inbox.id, 'failed', 'approval-unavailable')
      const disposition = store.appendRouteDecision({
        triggerId: failed.id,
        action: 'answer',
        reason: `approval ${action.approvalId} ${decision} not applied: approval store unavailable`,
        threadId,
      })
      return {
        inbox: failed,
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'approval' },
        bypassReason: 'approval',
        disposition,
        followUp: null,
        approval: {
          approvalId: action.approvalId,
          decision,
          ok: false,
          code: 'approval-unavailable',
        },
        error: 'approval-unavailable',
      }
    }

    const ok = report.ok === true
    const code = typeof report.code === 'string' && report.code.length > 0
      ? report.code
      : ok ? 'ok' : 'unknown'
    // R3's first "approve" click is a recorded, expected intermediate state:
    // the inbox is done (not failed) and the host renders the confirmation card.
    const confirmRequired = !ok && code === 'confirm-required'
    const settled = ok || confirmRequired
      ? store.updateInboxStatus(inbox.id, 'done')
      : store.updateInboxStatus(inbox.id, 'failed', code)
    const disposition = store.appendRouteDecision({
      triggerId: settled.id,
      action: 'answer',
      reason: ok
        ? `approval ${action.approvalId} ${decision} accepted (${report.status ?? 'decided'})`
        : confirmRequired
          ? `approval ${action.approvalId} ${decision} staged: second confirmation required`
          : `approval ${action.approvalId} ${decision} refused: ${code}`,
      threadId,
    })
    return {
      inbox: settled,
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent,
      target: { kind: 'approval' },
      bypassReason: 'approval',
      disposition,
      followUp: null,
      approval: {
        approvalId: action.approvalId,
        decision,
        ok,
        code,
        ...report.status === undefined ? {} : { status: report.status },
        ...report.taskId === undefined ? {} : { taskId: report.taskId },
        ...report.taskStatus === undefined ? {} : { taskStatus: report.taskStatus },
        ...report.stage === undefined ? {} : { stage: report.stage },
        ...report.nonce === undefined ? {} : { nonce: report.nonce },
      },
      error: null,
    }
  }

  // 1.5 Explicit project commands (`/use <alias>` / `/projects`): bypass the
  // model and, on a hit, move this chat's sticky project (11 §5.3.1).
  if (intent === 'command') {
    // P2-1: `/eval` 是测评只读命令，不进模型。owner 校验在 host（这里不丢 actor）。
    const evalCommand = parseEvalCommand(textOf(input.content) ?? '')
    if (evalCommand !== null) {
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'ack',
        reason: `eval command: ${evalCommand.kind}`,
        threadId,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'eval', command: evalCommand },
        bypassReason: 'eval',
        disposition,
        followUp: null,
        project: null,
        error: null,
      }
    }

    const command = parseProjectCommand(textOf(input.content))
    if (command !== null) {      const resolution: ProjectResolution = command.kind === 'list'
        ? {
          available: deps.project !== undefined && deps.project !== null,
          projectId: null,
          name: null,
          matchedBy: 'asked',
          ambiguous: true,
          candidates: listProjectChoices(deps.project ?? null),
        }
        : resolveProject({ port: deps.project ?? null, explicitAlias: command.alias })

      const chatId = thread?.chatId ?? input.chatId ?? null
      if (command.kind === 'use' && resolution.projectId !== null) {
        // Sticky per chat; never invents a session id if the chat has no route.
        if (chatId !== null) {
          store.setSessionProject({
            channelId: input.channelId,
            chatId,
            sessionKind: 'orchestrator',
            projectId: resolution.projectId,
          })
        }
        // Threads exist as soon as a message is routed, so this is the reliable
        // place for `/use` to persist even when `session_routes` has no row.
        if (thread !== null) {
          store.setThreadProject(thread.id, resolution.projectId)
          store.setThreadMemoryProject(thread.id, resolution.projectId)
        }
      }

      const reason = command.kind === 'list'
        ? `explicit project list: ${resolution.candidates.length} candidates`
        : resolution.projectId === null
          ? `explicit switch to an unknown alias; asked with ${resolution.candidates.length} candidates`
          : `explicit project switch to ${resolution.name ?? resolution.projectId}`
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: resolution.projectId === null ? 'ask' : 'ack',
        reason,
        threadId,
        projectId: resolution.projectId,
        projectMatchedBy: resolution.matchedBy,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: {
          kind: 'project',
          command: command.kind,
          projectId: resolution.projectId,
          name: resolution.name,
          candidates: resolution.candidates,
        },
        bypassReason: 'project',
        disposition,
        followUp: null,
        project: resolution.projectId === null
          ? resolution
          : {
              ...resolution,
              memoryProjectId: resolution.projectId,
              memoryMatchedBy: resolution.matchedBy,
              memoryName: resolution.name,
            },
        error: null,
      }
    }

    // P6-2: `/diag <任务号>` / `/status` 是 owner 只读诊断，不进模型。
    const diag = parseDiagCommand(textOf(input.content) ?? '')
    if (diag !== null) {
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'ack',
        reason: `diag command: ${diag.kind}`,
        threadId,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'diag', command: diag },
        bypassReason: 'diag',
        disposition,
        followUp: null,
        project: null,
        error: null,
      }
    }
    // 2026-12-04: Feishu mobile's command sheet (and user typos) can send names
    // we do not implement. Never hand an unknown slash command to the model: it
    // would become a new task or a supplement to the live task (docs/28 S1).
    //
    // Two exceptions must keep flowing: `/expert` is parsed by the front desk,
    // and an absolute path such as `/tmp/report` is ordinary text, not a command.
    const raw = textOf(input.content)?.trim() ?? ''
    const firstToken = raw.split(/\s+/)[0] ?? ''
    const commandLike = /^\/[A-Za-z][A-Za-z0-9_-]*$/.test(firstToken)
    const expertDirective = /^\/expert(?:\s|$)/i.test(raw)
    if (commandLike && !expertDirective) {
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'ask',
        reason: 'unknown slash command',
        threadId,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'hint' },
        bypassReason: 'unknown-command',
        disposition,
        followUp: null,
        project: null,
        error: null,
      }
    }
  }

  // 2. Structured control command: stop / pause / resume / rollback / status.
  if (intent === 'control') {
    const command = controlCommand(input.content) ?? 'status'

    // H4: global halt / resume / status carries no task anchor. A missing port
    // is an error for halt/resume (never claim success we cannot enforce);
    // `status_all` is read-only, so it reports "unavailable" instead of failing.
    if (command === 'halt' || command === 'resume_all' || command === 'status_all') {
      let global: GlobalControlReport
      try {
        global = controlGlobally(
          deps.global ?? null,
          command === 'status_all' ? 'status' : command,
        )
      } catch {
        global = { executed: false, halted: null, skipped: 'no-port' }
      }
      const failed = !global.executed && command !== 'status_all'
      const reason = failed
        ? `global control ${command} could not reach the host; inbox marked failed`
        : `global control ${command}: ${global.halted === true
          ? 'halted'
          : global.halted === false ? 'running' : 'unavailable'}`
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: command === 'halt' ? 'stop' : 'ack',
        reason,
        threadId,
      })
      return {
        inbox: failed
          ? store.updateInboxStatus(inbox.id, 'failed', 'control-unavailable')
          : store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'control', command },
        bypassReason: 'control',
        disposition,
        followUp: null,
        control: null,
        global,
        error: failed ? 'control-unavailable' : null,
      }
    }

    const followUp = thread === null
      ? null
      : resolveFollowUp(store, {
        channelId: input.channelId,
        chatId: thread.chatId,
        threadId: thread.id,
        replyToMsgId: input.replyToMsgId ?? null,
        includePaused: true,
        includeSingleFinished: true,
      })
    const targetTaskId = followUp !== null ? followUp.taskId : null
    const live = followUp !== null
      && followUp.status !== null
      && LIVE_STATUSES.includes(followUp.status)

    let control: TaskControlReport | null = null
    if (targetTaskId !== null) {
      try {
        control = controlTask(deps.control ?? null, {
          command,
          taskId: targetTaskId,
          live,
          status: followUp?.status ?? null,
          checkpointId: controlCheckpointId(input.content),
        })
      } catch {
        // A control command that cannot reach ⑤ is not a silent no-op.
        const failed = store.updateInboxStatus(inbox.id, 'failed', 'control-unavailable')
        const disposition = store.appendRouteDecision({
          triggerId: inbox.id,
          action: command === 'stop' ? 'stop' : 'ack',
          reason: `control ${command} could not reach the task runtime; inbox marked failed`,
          threadId,
          targetTaskId,
        })
        return {
          inbox: failed,
          duplicate: false,
          actor: resolved.actor,
          thread,
          intent,
          target: { kind: 'control', command, taskId: targetTaskId },
          bypassReason: 'control',
          disposition,
          followUp,
          control: null,
          error: 'control-unavailable',
        }
      }
    }

    const reason = targetTaskId === null
      ? `structured control command bypass: ${command} (no anchored task)`
      : `control ${command} on ${targetTaskId}: ${control?.executed === true
        ? `executed (${control.action})`
        : control?.skipped ?? 'not executed'}`
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: command === 'stop' ? 'stop' : 'ack',
      reason,
      threadId,
      ...targetTaskId === null ? {} : { targetTaskId },
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'triaged'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent,
      target: {
        kind: 'control',
        command,
        ...targetTaskId === null ? {} : { taskId: targetTaskId },
      },
      bypassReason: 'control',
      disposition,
      followUp,
      control,
      error: null,
    }
  }

  // 3. Bot / CI identity: never wakes a task, never enters the front stage.
  if (resolved.actor.kind === 'system') {
    const followUp = thread === null
      ? null
      : resolveFollowUp(store, {
        channelId: input.channelId,
        chatId: thread.chatId,
        threadId: thread.id,
        replyToMsgId: input.replyToMsgId ?? null,
      })
    const attached = followUp !== null && followUp.taskId !== null
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: attached ? 'attach' : 'ignore',
      reason: attached
        ? 'system message attached to a live task as context; never wakes it'
        : 'system message recorded only; never wakes a task',
      threadId,
      ...attached ? { targetTaskId: followUp.taskId } : {},
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'triaged'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent,
      target: attached ? { kind: 'task', taskId: followUp.taskId as string } : { kind: 'none' },
      bypassReason: 'system-message',
      disposition,
      followUp,
      error: null,
    }
  }

  // 4. Anchor resolution (13 §3.3), between dedup and triage.
  let followUp = thread === null
    ? null
    : resolveFollowUp(store, {
      channelId: input.channelId,
      chatId: thread.chatId,
      threadId: thread.id,
      replyToMsgId: input.replyToMsgId ?? null,
    })

  // 4.5 Project binding for this turn (11 §5.3.1): reply anchor → sticky → single → ask.
  // Only a reply to a task message inherits that task's project; a stale
  // `single-wakeable` anchor must not steal the project chosen via `/use`.
  // A literal `在 <alias> 项目里…` clause counts as explicit (same rank as
  // `/use`); so does naming exactly one known project in the body
  // (2026-12-03 真机: sticky agent-rag must not override「fieldtest 那个…」).
  // A reply anchor froze the task's project, so neither a passing mention nor a
  // destination clause may steal it (`这条还是给 beta 吧`, docs/27 P-14); a real
  // switch is a fresh message or `/use`. An unknown name falls back — no guessing.
  const directText = textOf(input.content)
  const directiveAlias = followUp?.matchedBy === 'anchor'
    ? null
    : parseProjectDirective(directText)
  const mentionAlias = directiveAlias === null && followUp?.matchedBy !== 'anchor'
    ? parseProjectMention(directText, deps.project ?? null)
    : null
  const routeAlias = directiveAlias ?? mentionAlias
  const routeDirectiveResolution = routeAlias === null || deps.project === undefined || deps.project === null
    ? null
    : resolveProject({ port: deps.project, explicitAlias: routeAlias })
  const routeTargetProjectId = routeDirectiveResolution?.projectId ?? null
  const routeSwitched = routeTargetProjectId !== null
  const switchBlockedByLive = routeSwitched && thread !== null && routeTargetProjectId !== null
    && hasLiveTaskInOtherProject(store, {
      channelId: input.channelId,
      chatId: thread.chatId,
      threadId: thread.id,
    }, routeTargetProjectId)
  if (routeTargetProjectId !== null && thread !== null && !switchBlockedByLive) {
    store.setThreadProject(thread.id, routeTargetProjectId)
    store.setSessionProject({
      channelId: input.channelId,
      chatId: thread.chatId,
      sessionKind: 'orchestrator',
      projectId: routeTargetProjectId,
    })
  }
  if (directiveAlias !== null && routeDirectiveResolution !== null
    && routeTargetProjectId !== null && thread !== null && !switchBlockedByLive) {
    store.setThreadMemoryProject(thread.id, routeTargetProjectId)
  }
  const routeProject: ProjectResolution = routeSwitched && routeDirectiveResolution !== null
    ? routeDirectiveResolution
    : resolveProject({
      port: deps.project ?? null,
      anchorProjectId: followUp?.matchedBy === 'anchor' ? followUp.projectId : null,
      stickyProjectId: thread === null
        ? null
        : thread.projectId
          ?? store.getSessionRoute(input.channelId, thread.chatId, 'orchestrator')?.projectId
          ?? null,
    })
  let memoryProject: ProjectResolution
  if (followUp?.matchedBy === 'anchor' && followUp.projectId !== null && followUp.projectId !== '') {
    memoryProject = resolveProject({
      port: deps.project ?? null,
      anchorProjectId: followUp.projectId,
    })
  } else if (directiveAlias !== null && routeDirectiveResolution !== null && !switchBlockedByLive) {
    memoryProject = routeDirectiveResolution
  } else {
    memoryProject = resolveProject({
      port: deps.project ?? null,
      stickyProjectId: thread === null
        ? null
        : thread.memoryProjectId ?? null,
    })
  }
  const memoryRouteSplit = mentionAlias !== null
    && routeSwitched
    && !switchBlockedByLive
    && (routeProject.projectId ?? null) !== (memoryProject.projectId ?? null)
  const project: ProjectResolution = {
    ...routeProject,
    memoryProjectId: memoryProject.projectId,
    memoryMatchedBy: memoryProject.matchedBy,
    memoryName: memoryProject.name,
    memoryRouteSplit,
  }

  // 4.51（docs/11 §5.3.1 / docs/27 §六.5）：锚点指向已归档项目 → 不接续。
  // 归档项目的任务不再是可投递目标；整轮交前台说明「先取消归档」，不静默投进去。
  if (followUp !== null && followUp.matchedBy === 'anchor' && project.archived === true) {
    followUp = null
  }

  // 4.52（docs/33 G4 / docs/27 P-14）：多活任务先按本轮解析出的项目收窄候选。
  // 同一项目只剩一个 → 它就是这条补充的对象；跨项目的活任务不参与「哪一个」
  // 的反问，也不该被这条文本灌进去。项目本身歧义时不过滤（先问项目）。
  if (thread !== null && followUp !== null && followUp.ambiguous && project.projectId !== null) {
    const scoped = resolveFollowUp(store, {
      channelId: input.channelId,
      chatId: thread.chatId,
      threadId: thread.id,
      projectId: project.projectId,
    })
    // 一个候选都没剩下 = 这条消息是本项目的新工作，不是任何活任务的补充。
    followUp = scoped.taskId === null && scoped.candidates.length === 0 ? null : scoped
  }

  // 4.55 A task freezes its project at submit (docs/11 §5.3.1). A turn whose
  // resolved project differs from the live task's frozen project is new work,
  // not a supplement: relaying it would run beta instructions inside alpha.
  // The old task is left untouched; the owner stops it explicitly
  // (docs/27 P-10/P-12). Reply anchors never conflict — they inherit the task.
  const projectConflict = followUp !== null
    && followUp.taskId !== null
    && followUp.projectId !== null
    && project.projectId !== null
    && followUp.projectId !== project.projectId

  // 2026-12-04 真机: the host used `result.followUp.taskId` to queue the turn
  // into the live task even though the gateway had already chosen a new-project
  // foreground turn. A conflicting anchor must disappear entirely, otherwise
  // "在 beta 项目里…" is still delivered to alpha by the front desk.
  if (projectConflict) followUp = null

  // Slice AS: deterministic desk commands never enter a live task. Without this
  // guard 「取消第 1 条提醒」 became a supplement: it aborted the running attempt
  // and appended itself to the task intent (2026-12-17 真机 L31）。
  const deskOwned = followUp !== null
    && deps.deskCommandCheck != null
    && deps.deskCommandCheck(textOf(input.content) ?? '')

  if (followUp !== null && followUp.taskId !== null && threadId !== null && !projectConflict && !deskOwned) {
    const taskId = followUp.taskId
    const live = followUp.status !== null && LIVE_STATUSES.includes(followUp.status)
    const wakeable = followUp.requiresGrantCheck

    // 4.6 AR37: a finished task may only be woken after ③ re-verifies the actor,
    // and the waking message must be deliverable. All three ports present is
    // what turns "attach only" into a real wake; otherwise we keep the marker.
    if (wakeable && deps.grantCheck != null && deps.wake != null && deps.relay != null) {
      let wake: WakeReport
      try {
        wake = wakeTask(
          { grant: deps.grantCheck, wake: deps.wake },
          {
            taskId,
            actorId: resolved.actor.id,
            ...followUp.projectId ? { domain: followUp.projectId } : {},
            reason: `anchored reply to a finished task (round ${followUp.round ?? '?'})`,
          },
        )
      } catch {
        const failed = store.updateInboxStatus(inbox.id, 'failed', 'wake-unavailable')
        const disposition = store.appendRouteDecision({
          triggerId: inbox.id,
          action: 'wake',
          reason: 'anchored to a finished task but the wake failed; inbox marked failed (AR37)',
          threadId,
          targetTaskId: taskId,
          projectId: project.projectId,
          projectMatchedBy: project.matchedBy,
        })
        return {
          inbox: failed,
          duplicate: false,
          actor: resolved.actor,
          thread,
          intent,
          target: { kind: 'task', taskId },
          bypassReason: 'task-anchor',
          disposition,
          followUp,
          relay: null,
          wake: null,
          project,
          error: 'wake-unavailable',
        }
      }

      // Re-verification failed (`revoked`, `not-found`, `scope-mismatch`, ...):
      // never attach, never enter the task. The reply is unowned and goes to the
      // foreground for triage instead of resurrecting a finished task (AR37).
      if (!wake.woken) {
        return {
          inbox: store.updateInboxStatus(inbox.id, 'routed'),
          duplicate: false,
          actor: resolved.actor,
          thread,
          intent,
          target: ORCHESTRATOR,
          bypassReason: null,
          disposition: null,
          followUp,
          wake,
          project,
          error: null,
        }
      }

      let relay: TaskRelayReport
      try {
        relay = relayToTask(deps.relay, {
          taskId,
          threadId,
          inboxId: inbox.id,
          replyToMsgId: input.replyToMsgId ?? null,
          matchedBy: followUp.matchedBy,
          live: true,
        })
      } catch {
        const failed = store.updateInboxStatus(inbox.id, 'failed', 'relay-unavailable')
        const disposition = store.appendRouteDecision({
          triggerId: inbox.id,
          action: 'wake',
          reason: 'task woken but the waking message could not be relayed; inbox marked failed',
          threadId,
          targetTaskId: taskId,
          projectId: project.projectId,
          projectMatchedBy: project.matchedBy,
        })
        return {
          inbox: failed,
          duplicate: false,
          actor: resolved.actor,
          thread,
          intent,
          target: { kind: 'task', taskId },
          bypassReason: 'task-anchor',
          disposition,
          followUp,
          relay: null,
          wake,
          project,
          error: 'relay-unavailable',
        }
      }

      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'wake',
        reason: `Grant re-verification passed (AR37); woken into round ${wake.round ?? '?'} and the reply was queued`,
        threadId,
        targetTaskId: taskId,
        projectId: project.projectId,
        projectMatchedBy: project.matchedBy,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'task', taskId },
        bypassReason: 'task-anchor',
        disposition,
        followUp,
        relay,
        wake,
        project,
        error: null,
      }
    }

    // 15 §9.6（2026-12-11 实测）：`waiting_input` 的任务已经停下等回答，它不会在
    // 下一轮消费 inbox。把一条无关的新请求锚进去，就等于把它静默吞掉——owner
    // 以为派了新任务。只有读起来像补充的消息才锚定；其余落回前台，由前台回一句
    // 「先回答它，或发「停止 X」」。
    // 2026-12-29：运行中任务也要过这道判定——项目查询/切换句不是补充，交回前台
    // 独立回答，避免 attach 重启任务。
    const supplementStatus = live && followUp.status !== null
      ? followUp.status
      : null
    const supplement = supplementStatus === null || deps.supplementCheck == null
      || deps.supplementCheck(textOf(input.content) ?? '', supplementStatus)

    if (supplement && (live || wakeable)) {
      let relay: TaskRelayReport
      try {
        relay = relayToTask(deps.relay ?? null, {
          taskId,
          threadId,
          inboxId: inbox.id,
          replyToMsgId: input.replyToMsgId ?? null,
          matchedBy: followUp.matchedBy,
          live,
        })
      } catch {
        // Delivery failed after the anchor decision: keep the reason and mark
        // the row failed instead of pretending the task received it.
        const failed = store.updateInboxStatus(inbox.id, 'failed', 'relay-unavailable')
        const disposition = store.appendRouteDecision({
          triggerId: inbox.id,
          action: 'attach',
          reason: 'anchored to a task but the task relay failed; inbox marked failed (15 §9.6)',
          threadId,
          targetTaskId: taskId,
          projectId: project.projectId,
          projectMatchedBy: project.matchedBy,
        })
        return {
          inbox: failed,
          duplicate: false,
          actor: resolved.actor,
          thread,
          intent,
          target: { kind: 'task', taskId },
          bypassReason: 'task-anchor',
          disposition,
          followUp,
          relay: null,
          project,
          error: 'relay-unavailable',
        }
      }
      const disposition = store.appendRouteDecision({
        triggerId: inbox.id,
        action: 'attach',
        reason: live
          ? `anchored to ${followUp.matchedBy ?? 'live'} task; delivered to its current round`
          : 'anchored to a finished task; Grant re-verification (AR37) required before wake',
        threadId,
        targetTaskId: taskId,
        projectId: project.projectId,
        projectMatchedBy: project.matchedBy,
      })
      return {
        inbox: store.updateInboxStatus(inbox.id, 'triaged'),
        duplicate: false,
        actor: resolved.actor,
        thread,
        intent,
        target: { kind: 'task', taskId },
        bypassReason: 'task-anchor',
        disposition,
        followUp,
        relay,
        project,
        error: null,
      }
    }
    // `failed` / `cancelled` / `paused`: no waking — fall through to triage.
  }

  // Task ambiguity is more actionable than project ambiguity: ask about the
  // task first (`followUp.ambiguous` is handled below).
  if (project.ambiguous && !(followUp !== null && followUp.ambiguous)) {
    const disposition = store.appendRouteDecision({
      triggerId: inbox.id,
      action: 'ask',
      reason: project.available
        ? `ambiguous project: ${project.candidates.length} candidates, no anchor or stickiness`
        : 'project lookup unavailable; ask instead of guessing',
      threadId,
      projectMatchedBy: project.matchedBy,
    })
    return {
      inbox: store.updateInboxStatus(inbox.id, 'triaged'),
      duplicate: false,
      actor: resolved.actor,
      thread,
      intent,
      target: {
        kind: 'project',
        command: 'use',
        projectId: null,
        name: null,
        candidates: project.candidates,
      },
      bypassReason: 'ambiguous-project',
      disposition,
      followUp,
      project,
      error: null,
    }
  }

  // Slice S-BD（docs/33 G4）：两个及以上活任务不再由 ① 直接回 `ask` 把这一轮
  // 挡在管家之前。多任务的「哪个好了 / 什么状态」必须能被回答，而写动作
  // （接续 / 停止 / 建新）由前台在看到任务清单后要求指明，绝不盲选一个。
  // 候选仍随 `followUp` 带出，宿主控制命令的回执照旧可用。

  // 5. Everything else (chat / command / event / unanchored) goes to the single
  // foreground orchestrator. The orchestrator records its own disposition.
  return {
    inbox: store.updateInboxStatus(inbox.id, 'routed'),
    duplicate: false,
    actor: resolved.actor,
    thread,
    intent,
    target: ORCHESTRATOR,
    bypassReason: null,
    disposition: null,
    followUp,
    project,
    error: null,
  }
}
