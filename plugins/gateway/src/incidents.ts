/**
 * Incident records (docs/29 P1).
 *
 * The table belongs to ① so the failure itself can be remembered even when the
 * turn never reaches ⑤. Evidence assembly stays here too, but only through
 * plain JSON handed in by the caller: this module never reads another module's
 * tables (AR33). The host and `trace bundle` both call `buildIncidentBundle`
 * with data they already own.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Json, JsonObject } from './model.js'
import { redactedText } from './text.js'

export type IncidentSeverity = 'warn' | 'error' | 'fatal'

export const INCIDENT_SURFACES = [
  'ingress',
  'route',
  'relay',
  'control',
  'wake',
  'approval',
  'task',
  'outbox',
  'model',
] as const
export type IncidentSurface = (typeof INCIDENT_SURFACES)[number]

export type IncidentReportedBy = 'auto' | 'quote' | 'owner'
export type IncidentStatus = 'open' | 'ack' | 'resolved'

export interface Incident {
  id: string
  ref: string
  createdAt: string
  severity: IncidentSeverity
  surface: IncidentSurface
  errorCode: string | null
  summary: string
  chatId: string | null
  msgId: string | null
  inboxId: string | null
  threadId: string | null
  taskId: string | null
  traceId: string | null
  projectId: string | null
  bundlePath: string | null
  reportedBy: IncidentReportedBy
  status: IncidentStatus
  resolvedAt: string | null
  resolvedBy: string | null
}

export interface RecordIncidentInput {
  /** User-facing short handle. Omitted = derive from `inboxId` / `msgId`. */
  ref?: string | null
  severity?: IncidentSeverity
  surface: IncidentSurface
  errorCode?: string | null
  summary: string
  chatId?: string | null
  msgId?: string | null
  inboxId?: string | null
  threadId?: string | null
  taskId?: string | null
  traceId?: string | null
  projectId?: string | null
  reportedBy?: IncidentReportedBy
  now?: Date
}

export interface IncidentFilter {
  status?: IncidentStatus
  surface?: IncidentSurface
  errorCode?: string
  /** Inclusive lower bound on `created_at`. */
  since?: string
  /** Inclusive upper bound on `created_at`. */
  until?: string
  limit?: number
}

export interface IncidentCount {
  key: string | null
  count: number
}

export interface IncidentStats {
  total: number
  open: number
  byCode: IncidentCount[]
  bySurface: IncidentCount[]
}

/** Eight uppercase hex characters from a UUID-like id; safe for chat. */
export function incidentRefFrom(id: string | null | undefined): string {
  const normalized = (id ?? '').replace(/[^0-9A-Za-z]/g, '')
  return (normalized.slice(0, 8) || 'INC00000').toUpperCase()
}

/** Every string in a bundle passes through the redactor before it is stored. */
export function redactJson(value: Json): Json {
  if (typeof value === 'string') return redactedText(value)
  if (Array.isArray(value)) return value.map((item) => redactJson(item))
  if (value !== null && typeof value === 'object') {
    const result: JsonObject = {}
    for (const [key, child] of Object.entries(value)) {
      result[redactedText(key)] = redactJson(child as Json)
    }
    return result
  }
  return value
}

export interface IncidentBundleInput {
  incident: Incident
  env?: JsonObject
  inbox?: {
    id: string
    kind: string
    content: Json
    chatId?: string | null
    threadId?: string | null
    msgId?: string | null
    replyToMsgId?: string | null
    receivedAt?: string | null
  } | null
  routeDecisions?: readonly Json[]
  task?: Json | null
  taskEvents?: readonly Json[]
  traceEvents?: readonly Json[]
  outbox?: readonly Json[]
  error?: {
    code?: string | null
    message?: string | null
    stack?: string | null
    retryable?: boolean | null
  } | null
}

function contentText(content: Json | undefined): string | null {
  if (content === null || content === undefined) return null
  if (typeof content === 'string') return content
  if (typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as JsonObject).text
    return typeof text === 'string' ? text : null
  }
  return null
}

/**
 * docs/29 S5: one deterministic shape for the file on disk. Free text is
 * redacted first; the caller decides what data it has, not the shape.
 */
export function buildIncidentBundle(input: IncidentBundleInput): JsonObject {
  const incident = input.incident
  const inbox = input.inbox ?? null
  const bundle: JsonObject = {
    ref: incident.ref,
    capturedAt: incident.createdAt,
    env: input.env ?? {},
    identity: {
      chatId: incident.chatId,
      msgId: incident.msgId,
      inboxId: incident.inboxId,
      threadId: incident.threadId,
      taskId: incident.taskId,
      traceId: incident.traceId,
      projectId: incident.projectId,
    },
    input: {
      kind: inbox?.kind ?? null,
      text: contentText(inbox?.content),
      replyToMsgId: inbox?.replyToMsgId ?? null,
      attachments: [],
    },
    routing: {
      routeDecisions: [...(input.routeDecisions ?? [])],
      projectId: incident.projectId,
    },
    execution: {
      task: input.task ?? null,
      taskEvents: [...(input.taskEvents ?? [])],
      traceEvents: [...(input.traceEvents ?? [])],
      outbox: [...(input.outbox ?? [])],
    },
    error: {
      code: input.error?.code ?? incident.errorCode,
      message: input.error?.message ?? incident.summary,
      stack: input.error?.stack ?? null,
      retryable: input.error?.retryable ?? null,
    },
  }
  return redactJson(bundle) as JsonObject
}

export function incidentBundleFile(dir: string, ref: string): string {
  const safe = ref.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)
  return join(dir, `${safe}.json`)
}

/** Writes the bundle with owner-only permissions; never throws for callers. */
export function writeIncidentBundle(dir: string, ref: string, bundle: JsonObject): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = incidentBundleFile(dir, ref)
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

export function readIncidentBundle(dir: string, ref: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(incidentBundleFile(dir, ref), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as JsonObject
      : null
  } catch {
    return null
  }
}
