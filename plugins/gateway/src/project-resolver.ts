/**
 * Project resolution for the single foreground window (11 §5.3.1).
 *
 * One Feishu window drives N projects, but assembly may only load one project's
 * context (13 §2.2), so every inbound message must answer "which project?".
 *
 * Signal order for **route** binding, first hit wins:
 *   explicit (`/use` / `在 <alias> 项目里…` / 点名项目) → anchor → route stickiness → single → ask
 *
 * **Memory** binding (08 §七 #3): `/use` and the leading `在…项目` clause only; body mentions
 * switch route stickiness but do not widen memory recall to another project's facts.
 *
 * No semantic inference: besides `/use` and the literal leading clause, only an
 * exact project **name** (or alias token) occurring in the message counts as a
 * project mention. Two or more distinct projects mentioned = no mention, so the
 * normal order applies.
 */

import type { ProjectMatchedBy } from './model.js'

export interface ProjectChoice {
  projectId: string
  name: string
}

/** Host-composed read onto ⑥'s project API (AR33: contract, not tables). */
export interface ProjectLookupPort {
  /** Alias first, then real name; archived projects never match. */
  resolveAlias(alias: string): ProjectChoice | null
  /** Unarchived projects, for the "which project?" prompt. */
  listProjects(limit?: number): ProjectChoice[]
  /**
   * Slice S-BI: one project by id, archived included. Optional so existing
   * fakes keep working; without it an archived anchor cannot be detected.
   */
  describe?(projectId: string): (ProjectChoice & { archived: boolean }) | null
}

export const PROJECT_CHOICE_LIMIT = 5

export interface ProjectResolution {
  /** False when ⑥ is not mounted; callers fail soft. */
  available: boolean
  projectId: string | null
  name: string | null
  matchedBy: ProjectMatchedBy | null
  /** More than one candidate and no usable signal: ask instead of guessing. */
  ambiguous: boolean
  candidates: ProjectChoice[]
  /**
   * Slice S-BI: the reply anchor points at a task whose project is archived
   * (docs/11 §5.3.1). The turn must not continue as a supplement.
   */
  archived?: boolean
  /** Memory assembly scope; when omitted, equals `projectId` (legacy). */
  memoryProjectId?: string | null
  memoryMatchedBy?: ProjectMatchedBy | null
  memoryName?: string | null
  /** Body mention switched route stickiness but not memory scope (P-MEM-1). */
  memoryRouteSplit?: boolean
}

/** Memory recall / context-pack scope for this turn. */
export function memoryProjectIdOf(resolution: ProjectResolution | null | undefined): string | null {
  if (resolution === null || resolution === undefined) return null
  if (resolution.memoryProjectId !== undefined) return resolution.memoryProjectId
  return resolution.projectId
}

export function memoryProjectNameOf(resolution: ProjectResolution | null | undefined): string | null {
  if (resolution === null || resolution === undefined) return null
  if (resolution.memoryName !== undefined && resolution.memoryName !== null) return resolution.memoryName
  return resolution.name
}

export interface ResolveProjectInput {
  port?: ProjectLookupPort | null
  /** Alias from an explicit `/use` command. */
  explicitAlias?: string | null
  /** Project of the task this message replies to (⑤ v4 anchor). */
  anchorProjectId?: string | null
  /** Project this chat last used (sticky). */
  stickyProjectId?: string | null
}

const EMPTY: ProjectResolution = {
  available: false,
  projectId: null,
  name: null,
  matchedBy: null,
  ambiguous: false,
  candidates: [],
}

function ask(candidates: ProjectChoice[], available: boolean): ProjectResolution {
  return {
    available,
    projectId: null,
    name: null,
    matchedBy: 'asked',
    ambiguous: true,
    candidates,
  }
}

function hit(
  projectId: string,
  name: string | null,
  matchedBy: ProjectMatchedBy,
  available: boolean,
): ProjectResolution {
  return {
    available,
    projectId,
    name,
    matchedBy,
    ambiguous: false,
    candidates: [{ projectId, name: name ?? projectId }],
  }
}

function nameOf(port: ProjectLookupPort | null, projectId: string): string | null {
  if (port === null) return null
  const found = port.listProjects(PROJECT_CHOICE_LIMIT * 4).find((p) => p.projectId === projectId)
  return found?.name ?? null
}

/** Deterministic resolution with no semantic inference (11 §5.3.1). */
export function resolveProject(input: ResolveProjectInput): ProjectResolution {
  const port = input.port ?? null
  const available = port !== null

  // 1. Explicit: the only path that mutates stickiness is `/use`.
  if (input.explicitAlias !== undefined && input.explicitAlias !== null) {
    const alias = input.explicitAlias.trim()
    if (alias === '') return ask(port === null ? [] : port.listProjects(PROJECT_CHOICE_LIMIT), available)
    if (port === null) return { ...EMPTY, matchedBy: 'asked', ambiguous: true }
    const found = port.resolveAlias(alias)
    if (found === null) return ask(port.listProjects(PROJECT_CHOICE_LIMIT), available)
    return hit(found.projectId, found.name, 'explicit', true)
  }

  // 2. Reply anchor: the task already froze its project at submit time.
  if (input.anchorProjectId !== undefined && input.anchorProjectId !== null) {
    const anchor = input.anchorProjectId
    const described = port?.describe?.(anchor) ?? null
    return {
      ...hit(anchor, described?.name ?? nameOf(port, anchor), 'anchor', available),
      ...described?.archived === true ? { archived: true } : {},
    }
  }

  // 3. Stickiness: this chat's last explicit choice.
  if (input.stickyProjectId !== undefined && input.stickyProjectId !== null) {
    return hit(input.stickyProjectId, nameOf(port, input.stickyProjectId), 'sticky', available)
  }

  // 4. Only one project on the box: use it, but say so.
  // Without ⑥ we cannot know the projects: fail soft to a project-agnostic turn
  // (global preferences only) instead of asking on every message.
  if (port === null) return { ...EMPTY }
  const projects = port.listProjects(PROJECT_CHOICE_LIMIT)
  if (projects.length === 0) return { ...EMPTY, available: true }
  if (projects.length === 1) {
    return hit(projects[0].projectId, projects[0].name, 'single', true)
  }

  // 5. Never guess between projects.
  return ask(projects, true)
}

/** Candidates for an explicit `/projects` listing (never auto-selects). */
export function listProjectChoices(port?: ProjectLookupPort | null): ProjectChoice[] {
  return port === null || port === undefined ? [] : port.listProjects(PROJECT_CHOICE_LIMIT)
}

export type ProjectCommand =
  | { kind: 'use'; alias: string }
  | { kind: 'list' }

const USE_PATTERN = /^\/(?:use|switch)\s+(.+)$/i
const LIST_PATTERN = /^\/projects?$/i

/**
 * Explicit commands only. Slash-prefixed, so nothing here depends on natural
 * language; an unknown `/x` is not a project command and falls through to the
 * normal command intent.
 */
export function parseProjectCommand(text: string | null | undefined): ProjectCommand | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (LIST_PATTERN.test(trimmed)) return { kind: 'list' }
  const match = USE_PATTERN.exec(trimmed)
  if (match !== null) {
    const alias = match[1].trim()
    if (alias !== '') return { kind: 'use', alias }
  }
  return null
}

/**
 * Literal destination clause at the head of a normal message:
 * `在 demo 项目里…` / `用 demo 项目…`. Returns the alias only; callers must
 * resolve it and fall back to the normal order when it is unknown.
 */
const DIRECTIVE_PATTERN = /^(?:请|帮我|麻烦)?\s*(?:在|用|到|切换到|切到|换到|改到)\s*([^\s，,。:：]{1,40}?)\s*(?:项目|project)(?:里|中|下)?\s*[，,：:]?\s*/i

export function parseProjectDirective(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null
  const match = DIRECTIVE_PATTERN.exec(text.trim())
  if (match === null) return null
  const alias = match[1].replace(/[「」"'‘’]/g, '').trim()
  return alias === '' ? null : alias
}

const ASCII_NAME = /^[A-Za-z0-9._-]+$/

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 真实名字出现在正文里（如「fieldtest 那个收藏列表页」）。ASCII 名字要求左右
 * 不是标识符字符，避免 `dsh-wfxm` 命中 `dsh-wfxm-web`；中文名字直接包含匹配。
 */
function mentionsName(text: string, name: string): boolean {
  if (name.length < 2) return false
  if (!ASCII_NAME.test(name)) return text.includes(name)
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`,
    'i',
  )
  return pattern.test(text)
}

/**
 * 正文点名的项目（2026-12-03 真机：粘性在 agent-rag 时，用户说「fieldtest 那个
 * 收藏列表页」仍落到 agent-rag）。只认已知项目名，或能吃 `resolveAlias` 的
 * ASCII 词；命中两个及以上不同项目时视为没有点名，不做猜测。
 */
export function parseProjectMention(
  text: string | null | undefined,
  port?: ProjectLookupPort | null,
): string | null {
  if (typeof text !== 'string' || port === null || port === undefined) return null
  const hits = new Map<string, string>()
  for (const project of port.listProjects(50)) {
    if (typeof project.name === 'string' && mentionsName(text, project.name)) {
      hits.set(project.projectId, project.name)
    }
  }
  for (const token of text.match(/[A-Za-z][A-Za-z0-9._-]{1,39}/g) ?? []) {
    const found = port.resolveAlias(token)
    if (found !== null) hits.set(found.projectId, token)
  }
  if (hits.size !== 1) return null
  return [...hits.values()][0] ?? null
}
