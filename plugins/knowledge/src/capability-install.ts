/**
 * docs/25 I-5a: local skill installation pipeline.
 *
 * The model may only **propose** an install (`capability_propose_install`, R1).
 * The host control plane (`scripts/capability-install.mjs` or an admin profile)
 * approves the proposal and then copies the skill into `.agents/skills/<name>/`.
 *
 * I-5a is deliberately narrow: local directories only, skill only, no network,
 * no npm/git checkout. Every transition writes `capability_audit`.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  normalizeCapability,
  parseFrontmatter,
  sha256File,
  type CapabilityProposal,
  type CapabilityRecord,
  type CapabilitySourceKind,
  type CapabilityType,
} from './capabilities.js'
import type { MemoryStore } from './store.js'

/** Same 7-day window as memory proposals: long enough for a weekly check-in. */
export const SKILL_INSTALL_TTL_DAYS = 7
/** Bounds for what one proposal may copy; a skill is documentation, not a repo. */
const MAX_FILES = 500
const MAX_BYTES = 10 * 1024 * 1024
const MAX_DEPTH = 20
/** Target directory name; also blocks `.`/`..` and path separators. */
const SKILL_DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export class CapabilityInstallError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CapabilityInstallError'
    this.code = code
  }
}

/** Structural twin of `policy.capabilities`; no governance import. */
export interface CapabilityInstallPolicy {
  install: 'deny' | 'ask' | 'allow'
  sources: readonly CapabilitySourceKind[]
  network: 'off' | 'allowlist' | 'ask'
  allow: readonly string[]
  deny: readonly string[]
  skillTrust: 'owner' | 'signed' | 'any'
  autoEnable: boolean
}

export interface CapabilityInstallRequest {
  type: CapabilityType
  name: string
  sourceKind: CapabilitySourceKind
}

export type InstallDecision = 'allow' | 'ask' | 'deny' | 'unsupported'

export interface InstallPolicyCheck {
  decision: InstallDecision
  reason: string
}

/** Prefix/suffix `*` is enough for capability names; no glob dependency. */
function matchesPattern(pattern: string, name: string): boolean {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  if (pattern.startsWith('*')) return name.endsWith(pattern.slice(1))
  return name === pattern
}

/**
 * Evaluate the install policy. `deny` wins over everything; `ask` still needs an
 * approved proposal because the model can never execute the install itself.
 */
export function evaluateInstallPolicy(
  policy: CapabilityInstallPolicy,
  request: CapabilityInstallRequest,
): InstallPolicyCheck {
  const denied = policy.deny.find((pattern) => matchesPattern(pattern, request.name))
  if (denied !== undefined) {
    return { decision: 'deny', reason: `denied by policy pattern "${denied}"` }
  }
  if (policy.install === 'deny') {
    return { decision: 'deny', reason: 'installation is disabled (capabilities.install = deny)' }
  }
  if (!policy.sources.includes(request.sourceKind)) {
    return {
      decision: 'deny',
      reason: `source kind "${request.sourceKind}" is not allowed by capabilities.sources`,
    }
  }
  if (policy.allow.length > 0 && !policy.allow.some((pattern) => matchesPattern(pattern, request.name))) {
    return { decision: 'deny', reason: 'name does not match capabilities.allow' }
  }
  if (request.type === 'skill' && policy.skillTrust === 'signed') {
    return {
      decision: 'unsupported',
      reason: 'capabilities.skillTrust = signed is not implemented; use owner or any',
    }
  }
  if (policy.install === 'ask') {
    return { decision: 'ask', reason: 'owner approval is required (capabilities.install = ask)' }
  }
  return { decision: 'allow', reason: 'installation is allowed by policy' }
}

interface TreeScan {
  files: string[]
  bytes: number
}

function scanTree(dir: string, depth = 0): TreeScan {
  if (depth > MAX_DEPTH) {
    throw new CapabilityInstallError('too-deep', `skill tree is deeper than ${MAX_DEPTH} levels`)
  }
  const files: string[] = []
  let bytes = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      throw new CapabilityInstallError('unsupported-entry', `symbolic links are not allowed: ${path}`)
    }
    if (entry.isDirectory()) {
      const nested = scanTree(path, depth + 1)
      files.push(...nested.files)
      bytes += nested.bytes
    } else if (entry.isFile()) {
      files.push(path)
      bytes += statSync(path).size
    } else {
      throw new CapabilityInstallError('unsupported-entry', `unsupported file type: ${path}`)
    }
    if (files.length > MAX_FILES) {
      throw new CapabilityInstallError('too-large', `skill has more than ${MAX_FILES} files`)
    }
    if (bytes > MAX_BYTES) {
      throw new CapabilityInstallError('too-large', `skill is larger than ${MAX_BYTES} bytes`)
    }
  }
  return { files, bytes }
}

function copyTree(src: string, dest: string, depth = 0): void {
  if (depth > MAX_DEPTH) {
    throw new CapabilityInstallError('too-deep', `skill tree is deeper than ${MAX_DEPTH} levels`)
  }
  mkdirSync(dest, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name)
    const to = join(dest, entry.name)
    if (entry.isSymbolicLink()) {
      throw new CapabilityInstallError('unsupported-entry', `symbolic links are not allowed: ${from}`)
    }
    if (entry.isDirectory()) copyTree(from, to, depth + 1)
    else if (entry.isFile()) copyFileSync(from, to)
    else throw new CapabilityInstallError('unsupported-entry', `unsupported file type: ${from}`)
  }
}

function assertSkillSource(sourceDir: string): string {
  if (!existsSync(sourceDir)) {
    throw new CapabilityInstallError('source-missing', `skill directory does not exist: ${sourceDir}`)
  }
  if (!statSync(sourceDir).isDirectory()) {
    throw new CapabilityInstallError('source-not-directory', `skill source is not a directory: ${sourceDir}`)
  }
  const skillMd = join(sourceDir, 'SKILL.md')
  if (!existsSync(skillMd)) {
    throw new CapabilityInstallError('missing-skill-md', `skill directory has no SKILL.md: ${sourceDir}`)
  }
  if (lstatSync(skillMd).isSymbolicLink() || !statSync(skillMd).isFile()) {
    throw new CapabilityInstallError('unsupported-entry', `SKILL.md must be a regular file: ${skillMd}`)
  }
  return skillMd
}

function assertChecksum(value: string, label: string): string {
  const normalized = value.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new CapabilityInstallError('invalid-checksum', `${label} must be a sha256 hex digest`)
  }
  return normalized
}

function assertName(value: string, label = 'skill'): string {
  if (!SKILL_DIR_NAME.test(value)) {
    throw new CapabilityInstallError(
      'invalid-name',
      `${label} name "${value}" must match ${SKILL_DIR_NAME.source}`,
    )
  }
  return value
}

export interface ProposeSkillInstallInput {
  path: string
  name?: string
  reason?: string
  expectedChecksum?: string
  actor?: string
  root?: string
  now?: Date
  /** docs/25 I-5c: task thread that owns the conversation (for approval cards). */
  taskId?: string | null
}

export interface ProposeSkillInstallResult {
  proposal: CapabilityProposal
  alreadyPending: boolean
  name: string
  checksum: string
  files: number
  bytes: number
}

/**
 * File a pending install proposal. Nothing is copied or enabled here: only the
 * source is read (SKILL.md + tree bounds) and the checksum is recorded.
 */
export function proposeSkillInstall(
  store: MemoryStore,
  input: ProposeSkillInstallInput,
): ProposeSkillInstallResult {
  const root = resolve(input.root ?? process.cwd())
  const sourceDir = resolve(isAbsolute(input.path) ? input.path : join(root, input.path))
  const skillMd = assertSkillSource(sourceDir)
  const tree = scanTree(sourceDir)
  const checksum = sha256File(skillMd)
  if (input.expectedChecksum !== undefined
    && assertChecksum(input.expectedChecksum, 'expectedChecksum') !== checksum) {
    throw new CapabilityInstallError('checksum-mismatch', 'source SKILL.md does not match expectedChecksum')
  }
  const meta = parseFrontmatter(readFileSync(skillMd, 'utf8'))
  const name = assertName(input.name?.trim() || meta.name?.trim() || basename(sourceDir))
  const sourceRef = relative(root, skillMd) || skillMd
  const version = meta.version?.trim() === '' ? null : meta.version?.trim() ?? null
  // Reuse the inventory contract so a proposal cannot record an invalid manifest.
  normalizeCapability({
    type: 'skill',
    name,
    ...version === null ? {} : { version },
    scope: 'project',
    source: { kind: 'filesystem', ref: sourceRef, checksum },
  })

  const pending = store
    .listCapabilityProposals({ status: 'pending', limit: 100_000 })
    .find((item) => item.type === 'skill'
      && item.name === name
      && item.sourceRef === sourceRef
      && item.checksum === checksum)
  if (pending !== undefined) {
    return { proposal: pending, alreadyPending: true, name, checksum, files: tree.files.length, bytes: tree.bytes }
  }

  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + SKILL_INSTALL_TTL_DAYS * 86_400_000).toISOString()
  const actor = input.actor ?? 'model'
  const proposal = store.insertCapabilityProposal({
    type: 'skill',
    name,
    sourceKind: 'filesystem',
    sourceRef,
    checksum,
    reason: input.reason?.trim() || `install skill ${name} from ${sourceRef}`,
    actor,
    detail: { files: tree.files.length, bytes: tree.bytes, version, path: sourceDir },
    expiresAt,
    taskId: input.taskId ?? null,
  })
  store.appendCapabilityAudit({
    action: 'install',
    actor,
    detail: { phase: 'proposed', proposalId: proposal.id, name, sourceRef, checksum },
  })
  return { proposal, alreadyPending: false, name, checksum, files: tree.files.length, bytes: tree.bytes }
}

export interface DecideProposalOptions {
  actor?: string
  now?: Date
}

/** Owner decision on the control plane: pending -> approved | rejected. */
export function decideCapabilityProposal(
  store: MemoryStore,
  proposalId: string,
  decision: 'approve' | 'reject',
  options: DecideProposalOptions = {},
): CapabilityProposal {
  const now = options.now ?? new Date()
  store.expireCapabilityProposals(now.toISOString())
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.status !== 'pending') {
    throw new CapabilityInstallError('not-pending', `proposal is already ${proposal.status}`)
  }
  const status = decision === 'approve' ? 'approved' : 'rejected'
  store.resolveCapabilityProposal(proposalId, status, { at: now.toISOString() })
  const actor = options.actor ?? 'owner'
  store.appendCapabilityAudit({
    action: 'install',
    actor,
    detail: { phase: status, proposalId },
  })
  return store.getCapabilityProposal(proposalId) as CapabilityProposal
}

export interface CapabilityApprovalDecisionInput {
  proposalId: string
  decision: 'approved' | 'rejected'
  actor: string
  root: string
  policy: CapabilityInstallPolicy
  now?: Date
}

export interface CapabilityApprovalDecisionResult {
  ok: boolean
  code: 'installed' | 'rejected' | 'not-found' | 'not-pending' | 'install-failed'
  proposal: CapabilityProposal | null
  message: string
}

/**
 * docs/25 I-5c: the Feishu card's decision, applied on the host.
 *
 * `approve` decides then installs; `reject` only decides. A repeated click is
 * `not-pending` rather than an error. A failed install leaves the proposal in
 * `approved` so `capability-install.mjs install` can retry it manually.
 */
export function applyCapabilityApprovalDecision(
  store: MemoryStore,
  input: CapabilityApprovalDecisionInput,
): CapabilityApprovalDecisionResult {
  const proposal = store.getCapabilityProposal(input.proposalId)
  if (proposal === null) {
    return {
      ok: false,
      code: 'not-found',
      proposal: null,
      message: `提案不存在：${input.proposalId}`,
    }
  }
  if (proposal.status !== 'pending') {
    return {
      ok: false,
      code: 'not-pending',
      proposal,
      message: `提案已处理：${proposal.type} ${proposal.name}（${proposal.status}）`,
    }
  }
  const label = `${proposal.type} ${proposal.name}`
  const now = input.now === undefined ? {} : { now: input.now }
  if (input.decision === 'rejected') {
    decideCapabilityProposal(store, input.proposalId, 'reject', { actor: input.actor, ...now })
    return {
      ok: true,
      code: 'rejected',
      proposal: store.getCapabilityProposal(input.proposalId),
      message: `已拒绝 ${label}`,
    }
  }
  decideCapabilityProposal(store, input.proposalId, 'approve', { actor: input.actor, ...now })
  try {
    const installed = installCapabilityProposal(store, input.proposalId, {
      root: input.root,
      policy: input.policy,
      actor: input.actor,
      ...now,
    })
    return {
      ok: true,
      code: 'installed',
      proposal: store.getCapabilityProposal(input.proposalId),
      message: `已安装 ${label} → ${installed.target}`,
    }
  } catch (error) {
    return {
      ok: false,
      code: 'install-failed',
      proposal: store.getCapabilityProposal(input.proposalId),
      message: `安装失败 ${label}：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export interface InstallSkillOptions {
  root: string
  policy: CapabilityInstallPolicy
  actor?: string
  now?: Date
  /** Update an existing skill in place, keeping a backup for rollback. */
  replace?: boolean
}

export interface InstallSkillResult {
  proposalId: string
  capabilityId: string
  name: string
  target: string
  checksum: string
  record: CapabilityRecord
}

function stagingDir(root: string, proposalId: string): string {
  return join(root, '.agents', '.capability-install', proposalId)
}

/**
 * Execute an approved proposal. The source checksum is verified again, the copy
 * is staged outside `skills/`, verified once more, then renamed into place.
 */
export function installSkillProposal(
  store: MemoryStore,
  proposalId: string,
  options: InstallSkillOptions,
): InstallSkillResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  store.expireCapabilityProposals(now.toISOString())
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.type !== 'skill') {
    throw new CapabilityInstallError('unsupported-type', `I-5a only installs skills, not ${proposal.type}`)
  }
  if (proposal.status !== 'approved') {
    throw new CapabilityInstallError(
      'not-approved',
      `proposal is ${proposal.status}; the owner must approve it first`,
    )
  }
  const check = evaluateInstallPolicy(options.policy, {
    type: 'skill',
    name: proposal.name,
    sourceKind: 'filesystem',
  })
  if (check.decision === 'deny' || check.decision === 'unsupported') {
    store.appendCapabilityAudit({
      action: 'install',
      actor,
      detail: { phase: 'denied', proposalId, reason: check.reason },
    })
    throw new CapabilityInstallError('policy-denied', check.reason)
  }

  const root = resolve(options.root)
  const target = join(root, '.agents', 'skills', proposal.name)
  const targetExists = existsSync(target)
  if (targetExists && options.replace !== true) {
    throw new CapabilityInstallError('target-exists', `target already exists: ${relative(root, target)}`)
  }
  const skillMd = resolve(root, proposal.sourceRef)
  if (!existsSync(skillMd)) {
    throw new CapabilityInstallError('source-missing', `source disappeared: ${proposal.sourceRef}`)
  }
  const actual = sha256File(skillMd)
  if (actual !== proposal.checksum) {
    const reason = `source changed after approval (expected ${proposal.checksum}, got ${actual})`
    store.resolveCapabilityProposal(proposalId, 'failed', { result: { reason }, at: now.toISOString() })
    store.appendCapabilityAudit({ action: 'install', actor, detail: { phase: 'failed', proposalId, reason } })
    throw new CapabilityInstallError('checksum-mismatch', reason)
  }

  const staging = stagingDir(root, proposal.id)
  rmSync(staging, { recursive: true, force: true })
  let backup: string | null = null
  try {
    const sourceDir = dirname(skillMd)
    scanTree(sourceDir)
    copyTree(sourceDir, staging)
    const staged = sha256File(join(staging, 'SKILL.md'))
    if (staged !== proposal.checksum) {
      throw new CapabilityInstallError('checksum-mismatch', 'staged copy does not match the approved checksum')
    }
    if (targetExists) {
      backup = join(root, '.agents', '.capability-backup', proposal.id)
      rmSync(backup, { recursive: true, force: true })
      mkdirSync(dirname(backup), { recursive: true })
      renameSync(target, backup)
    }
    mkdirSync(dirname(target), { recursive: true })
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    if (backup !== null && existsSync(backup) && !existsSync(target)) renameSync(backup, target)
    const reason = error instanceof Error ? error.message : String(error)
    store.resolveCapabilityProposal(proposalId, 'failed', { result: { reason }, at: now.toISOString() })
    store.appendCapabilityAudit({ action: 'install', actor, detail: { phase: 'failed', proposalId, reason } })
    if (error instanceof CapabilityInstallError) throw error
    throw new CapabilityInstallError('install-failed', reason)
  }

  const meta = parseFrontmatter(readFileSync(join(target, 'SKILL.md'), 'utf8'))
  const { record } = store.upsertCapability({
    type: 'skill',
    name: proposal.name,
    version: meta.version?.trim() === '' ? null : meta.version?.trim() ?? null,
    scope: 'project',
    source: {
      kind: 'filesystem',
      ref: relative(root, join(target, 'SKILL.md')),
      checksum: proposal.checksum,
    },
    status: 'enabled',
    detail: {
      description: meta.description?.trim() ?? null,
      proposalId: proposal.id,
      installedBy: actor,
    },
  })
  const backupRel = backup === null ? null : relative(root, backup)
  store.resolveCapabilityProposal(proposalId, 'installed', {
    result: { capabilityId: record.id, target: relative(root, target), backup: backupRel },
    at: now.toISOString(),
    installedAt: now.toISOString(),
  })
  store.appendCapabilityAudit({
    capabilityId: record.id,
    action: 'install',
    actor,
    detail: {
      phase: 'installed',
      proposalId,
      target: relative(root, target),
      checksum: proposal.checksum,
      backup: backupRel,
    },
  })
  return {
    proposalId,
    capabilityId: record.id,
    name: proposal.name,
    target,
    checksum: proposal.checksum,
    record,
  }
}

export interface RollbackSkillOptions {
  root: string
  actor?: string
  now?: Date
}

export interface RollbackSkillResult {
  proposalId: string
  capabilityId: string
  target: string
}

/**
 * Remove a skill that this pipeline installed. Refuses when SKILL.md changed,
 * so an owner edit is never silently discarded.
 */
export function rollbackSkillInstall(
  store: MemoryStore,
  proposalId: string,
  options: RollbackSkillOptions,
): RollbackSkillResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.status !== 'installed') {
    throw new CapabilityInstallError('not-installed', `proposal is ${proposal.status}, not installed`)
  }
  const root = resolve(options.root)
  const target = join(root, '.agents', 'skills', proposal.name)
  if (!existsSync(target)) {
    throw new CapabilityInstallError('target-missing', `installed skill is gone: ${relative(root, target)}`)
  }
  const backupRel = typeof proposal.result.backup === 'string' ? proposal.result.backup : null
  const backup = backupRel === null ? null : resolve(root, backupRel)
  if (backup !== null && !existsSync(backup)) {
    throw new CapabilityInstallError('backup-missing', `backup for ${proposal.name} is gone: ${backupRel}`)
  }
  const current = sha256File(join(target, 'SKILL.md'))
  if (current !== proposal.checksum) {
    throw new CapabilityInstallError('target-modified', 'SKILL.md changed after install; refusing to remove it')
  }
  rmSync(target, { recursive: true, force: true })
  const capabilityId = `skill:${proposal.name}`
  if (backup !== null) {
    renameSync(backup, target)
    const meta = parseFrontmatter(readFileSync(join(target, 'SKILL.md'), 'utf8'))
    store.upsertCapability({
      type: 'skill',
      name: proposal.name,
      version: meta.version?.trim() === '' ? null : meta.version?.trim() ?? null,
      scope: 'project',
      source: {
        kind: 'filesystem',
        ref: relative(root, join(target, 'SKILL.md')),
        checksum: sha256File(join(target, 'SKILL.md')),
      },
      status: 'enabled',
      detail: { description: meta.description?.trim() ?? null, restoredFrom: proposal.id },
    })
  } else {
    store.setCapabilityStatus(capabilityId, 'unavailable')
  }
  store.resolveCapabilityProposal(proposalId, 'rolled-back', {
    result: { ...proposal.result, rolledBackAt: now.toISOString() },
    at: now.toISOString(),
  })
  store.appendCapabilityAudit({
    capabilityId,
    action: 'remove',
    actor,
    detail: {
      phase: 'rolled-back',
      proposalId,
      target: relative(root, target),
      restored: backup !== null,
    },
  })
  return { proposalId, capabilityId, target }
}

export interface SkillStateOptions {
  root: string
  actor?: string
  now?: Date
}

export interface SkillStateResult {
  capabilityId: string
  status: 'enabled' | 'disabled'
  target: string
}

function skillPaths(root: string, name: string): { active: string; disabled: string } {
  return {
    active: join(root, '.agents', 'skills', name),
    disabled: join(root, '.agents', 'skills-disabled', name),
  }
}

/**
 * Move a skill between `skills/` and `skills-disabled/` and mirror the change in
 * the inventory. This is intentionally limited to skills: mounting a plugin or
 * MCP server still needs a dsh restart.
 */
export function setSkillEnabled(
  store: MemoryStore,
  name: string,
  enabled: boolean,
  options: SkillStateOptions,
): SkillStateResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const safeName = assertName(name)
  const root = resolve(options.root)
  const { active, disabled } = skillPaths(root, safeName)
  const capabilityId = `skill:${safeName}`
  const record = store.getCapability(capabilityId)
  if (record === null) {
    throw new CapabilityInstallError('not-found', `skill ${safeName} is not in the inventory`)
  }
  const activeExists = existsSync(active)
  const disabledExists = existsSync(disabled)
  if (activeExists && disabledExists) {
    throw new CapabilityInstallError('ambiguous', `both ${relative(root, active)} and ${relative(root, disabled)} exist`)
  }
  if (enabled) {
    if (activeExists) return { capabilityId, status: 'enabled', target: relative(root, active) }
    if (!disabledExists) throw new CapabilityInstallError('not-found', `skill directory is missing: ${relative(root, active)}`)
    mkdirSync(dirname(active), { recursive: true })
    renameSync(disabled, active)
  } else {
    if (disabledExists) return { capabilityId, status: 'disabled', target: relative(root, disabled) }
    if (!activeExists) throw new CapabilityInstallError('not-found', `skill directory is missing: ${relative(root, active)}`)
    mkdirSync(dirname(disabled), { recursive: true })
    renameSync(active, disabled)
  }
  store.setCapabilityStatus(capabilityId, enabled ? 'enabled' : 'disabled')
  store.appendCapabilityAudit({
    capabilityId,
    action: enabled ? 'enable' : 'disable',
    actor,
    detail: {
      phase: enabled ? 'enabled' : 'disabled',
      target: relative(root, enabled ? active : disabled),
      at: now.toISOString(),
    },
  })
  return {
    capabilityId,
    status: enabled ? 'enabled' : 'disabled',
    target: relative(root, enabled ? active : disabled),
  }
}

export function enableSkill(store: MemoryStore, name: string, options: SkillStateOptions): SkillStateResult {
  return setSkillEnabled(store, name, true, options)
}

export function disableSkill(store: MemoryStore, name: string, options: SkillStateOptions): SkillStateResult {
  return setSkillEnabled(store, name, false, options)
}

// ---------------------------------------------------------------------------
// I-5b: MCP / plugin adapters. Tools are not installed separately — they ship
// inside a plugin bundle, so a `tool` proposal points the caller at `plugin`.
// ---------------------------------------------------------------------------

const MCP_NAME = /^[A-Za-z0-9_-]{1,32}$/
const MAX_MCP_BYTES = 64 * 1024

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CapabilityInstallError('invalid-input', `${label} must be an object`)
  }
  return value as Record<string, unknown>
}

/** Stable JSON for comparing an installed entry with the current config. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
}

function readJsonFile(path: string, label: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new CapabilityInstallError('source-missing', `${label} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new CapabilityInstallError('invalid-json', `${label} is not valid JSON`)
  }
}

function stringRecord(value: unknown, label: string): Record<string, string> {
  const object = plainObject(value, label)
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(object)) {
    if (typeof item !== 'string') {
      throw new CapabilityInstallError('invalid-input', `${label}.${key} must be a string`)
    }
    out[key] = item
  }
  return out
}

/** One `mcpServers[name]` entry: stdio (`command`) or streamable HTTP (`url`). */
function validateMcpEntry(raw: unknown): Record<string, unknown> {
  const entry = plainObject(raw, 'MCP server entry')
  const command = typeof entry.command === 'string' ? entry.command.trim() : ''
  const url = typeof entry.url === 'string' ? entry.url.trim() : ''
  if ((command === '') === (url === '')) {
    throw new CapabilityInstallError('invalid-mcp', 'MCP entry must have exactly one of command or url')
  }
  const allowed = command === ''
    ? ['url', 'headers']
    : ['command', 'args', 'env', 'cwd']
  for (const key of Object.keys(entry)) {
    if (!allowed.includes(key)) {
      throw new CapabilityInstallError('invalid-mcp', `unsupported MCP field "${key}"`)
    }
  }
  if (command !== '') {
    if (entry.args !== undefined) {
      if (!Array.isArray(entry.args) || entry.args.some((item) => typeof item !== 'string')) {
        throw new CapabilityInstallError('invalid-mcp', 'MCP args must be an array of strings')
      }
    }
    if (entry.env !== undefined) stringRecord(entry.env, 'MCP env')
    if (entry.cwd !== undefined && (typeof entry.cwd !== 'string' || entry.cwd.trim() === '')) {
      throw new CapabilityInstallError('invalid-mcp', 'MCP cwd must be a non-empty string')
    }
  } else {
    if (!/^https?:\/\//.test(url)) {
      throw new CapabilityInstallError('invalid-mcp', 'MCP url must start with http:// or https://')
    }
    if (entry.headers !== undefined) stringRecord(entry.headers, 'MCP headers')
  }
  return entry
}

function mcpConfigPath(root: string): string {
  return join(root, 'config', 'mcp.json')
}

function readMcpConfig(root: string): Record<string, unknown> {
  const path = mcpConfigPath(root)
  if (!existsSync(path)) return { mcpServers: {} }
  const parsed = plainObject(readJsonFile(path, 'config/mcp.json'), 'config/mcp.json')
  if (parsed.mcpServers === undefined) return { ...parsed, mcpServers: {} }
  plainObject(parsed.mcpServers, 'config/mcp.json mcpServers')
  return parsed
}

function findPendingProposal(
  store: MemoryStore,
  type: CapabilityType,
  name: string,
  sourceRef: string,
  checksum: string,
): CapabilityProposal | undefined {
  return store
    .listCapabilityProposals({ status: 'pending', limit: 100_000 })
    .find((item) => item.type === type
      && item.name === name
      && item.sourceRef === sourceRef
      && item.checksum === checksum)
}

function proposalExpiryAt(now: Date): string {
  return new Date(now.getTime() + SKILL_INSTALL_TTL_DAYS * 86_400_000).toISOString()
}

function auditProposal(
  store: MemoryStore,
  proposal: CapabilityProposal,
  actor: string,
): void {
  store.appendCapabilityAudit({
    action: 'install',
    actor,
    detail: {
      phase: 'proposed',
      proposalId: proposal.id,
      type: proposal.type,
      name: proposal.name,
      sourceRef: proposal.sourceRef,
      checksum: proposal.checksum,
    },
  })
}

function assertApproved(
  store: MemoryStore,
  proposalId: string,
  type: CapabilityType,
  options: InstallSkillOptions,
): CapabilityProposal {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  store.expireCapabilityProposals(now.toISOString())
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.type !== type) {
    throw new CapabilityInstallError('unsupported-type', `proposal is a ${proposal.type}, not ${type}`)
  }
  if (proposal.status !== 'approved') {
    throw new CapabilityInstallError(
      'not-approved',
      `proposal is ${proposal.status}; the owner must approve it first`,
    )
  }
  const check = evaluateInstallPolicy(options.policy, {
    type,
    name: proposal.name,
    sourceKind: 'filesystem',
  })
  if (check.decision === 'deny' || check.decision === 'unsupported') {
    store.appendCapabilityAudit({
      action: 'install',
      actor,
      detail: { phase: 'denied', proposalId, reason: check.reason },
    })
    throw new CapabilityInstallError('policy-denied', check.reason)
  }
  return proposal
}

function verifySource(
  store: MemoryStore,
  proposal: CapabilityProposal,
  path: string,
  options: InstallSkillOptions,
): void {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  if (!existsSync(path)) {
    throw new CapabilityInstallError('source-missing', `source disappeared: ${proposal.sourceRef}`)
  }
  const actual = sha256File(path)
  if (actual === proposal.checksum) return
  const reason = `source changed after approval (expected ${proposal.checksum}, got ${actual})`
  store.resolveCapabilityProposal(proposal.id, 'failed', { result: { reason }, at: now.toISOString() })
  store.appendCapabilityAudit({ action: 'install', actor, detail: { phase: 'failed', proposalId: proposal.id, reason } })
  throw new CapabilityInstallError('checksum-mismatch', reason)
}

function recordInstalled(
  store: MemoryStore,
  proposal: CapabilityProposal,
  actor: string,
  now: Date,
  input: Parameters<MemoryStore['upsertCapability']>[0],
  target: string,
  extra: Record<string, unknown> = {},
): CapabilityRecord {
  const { record } = store.upsertCapability(input)
  store.resolveCapabilityProposal(proposal.id, 'installed', {
    result: { capabilityId: record.id, target, ...extra },
    at: now.toISOString(),
    installedAt: now.toISOString(),
  })
  store.appendCapabilityAudit({
    capabilityId: record.id,
    action: 'install',
    actor,
    detail: { phase: 'installed', proposalId: proposal.id, target, checksum: proposal.checksum, ...extra },
  })
  return record
}

export interface ProposeMcpInstallInput {
  path: string
  name: string
  reason?: string
  expectedChecksum?: string
  actor?: string
  root?: string
  now?: Date
  taskId?: string | null
}

/** File a proposal for one local MCP server entry (`config/mcp.json` shape). */
export function proposeMcpInstall(
  store: MemoryStore,
  input: ProposeMcpInstallInput,
): ProposeSkillInstallResult {
  const root = resolve(input.root ?? process.cwd())
  const name = input.name.trim()
  if (!MCP_NAME.test(name)) {
    throw new CapabilityInstallError('invalid-name', `MCP server name "${name}" must match ${MCP_NAME.source}`)
  }
  const file = resolve(isAbsolute(input.path) ? input.path : join(root, input.path))
  if (!existsSync(file) || !statSync(file).isFile() || lstatSync(file).isSymbolicLink()) {
    throw new CapabilityInstallError('source-missing', `MCP descriptor must be a regular file: ${file}`)
  }
  if (statSync(file).size > MAX_MCP_BYTES) {
    throw new CapabilityInstallError('too-large', `MCP descriptor is larger than ${MAX_MCP_BYTES} bytes`)
  }
  const checksum = sha256File(file)
  if (input.expectedChecksum !== undefined
    && assertChecksum(input.expectedChecksum, 'expectedChecksum') !== checksum) {
    throw new CapabilityInstallError('checksum-mismatch', 'MCP descriptor does not match expectedChecksum')
  }
  const entry = validateMcpEntry(readJsonFile(file, 'MCP descriptor'))
  const sourceRef = relative(root, file) || file
  const actor = input.actor ?? 'model'
  const pending = findPendingProposal(store, 'mcp', name, sourceRef, checksum)
  if (pending !== undefined) {
    return { proposal: pending, alreadyPending: true, name, checksum, files: 1, bytes: statSync(file).size }
  }
  const now = input.now ?? new Date()
  const proposal = store.insertCapabilityProposal({
    type: 'mcp',
    name,
    sourceKind: 'filesystem',
    sourceRef,
    checksum,
    reason: input.reason?.trim() || `install MCP server ${name} from ${sourceRef}`,
    actor,
    detail: { mode: entry.url === undefined ? 'stdio' : 'streamable-http', path: file },
    expiresAt: proposalExpiryAt(now),
    taskId: input.taskId ?? null,
  })
  auditProposal(store, proposal, actor)
  return { proposal, alreadyPending: false, name, checksum, files: 1, bytes: statSync(file).size }
}

export interface InstallMcpResult {
  proposalId: string
  capabilityId: string
  name: string
  target: string
  checksum: string
  record: CapabilityRecord
}

/** Merge one approved server entry into `config/mcp.json`. */
export function installMcpProposal(
  store: MemoryStore,
  proposalId: string,
  options: InstallSkillOptions,
): InstallMcpResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const proposal = assertApproved(store, proposalId, 'mcp', options)
  const root = resolve(options.root)
  const source = resolve(root, proposal.sourceRef)
  verifySource(store, proposal, source, options)
  const entry = validateMcpEntry(readJsonFile(source, 'MCP descriptor'))

  const config = readMcpConfig(root)
  const servers = config.mcpServers as Record<string, unknown>
  if (servers[proposal.name] !== undefined) {
    throw new CapabilityInstallError('target-exists', `MCP server "${proposal.name}" already exists in config/mcp.json`)
  }
  writeJsonAtomic(mcpConfigPath(root), {
    ...config,
    mcpServers: { ...servers, [proposal.name]: entry },
  })

  const checksum = sha256File(mcpConfigPath(root))
  const record = recordInstalled(store, proposal, actor, now, {
    type: 'mcp',
    name: proposal.name,
    scope: 'project',
    source: { kind: 'filesystem', ref: 'config/mcp.json', checksum },
    status: 'pending',
    health: { ok: false, detail: 'restart required (config/mcp.json written)' },
    detail: {
      command: typeof entry.command === 'string' ? entry.command : null,
      url: typeof entry.url === 'string' ? entry.url : null,
      restartRequired: true,
      proposalId: proposal.id,
    },
  }, 'config/mcp.json', { entry })
  return {
    proposalId,
    capabilityId: record.id,
    name: proposal.name,
    target: 'config/mcp.json',
    checksum: proposal.checksum,
    record,
  }
}

export interface RollbackMcpResult {
  proposalId: string
  capabilityId: string
  target: string
}

/** Remove the entry this pipeline installed, refusing a hand-edited entry. */
export function rollbackMcpInstall(
  store: MemoryStore,
  proposalId: string,
  options: RollbackSkillOptions,
): RollbackMcpResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.type !== 'mcp') {
    throw new CapabilityInstallError('unsupported-type', `proposal is a ${proposal.type}, not mcp`)
  }
  if (proposal.status !== 'installed') {
    throw new CapabilityInstallError('not-installed', `proposal is ${proposal.status}, not installed`)
  }
  const root = resolve(options.root)
  const config = readMcpConfig(root)
  const servers = config.mcpServers as Record<string, unknown>
  const current = servers[proposal.name]
  if (current === undefined) {
    throw new CapabilityInstallError('target-missing', `MCP server "${proposal.name}" is already gone`)
  }
  const expected = proposal.result.entry
  if (expected === undefined || canonicalJson(current) !== canonicalJson(expected)) {
    throw new CapabilityInstallError('target-modified', 'MCP entry changed after install; refusing to remove it')
  }
  const next = { ...servers }
  delete next[proposal.name]
  writeJsonAtomic(mcpConfigPath(root), { ...config, mcpServers: next })
  const capabilityId = `mcp:${proposal.name}`
  store.setCapabilityStatus(capabilityId, 'unavailable')
  store.resolveCapabilityProposal(proposalId, 'rolled-back', {
    result: { ...proposal.result, rolledBackAt: now.toISOString() },
    at: now.toISOString(),
  })
  store.appendCapabilityAudit({
    capabilityId,
    action: 'remove',
    actor,
    detail: { phase: 'rolled-back', proposalId, target: 'config/mcp.json' },
  })
  return { proposalId, capabilityId, target: mcpConfigPath(root) }
}

export interface ProposePluginInstallInput {
  path: string
  name?: string
  reason?: string
  expectedChecksum?: string
  actor?: string
  root?: string
  now?: Date
  taskId?: string | null
}

interface BundleSource {
  packageJson: string
  packageName: string
  version: string | null
  description: string | null
  targetDir: string
  patchRef: string
  bytes: number
}

function assertBundleSource(sourceDir: string, requestedName?: string): BundleSource {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new CapabilityInstallError('source-not-directory', `plugin bundle is not a directory: ${sourceDir}`)
  }
  const packageJson = join(sourceDir, 'package.json')
  if (!existsSync(packageJson) || lstatSync(packageJson).isSymbolicLink()) {
    throw new CapabilityInstallError('missing-package-json', `plugin bundle has no package.json: ${sourceDir}`)
  }
  const pkg = plainObject(readJsonFile(packageJson, 'plugin package.json'), 'plugin package.json')
  const packageName = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  if (packageName === '') {
    throw new CapabilityInstallError('invalid-plugin', 'plugin package.json has no name')
  }
  const dsh = pkg.dsh === undefined ? {} : plainObject(pkg.dsh, 'plugin dsh')
  const bundle = dsh.bundle === undefined ? null : plainObject(dsh.bundle, 'plugin dsh.bundle')
  const patch = typeof bundle?.patch === 'string' ? bundle.patch : null
  const patchRef = patch ?? 'cordis.patch.yml'
  const patchPath = resolve(sourceDir, patchRef)
  if (!patchPath.startsWith(`${sourceDir}/`) || !existsSync(patchPath)) {
    throw new CapabilityInstallError('invalid-plugin', `plugin bundle patch is missing: ${patchRef}`)
  }
  if (!existsSync(join(sourceDir, 'lib', 'index.js'))) {
    throw new CapabilityInstallError('invalid-plugin', 'plugin bundle is not built (lib/index.js missing)')
  }
  const shortName = packageName.startsWith('@') && packageName.includes('/')
    ? packageName.slice(packageName.indexOf('/') + 1)
    : packageName
  const targetDir = assertName((requestedName ?? shortName).trim(), 'plugin directory')
  return {
    packageJson,
    packageName,
    version: typeof pkg.version === 'string' && pkg.version.trim() !== '' ? pkg.version.trim() : null,
    description: typeof pkg.description === 'string' && pkg.description.trim() !== '' ? pkg.description.trim() : null,
    targetDir,
    patchRef,
    bytes: statSync(packageJson).size,
  }
}

/** File a proposal for a built local dsh bundle directory. */
export function proposePluginInstall(
  store: MemoryStore,
  input: ProposePluginInstallInput,
): ProposeSkillInstallResult {
  const root = resolve(input.root ?? process.cwd())
  const sourceDir = resolve(isAbsolute(input.path) ? input.path : join(root, input.path))
  const source = assertBundleSource(sourceDir, input.name)
  scanTree(sourceDir)
  const checksum = sha256File(source.packageJson)
  if (input.expectedChecksum !== undefined
    && assertChecksum(input.expectedChecksum, 'expectedChecksum') !== checksum) {
    throw new CapabilityInstallError('checksum-mismatch', 'plugin package.json does not match expectedChecksum')
  }
  const sourceRef = relative(root, source.packageJson) || source.packageJson
  const actor = input.actor ?? 'model'
  const pending = findPendingProposal(store, 'plugin', source.packageName, sourceRef, checksum)
  if (pending !== undefined) {
    return {
      proposal: pending,
      alreadyPending: true,
      name: source.packageName,
      checksum,
      files: 1,
      bytes: source.bytes,
    }
  }
  const now = input.now ?? new Date()
  const proposal = store.insertCapabilityProposal({
    type: 'plugin',
    name: source.packageName,
    sourceKind: 'filesystem',
    sourceRef,
    checksum,
    reason: input.reason?.trim() || `install plugin ${source.packageName} from ${sourceRef}`,
    actor,
    detail: {
      packageName: source.packageName,
      version: source.version,
      targetDir: source.targetDir,
      patch: source.patchRef,
    },
    expiresAt: proposalExpiryAt(now),
    taskId: input.taskId ?? null,
  })
  auditProposal(store, proposal, actor)
  return {
    proposal,
    alreadyPending: false,
    name: source.packageName,
    checksum,
    files: 1,
    bytes: source.bytes,
  }
}

export interface InstallPluginResult {
  proposalId: string
  capabilityId: string
  name: string
  target: string
  checksum: string
  record: CapabilityRecord
}

/** Copy a built bundle into `plugins/<dir>`; activation is restart-required. */
export function installPluginProposal(
  store: MemoryStore,
  proposalId: string,
  options: InstallSkillOptions,
): InstallPluginResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const proposal = assertApproved(store, proposalId, 'plugin', options)
  const root = resolve(options.root)
  const sourcePackage = resolve(root, proposal.sourceRef)
  const sourceDir = dirname(sourcePackage)
  verifySource(store, proposal, sourcePackage, options)
  const source = assertBundleSource(sourceDir, typeof proposal.detail.targetDir === 'string'
    ? proposal.detail.targetDir
    : undefined)
  scanTree(sourceDir)

  const target = join(root, 'plugins', source.targetDir)
  const targetExists = existsSync(target)
  if (targetExists && options.replace !== true) {
    throw new CapabilityInstallError('target-exists', `plugin directory already exists: plugins/${source.targetDir}`)
  }
  const staging = stagingDir(root, proposal.id)
  rmSync(staging, { recursive: true, force: true })
  let backup: string | null = null
  try {
    copyTree(sourceDir, staging)
    if (sha256File(join(staging, 'package.json')) !== proposal.checksum) {
      throw new CapabilityInstallError('checksum-mismatch', 'staged package.json does not match the approved checksum')
    }
    if (targetExists) {
      backup = join(root, '.agents', '.capability-backup', proposal.id)
      rmSync(backup, { recursive: true, force: true })
      mkdirSync(dirname(backup), { recursive: true })
      renameSync(target, backup)
    }
    mkdirSync(dirname(target), { recursive: true })
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    if (backup !== null && existsSync(backup) && !existsSync(target)) renameSync(backup, target)
    const reason = error instanceof Error ? error.message : String(error)
    store.resolveCapabilityProposal(proposalId, 'failed', { result: { reason }, at: now.toISOString() })
    store.appendCapabilityAudit({ action: 'install', actor, detail: { phase: 'failed', proposalId, reason } })
    if (error instanceof CapabilityInstallError) throw error
    throw new CapabilityInstallError('install-failed', reason)
  }

  const record = recordInstalled(store, proposal, actor, now, {
    type: 'plugin',
    name: source.packageName,
    version: source.version,
    scope: 'project',
    source: { kind: 'workspace', ref: `plugins/${source.targetDir}`, checksum: proposal.checksum },
    status: 'pending',
    health: { ok: false, detail: 'restart required (bundle copied)' },
    detail: {
      description: source.description,
      restartRequired: true,
      proposalId: proposal.id,
      patch: source.patchRef,
    },
  }, `plugins/${source.targetDir}`, backup === null ? {} : { backup: relative(root, backup) })
  return {
    proposalId,
    capabilityId: record.id,
    name: source.packageName,
    target,
    checksum: proposal.checksum,
    record,
  }
}

export interface RollbackPluginResult {
  proposalId: string
  capabilityId: string
  target: string
}

/** Remove a bundle whose package.json has not changed since install. */
export function rollbackPluginInstall(
  store: MemoryStore,
  proposalId: string,
  options: RollbackSkillOptions,
): RollbackPluginResult {
  const now = options.now ?? new Date()
  const actor = options.actor ?? 'host'
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  if (proposal.type !== 'plugin') {
    throw new CapabilityInstallError('unsupported-type', `proposal is a ${proposal.type}, not plugin`)
  }
  if (proposal.status !== 'installed') {
    throw new CapabilityInstallError('not-installed', `proposal is ${proposal.status}, not installed`)
  }
  const root = resolve(options.root)
  const target = join(root, 'plugins', typeof proposal.detail.targetDir === 'string'
    ? proposal.detail.targetDir
    : proposal.name)
  if (!existsSync(target)) {
    throw new CapabilityInstallError('target-missing', `installed plugin is gone: ${relative(root, target)}`)
  }
  if (sha256File(join(target, 'package.json')) !== proposal.checksum) {
    throw new CapabilityInstallError('target-modified', 'package.json changed after install; refusing to remove it')
  }
  const backupRel = typeof proposal.result.backup === 'string' ? proposal.result.backup : null
  const backup = backupRel === null ? null : resolve(root, backupRel)
  if (backup !== null && !existsSync(backup)) {
    throw new CapabilityInstallError('backup-missing', `backup for ${proposal.name} is gone: ${backupRel}`)
  }
  rmSync(target, { recursive: true, force: true })
  const capabilityId = `plugin:${proposal.name}`
  if (backup !== null) {
    renameSync(backup, target)
    const pkg = plainObject(readJsonFile(join(target, 'package.json'), 'package.json'), 'package.json')
    store.upsertCapability({
      type: 'plugin',
      name: proposal.name,
      version: typeof pkg.version === 'string' ? pkg.version : null,
      scope: 'project',
      source: {
        kind: 'workspace',
        ref: `plugins/${typeof proposal.detail.targetDir === 'string' ? proposal.detail.targetDir : proposal.name}`,
        checksum: sha256File(join(target, 'package.json')),
      },
      status: 'pending',
      health: { ok: false, detail: 'restart required (restored bundle)' },
      detail: { description: typeof pkg.description === 'string' ? pkg.description : null, restartRequired: true, restoredFrom: proposalId },
    })
  } else {
    store.setCapabilityStatus(capabilityId, 'unavailable')
  }
  store.resolveCapabilityProposal(proposalId, 'rolled-back', {
    result: { ...proposal.result, rolledBackAt: now.toISOString() },
    at: now.toISOString(),
  })
  store.appendCapabilityAudit({
    capabilityId,
    action: 'remove',
    actor,
    detail: { phase: 'rolled-back', proposalId, target: relative(root, target), restored: backup !== null },
  })
  return { proposalId, capabilityId, target }
}

export interface ProposeCapabilityInstallInput {
  type: CapabilityType
  path: string
  name?: string
  reason?: string
  expectedChecksum?: string
  actor?: string
  root?: string
  now?: Date
  taskId?: string | null
}

/**
 * Dispatch by type. `tool` is rejected on purpose: a tool is not a standalone
 * artifact, it is registered by a plugin bundle (`type: 'plugin'`).
 */
export function proposeCapabilityInstall(
  store: MemoryStore,
  input: ProposeCapabilityInstallInput,
): ProposeSkillInstallResult {
  switch (input.type) {
    case 'skill':
      return proposeSkillInstall(store, input)
    case 'mcp':
      if (input.name === undefined || input.name.trim() === '') {
        throw new CapabilityInstallError('invalid-input', 'an MCP proposal requires a server name')
      }
      return proposeMcpInstall(store, { ...input, name: input.name })
    case 'plugin':
      return proposePluginInstall(store, input)
    default:
      throw new CapabilityInstallError(
        'unsupported-type',
        `I-5b installs skill / mcp / plugin; ${input.type} ships inside a plugin bundle`,
      )
  }
}

/** Dispatch a host install by the proposal's recorded type. */
export function installCapabilityProposal(
  store: MemoryStore,
  proposalId: string,
  options: InstallSkillOptions,
): InstallSkillResult | InstallMcpResult | InstallPluginResult {
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  switch (proposal.type) {
    case 'skill':
      return installSkillProposal(store, proposalId, options)
    case 'mcp':
      return installMcpProposal(store, proposalId, options)
    case 'plugin':
      return installPluginProposal(store, proposalId, options)
    default:
      throw new CapabilityInstallError('unsupported-type', `${proposal.type} has no installed adapter`)
  }
}

/** Dispatch a host rollback by the proposal's recorded type. */
export function rollbackCapabilityInstall(
  store: MemoryStore,
  proposalId: string,
  options: RollbackSkillOptions,
): RollbackSkillResult | RollbackMcpResult | RollbackPluginResult {
  const now = options.now ?? new Date()
  const proposal = store.getCapabilityProposal(proposalId)
  if (proposal === null) {
    throw new CapabilityInstallError('not-found', `proposal ${proposalId} does not exist`)
  }
  switch (proposal.type) {
    case 'skill':
      return rollbackSkillInstall(store, proposalId, { ...options, now })
    case 'mcp':
      return rollbackMcpInstall(store, proposalId, { ...options, now })
    case 'plugin':
      return rollbackPluginInstall(store, proposalId, { ...options, now })
    default:
      throw new CapabilityInstallError('unsupported-type', `${proposal.type} has no rollback adapter`)
  }
}
