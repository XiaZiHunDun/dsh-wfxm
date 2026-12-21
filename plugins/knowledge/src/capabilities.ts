/**
 * docs/25 I-1: unified capability inventory (tool / skill / mcp / plugin).
 *
 * This module owns validation and discovery; `store.ts` owns the DDL and the
 * statements. The inventory is metadata only — the live state of a capability
 * stays in its dsh service, and P0 never installs anything.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MemoryStore } from './store.js'

export const CAPABILITY_TYPES = ['tool', 'skill', 'mcp', 'plugin'] as const
export const CAPABILITY_SCOPES = ['builtin', 'user', 'project', 'workspace'] as const
export const CAPABILITY_STATUSES = ['enabled', 'disabled', 'unavailable', 'pending', 'error'] as const
export const CAPABILITY_SOURCE_KINDS = [
  'builtin',
  'workspace',
  'filesystem',
  'npm',
  'git',
  'http',
  'market',
] as const
export const CAPABILITY_FS_ACCESS = ['none', 'read', 'write'] as const
export const CAPABILITY_AUDIT_ACTIONS = [
  'discover',
  'enable',
  'disable',
  'install',
  'remove',
  'inspect',
  'sync',
] as const

export type CapabilityType = (typeof CAPABILITY_TYPES)[number]
export type CapabilityScope = (typeof CAPABILITY_SCOPES)[number]
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number]
export type CapabilitySourceKind = (typeof CAPABILITY_SOURCE_KINDS)[number]
export type CapabilityFsAccess = (typeof CAPABILITY_FS_ACCESS)[number]
export type CapabilityAuditAction = (typeof CAPABILITY_AUDIT_ACTIONS)[number]

export class CapabilityError extends Error {
  readonly code = 'invalid-input'

  constructor(message: string) {
    super(message)
    this.name = 'CapabilityError'
  }
}

export interface CapabilityPermissions {
  runsCode: boolean
  network: boolean
  fs: CapabilityFsAccess
}

export interface CapabilityHealth {
  ok: boolean
  detail: string | null
}

export interface CapabilitySource {
  kind: CapabilitySourceKind
  ref: string
  checksum?: string | null
}

export interface CapabilityInput {
  type: CapabilityType
  name: string
  version?: string | null
  scope?: CapabilityScope
  source: CapabilitySource
  status?: CapabilityStatus
  permissions?: Partial<CapabilityPermissions>
  health?: CapabilityHealth
  detail?: Record<string, unknown>
}

/** Validated input; `id` is derived and timestamps are added by the store. */
export interface NormalizedCapability {
  id: string
  type: CapabilityType
  name: string
  version: string | null
  scope: CapabilityScope
  source: { kind: CapabilitySourceKind; ref: string; checksum: string | null }
  status: CapabilityStatus
  permissions: CapabilityPermissions
  health: CapabilityHealth
  detail: Record<string, unknown>
}

export interface CapabilityFilter {
  type?: CapabilityType
  status?: CapabilityStatus
  query?: string
  limit?: number
}

export interface CapabilityRecord extends NormalizedCapability {
  installedAt: string
  updatedAt: string
}

export interface CapabilityAuditRecord {
  id: string
  capabilityId: string | null
  action: CapabilityAuditAction
  actor: string
  detail: Record<string, unknown>
  createdAt: string
}

/** Conservative defaults: a plugin / MCP server runs code and may reach the network. */
const DEFAULT_PERMISSIONS: Record<CapabilityType, CapabilityPermissions> = {
  tool: { runsCode: true, network: false, fs: 'none' },
  skill: { runsCode: false, network: false, fs: 'none' },
  mcp: { runsCode: true, network: true, fs: 'write' },
  plugin: { runsCode: true, network: true, fs: 'write' },
}

function pick<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new CapabilityError(`${label} must be one of ${allowed.join(' / ')}`)
  }
  return value as T
}

function text(value: unknown, label: string, max = 128): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CapabilityError(`${label} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length > max) throw new CapabilityError(`${label} must be at most ${max} characters`)
  if (/\s|[\u0000-\u001f]/.test(trimmed)) {
    throw new CapabilityError(`${label} must not contain whitespace or control characters`)
  }
  return trimmed
}

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CapabilityError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

/** Validate one manifest. Exported so the install pipeline (P1) reuses it. */
export function normalizeCapability(input: CapabilityInput): NormalizedCapability {
  if (typeof input !== 'object' || input === null) {
    throw new CapabilityError('capability manifest must be an object')
  }
  const type = pick(input.type, CAPABILITY_TYPES, 'type')
  const name = text(input.name, 'name')
  const version = input.version === undefined || input.version === null || input.version === ''
    ? null
    : text(input.version, 'version', 64)
  const scope = input.scope === undefined
    ? 'builtin'
    : pick(input.scope, CAPABILITY_SCOPES, 'scope')
  const source = plainObject(input.source, 'source') as unknown as CapabilitySource
  const kind = pick(source.kind, CAPABILITY_SOURCE_KINDS, 'source.kind')
  const ref = text(source.ref, 'source.ref', 512)
  const checksum = source.checksum === undefined || source.checksum === null
    ? null
    : text(source.checksum, 'source.checksum', 64).toLowerCase()
  if (checksum !== null && !/^[0-9a-f]{64}$/.test(checksum)) {
    throw new CapabilityError('source.checksum must be a sha256 hex digest')
  }
  const status = input.status === undefined
    ? 'enabled'
    : pick(input.status, CAPABILITY_STATUSES, 'status')

  const declared = input.permissions === undefined
    ? {}
    : plainObject(input.permissions, 'permissions')
  const permissions: CapabilityPermissions = {
    runsCode: declared.runsCode === undefined
      ? DEFAULT_PERMISSIONS[type].runsCode
      : booleanValue(declared.runsCode, 'permissions.runsCode'),
    network: declared.network === undefined
      ? DEFAULT_PERMISSIONS[type].network
      : booleanValue(declared.network, 'permissions.network'),
    fs: declared.fs === undefined
      ? DEFAULT_PERMISSIONS[type].fs
      : pick(declared.fs, CAPABILITY_FS_ACCESS, 'permissions.fs'),
  }

  const health: CapabilityHealth = input.health === undefined
    ? { ok: status !== 'error' && status !== 'unavailable', detail: null }
    : {
      ok: booleanValue(plainObject(input.health, 'health').ok, 'health.ok'),
      detail: healthDetail(input.health.detail),
    }

  const detail = input.detail === undefined ? {} : plainObject(input.detail, 'detail')

  return {
    id: `${type}:${name}`,
    type,
    name,
    version,
    scope,
    source: { kind, ref, checksum },
    status,
    permissions,
    health,
    detail,
  }
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new CapabilityError(`${label} must be a boolean`)
  return value
}

function healthDetail(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new CapabilityError('health.detail must be a string or null')
  return value.slice(0, 500)
}

export interface CapabilityToolInput {
  name: string
  plugin: string
  risk?: string | null
}

export interface CapabilityDiscoveryOptions {
  /** Repository (or deployment) root that contains `.agents/`, `plugins/`, `config/`. */
  root: string
  /** Tool face supplied by the caller (A-3's `scripts/tools.mjs` stays authoritative). */
  tools?: readonly CapabilityToolInput[]
  /** Defaults to `DSH_WFXM_MCP_CONFIG` or `<root>/config/mcp.json`. */
  mcpConfig?: string | null
}

/** Read-only discovery. Invalid entries are skipped instead of aborting the sync. */
export function discoverCapabilities(options: CapabilityDiscoveryOptions): CapabilityInput[] {
  const root = resolve(options.root)
  const found: CapabilityInput[] = []
  collect(found, discoverSkills(root))
  collect(found, discoverPlugins(root))
  collect(found, discoverMcp(root, options.mcpConfig))
  for (const tool of options.tools ?? []) {
    collect(found, [{
      type: 'tool',
      name: tool.name,
      scope: 'builtin',
      source: { kind: 'workspace', ref: `plugins/${tool.plugin}` },
      status: 'enabled',
      detail: { plugin: tool.plugin, risk: tool.risk ?? null },
    }])
  }
  return found
}

export interface CapabilitySyncOptions extends CapabilityDiscoveryOptions {
  actor?: string
}

export interface CapabilitySyncResult {
  discovered: number
  added: number
  updated: number
  unchanged: number
  /** Filesystem/workspace rows that disappeared from the source tree. */
  stale: string[]
}

/**
 * Rebuild the inventory from local sources. Rows are upserted; a row that is no
 * longer present under a filesystem/workspace source is marked `unavailable`
 * (never deleted) and the whole run leaves one audit row.
 */
export function syncCapabilities(
  store: MemoryStore,
  options: CapabilitySyncOptions,
): CapabilitySyncResult {
  const discovered = discoverCapabilities(options)
  let added = 0
  let updated = 0
  let unchanged = 0
  const seen = new Set<string>()
  for (const input of discovered) {
    const result = store.upsertCapability(input)
    seen.add(result.record.id)
    if (result.created) added += 1
    else if (result.changed) updated += 1
    else unchanged += 1
  }

  const stale: string[] = []
  for (const existing of store.listCapabilities({ limit: 100_000 })) {
    if (existing.source.kind !== 'filesystem' && existing.source.kind !== 'workspace') continue
    if (seen.has(existing.id) || existing.status === 'unavailable') continue
    store.setCapabilityStatus(existing.id, 'unavailable')
    stale.push(existing.id)
  }

  store.appendCapabilityAudit({
    action: 'sync',
    actor: options.actor ?? 'host',
    detail: {
      root: resolve(options.root),
      discovered: discovered.length,
      added,
      updated,
      unchanged,
      stale,
    },
  })

  return { discovered: discovered.length, added, updated, unchanged, stale }
}

/** Repository root from `plugins/knowledge/lib/capabilities.js`. */
export function defaultCapabilityRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
}

function collect(target: CapabilityInput[], entries: CapabilityInput[]): void {
  for (const entry of entries) {
    try {
      normalizeCapability(entry)
      target.push(entry)
    } catch {
      // A malformed skill/plugin manifest must not break the rest of the sync.
    }
  }
}

function discoverSkills(root: string): CapabilityInput[] {
  const dir = join(root, '.agents', 'skills')
  if (!existsSync(dir)) return []
  const out: CapabilityInput[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'SKILL.md')
    if (!existsSync(file)) continue
    const content = readFileSync(file, 'utf8')
    const meta = parseFrontmatter(content)
    out.push({
      type: 'skill',
      name: meta.name ?? entry.name,
      version: meta.version ?? null,
      scope: 'project',
      source: { kind: 'filesystem', ref: relative(root, file), checksum: sha256File(file) },
      status: 'enabled',
      detail: meta.description === undefined ? {} : { description: meta.description },
    })
  }
  return out
}

function discoverPlugins(root: string): CapabilityInput[] {
  const dir = join(root, 'plugins')
  if (!existsSync(dir)) return []
  const out: CapabilityInput[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pluginDir = join(dir, entry.name)
    const pkgPath = join(pluginDir, 'package.json')
    if (!existsSync(pkgPath)) continue
    let pkg: Record<string, unknown>
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const dsh = typeof pkg.dsh === 'object' && pkg.dsh !== null
      ? pkg.dsh as Record<string, unknown>
      : null
    const bundle = typeof dsh?.bundle === 'object' && dsh.bundle !== null
      ? dsh.bundle as Record<string, unknown>
      : null
    // Only dsh bundles belong in the capability inventory; helper libraries do not.
    if (typeof bundle?.patch !== 'string' && !existsSync(join(pluginDir, 'cordis.patch.yml'))) continue
    const name = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : entry.name
    const version = typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : null
    const description = typeof pkg.description === 'string' && pkg.description !== ''
      ? pkg.description
      : null
    out.push({
      type: 'plugin',
      name,
      version,
      scope: 'builtin',
      source: { kind: 'workspace', ref: `plugins/${entry.name}`, checksum: sha256File(pkgPath) },
      status: existsSync(join(pluginDir, 'lib', 'index.js')) ? 'enabled' : 'pending',
      detail: description === null ? {} : { description },
    })
  }
  return out
}

function discoverMcp(root: string, explicit: string | null | undefined): CapabilityInput[] {
  const configured = explicit === undefined
    ? process.env.DSH_WFXM_MCP_CONFIG ?? null
    : explicit
  const path = configured === null || configured === ''
    ? join(root, 'config', 'mcp.json')
    : resolve(configured)
  if (!existsSync(path)) return []
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    return [mcpConfigError(root, path, error)]
  }
  const servers = parsed.mcpServers
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    return [mcpConfigError(root, path, new Error('mcpServers must be an object'))]
  }
  const checksum = sha256File(path)
  const ref = relative(root, path) || path
  const out: CapabilityInput[] = []
  for (const [name, raw] of Object.entries(servers)) {
    const server = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
    out.push({
      type: 'mcp',
      name,
      scope: 'project',
      source: { kind: 'filesystem', ref, checksum },
      status: 'enabled',
      detail: {
        command: typeof server.command === 'string' ? server.command : null,
        url: typeof server.url === 'string' ? server.url : null,
      },
    })
  }
  return out
}

/**
 * docs/25 L4-D5: an unreadable or malformed MCP config must not look the same
 * as "this project has no MCP servers". The failure becomes one `mcp:config`
 * row with `status: error` and `detail.error`, so `capability_list` shows it
 * and the sync stays read-only instead of throwing.
 */
function mcpConfigError(root: string, path: string, error: unknown): CapabilityInput {
  const message = error instanceof Error ? error.message : String(error)
  const ref = (relative(root, path) || path).replace(/\s+/g, '_').slice(0, 512)
  return {
    type: 'mcp',
    name: 'config',
    scope: 'project',
    source: { kind: 'filesystem', ref },
    status: 'error',
    health: { ok: false, detail: message.slice(0, 500) },
    detail: { error: message, config: ref },
  }
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Minimal `key: value` frontmatter reader for SKILL.md (no YAML dependency). */
export function parseFrontmatter(content: string): Record<string, string> {
  if (!content.startsWith('---')) return {}
  const end = content.indexOf('\n---', 3)
  if (end === -1) return {}
  const out: Record<string, string> = {}
  for (const line of content.slice(3, end).split('\n')) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (match === null) continue
    let value = match[2].trim()
    if (value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    out[match[1]] = value
  }
  return out
}

/**
 * docs/25 I-5a: install proposals. The model may only file a proposal; the host
 * approves and executes it on the control plane. `pending` is the only state a
 * model can create; every other transition is host-owned.
 */
export const CAPABILITY_PROPOSAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'installed',
  'failed',
  'rolled-back',
] as const

export type CapabilityProposalStatus = (typeof CAPABILITY_PROPOSAL_STATUSES)[number]

export interface CapabilityProposalInput {
  type: CapabilityType
  name: string
  sourceKind: CapabilitySourceKind
  sourceRef: string
  checksum: string
  reason: string
  actor: string
  detail?: Record<string, unknown>
  expiresAt: string
  /** docs/25 I-5c: originating task thread and the approval card ticket. */
  taskId?: string | null
  approvalId?: string | null
}

export interface CapabilityProposal {
  id: string
  type: CapabilityType
  name: string
  sourceKind: CapabilitySourceKind
  sourceRef: string
  checksum: string
  reason: string
  status: CapabilityProposalStatus
  actor: string
  detail: Record<string, unknown>
  result: Record<string, unknown>
  createdAt: string
  expiresAt: string
  resolvedAt: string | null
  installedAt: string | null
  taskId: string | null
  approvalId: string | null
}

export interface CapabilityProposalFilter {
  status?: CapabilityProposalStatus
  limit?: number
}
