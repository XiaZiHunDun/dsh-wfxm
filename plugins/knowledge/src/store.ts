/**
 * `projects` / `memory_facts` / `memory_edges` store.
 *
 * Single writer is module ⑥ (docs/15 §三), so the DDL lives here rather than in
 * governance. Facts are superseded, never deleted (AR23, 13 §2.3 rule 2).
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { runMigrations } from '@dsh-wfxm/sql-migrate'
import {
  MemoryError,
  type FactEvidence,
  type FactKind,
  type FactScope,
  type FactSource,
  type MemoryFact,
  type PreparedFact,
} from './facts.js'
import type {
  MemoryProposal,
  ProposalInput,
  ProposalListOptions,
  ProposalStatus,
} from './proposals.js'
import {
  CAPABILITY_AUDIT_ACTIONS,
  CAPABILITY_PROPOSAL_STATUSES,
  CAPABILITY_SOURCE_KINDS,
  CAPABILITY_STATUSES,
  CAPABILITY_TYPES,
  CapabilityError,
  normalizeCapability,
  type CapabilityAuditAction,
  type CapabilityAuditRecord,
  type CapabilityFilter,
  type CapabilityInput,
  type CapabilityProposal,
  type CapabilityProposalFilter,
  type CapabilityProposalInput,
  type CapabilityProposalStatus,
  type CapabilityRecord,
  type CapabilityStatus,
  type CapabilityType,
} from './capabilities.js'

const MIGRATION_MODULE = 'memory'
/** docs/15 §七: SQL files sit next to the package, outside the compiled `lib/`. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')

export interface Project {
  id: string
  name: string
  rootPath: string
  rulesDoc: string | null
  defaultExpert: string | null
  /** `git` projects are candidates for per-task worktrees; others stay serial. */
  vcs: 'git' | 'none'
  /** Runs once per worktree after checkout (install deps, write .env, …). */
  prepareCmd: string | null
  /** docs/25 B-1: explicit post-write check; null falls back to package scripts. */
  verifyCmd: string | null
  /** Empty = `<rootPath>/.agents/worktrees`. */
  worktreeRoot: string | null
  mergeMode: 'manual' | 'pr'
  createdAt: string
  archivedAt: string | null
}

export interface UpsertProjectInput {
  name: string
  rootPath: string
  rulesDoc?: string | null
  defaultExpert?: string | null
  vcs?: 'git' | 'none'
  prepareCmd?: string | null
  verifyCmd?: string | null
  worktreeRoot?: string | null
  mergeMode?: 'manual' | 'pr'
}

export interface ProjectAlias {
  alias: string
  projectId: string
  createdAt: string
}

/** docs/25 D-1: one indexed session turn. */
export type SessionTurnRole = 'user' | 'assistant' | 'system'

export interface SessionTurnInput {
  sessionId: string
  turnId: string
  role: SessionTurnRole
  text: string
  projectId?: string | null
  createdAt?: string
}

export interface SessionTurnHit {
  sessionId: string
  turnId: string
  role: SessionTurnRole
  projectId: string | null
  createdAt: string
  snippet: string
}

export interface SessionSearchInput {
  query: string
  projectId?: string | null
  limit?: number
}

export interface MemoryEdge {
  id: string
  fromFactId: string
  relation: string
  toFactId: string
}

export interface FactFilter {
  scope?: FactScope
  /** Exact match on one project's facts (project facts only). */
  projectId?: string
  /**
   * Project-context read (08 §七 #3): this project's facts **plus** global
   * preferences. Never another project's facts.
   */
  forProject?: string
  subject?: string
  predicate?: string
  limit?: number
}

export interface MemoryStore {
  upsertProject(input: UpsertProjectInput): Project
  getProject(id: string): Project | null
  getProjectByName(name: string): Project | null
  listProjects(options?: { includeArchived?: boolean }): Project[]
  archiveProject(id: string, at?: string): boolean
  /** Alias lookup key is case-insensitive; the stored value is lowercased. */
  addProjectAlias(input: { projectId: string; alias: string }): ProjectAlias
  removeProjectAlias(input: { projectId: string; alias: string }): boolean
  listProjectAliases(projectId: string): ProjectAlias[]
  /** Resolve by alias first, then by project name; archived projects never match. */
  resolveProjectAlias(alias: string): Project | null
  /** Unarchived projects for the "which project?" prompt (11 §5.3.1). */
  listProjectChoices(limit?: number): Project[]
  insertFact(fact: PreparedFact): MemoryFact
  /** Mark the old row as replaced; the row itself stays queryable. */
  supersedeFact(oldId: string, newId: string): boolean
  getFact(id: string): MemoryFact | null
  liveFacts(filter?: FactFilter): MemoryFact[]
  /** Record this round's injection; drives the 30-day review candidates (19 D19-4). */
  touchInjected(ids: string[], at?: string): number
  /** G5: file a proposal; the fact is written only after the owner confirms. */
  insertProposal(input: ProposalInput): MemoryProposal
  getProposal(id: string): MemoryProposal | null
  listProposals(options?: ProposalListOptions): MemoryProposal[]
  /** Lazily expire pending proposals; returns the number transitioned. */
  expireProposals(now?: string): number
  /** Confirm/reject one pending proposal; false when it is no longer pending. */
  resolveProposal(
    id: string,
    status: 'confirmed' | 'rejected' | 'expired',
    options?: { factId?: string | null; at?: string },
  ): boolean
  /** G5 reconcile (docs/36 A.6): backfill agent-rag `recordId` on confirmed orphans. */
  attachConfirmedProposalFactId(id: string, factId: string): boolean
  /**
   * G5 drift repair (docs/36 A.6): retire a confirmed proposal whose corpus
   * record is gone (forgotten / corpus reset) so the ledger stops pointing at
   * a missing record. Only confirmed rows transition; false when state changed.
   */
  expireConfirmedProposal(id: string, at?: string): boolean
  /**
   * docs/36 A.6: a newly confirmed proposal retires older confirmed proposals
   * in the same slot (scope+project+kind+subject+predicate) so the ledger
   * keeps one confirmed row per slot instead of accumulating duplicates.
   */
  expireConfirmedProposalsInSlot(
    slot: {
      scope: 'project' | 'global'
      projectId: string | null
      kind: string
      subject: string
      predicate: string
    },
    keepId: string,
    at?: string,
  ): number
  /** docs/36 §4.3: butler recall ids for one inbound turn (`turn_key` e.g. `msg:<id>`). */
  upsertTurnLedger(turnKey: string, recordIds: readonly string[], at: string): void
  getTurnLedger(turnKey: string): string[] | null
  /** Drop ledger rows older than `before` (ISO). */
  pruneTurnLedgers(before: string): number
  addEdge(input: { fromFactId: string; relation: string; toFactId: string }): MemoryEdge
  edgesOf(factId: string): MemoryEdge[]
  /** docs/25 D-1: idempotent transcript indexing. */
  indexSessionTurn(turn: SessionTurnInput): boolean
  /** FTS5 search (LIKE fallback for queries shorter than three characters). */
  searchSessionTurns(input: SessionSearchInput): SessionTurnHit[]
  /** Delete turns created before `before` (ISO timestamp). */
  pruneSessionTurns(before: string): number
  /** docs/25 I-1: upsert one capability; `changed` is false when nothing moved. */
  upsertCapability(input: CapabilityInput): { record: CapabilityRecord; created: boolean; changed: boolean }
  getCapability(id: string): CapabilityRecord | null
  listCapabilities(filter?: CapabilityFilter): CapabilityRecord[]
  capabilityCounts(): Record<CapabilityType, number>
  setCapabilityStatus(id: string, status: CapabilityStatus): CapabilityRecord | null
  appendCapabilityAudit(input: {
    capabilityId?: string | null
    action: CapabilityAuditAction
    actor: string
    detail?: Record<string, unknown>
  }): CapabilityAuditRecord
  listCapabilityAudit(capabilityId: string | null, limit?: number): CapabilityAuditRecord[]
  /** docs/25 I-5a: model-filed install proposals; only the host resolves them. */
  insertCapabilityProposal(input: CapabilityProposalInput): CapabilityProposal
  getCapabilityProposal(id: string): CapabilityProposal | null
  listCapabilityProposals(filter?: CapabilityProposalFilter): CapabilityProposal[]
  resolveCapabilityProposal(
    id: string,
    status: CapabilityProposalStatus,
    options?: { result?: Record<string, unknown>; at?: string; installedAt?: string },
  ): boolean
  /** Lazily expire pending proposals; returns the number transitioned. */
  expireCapabilityProposals(now?: string): number
  /** docs/25 I-5c: attach the approval card that decides this proposal. */
  setCapabilityProposalApproval(id: string, approvalId: string | null): CapabilityProposal | null
  close(): void
}

interface ProjectRow {
  id: string
  name: string
  root_path: string
  rules_doc: string | null
  default_expert: string | null
  vcs: 'git' | 'none'
  prepare_cmd: string | null
  verify_cmd: string | null
  worktree_root: string | null
  merge_mode: 'manual' | 'pr'
  created_at: string
  archived_at: string | null
}

interface AliasRow {
  alias: string
  project_id: string
  created_at: string
}

interface FactRow {
  id: string
  scope: FactScope
  project_id: string | null
  subject: string
  predicate: string
  value_json: string
  source: FactSource
  kind: FactKind
  tags_json: string | null
  evidence_json: string | null
  last_injected_at: string | null
  confidence: number | null
  valid_from: string
  superseded_by: string | null
  created_at: string
}

interface EdgeRow {
  id: string
  from_fact_id: string
  relation: string
  to_fact_id: string
}

interface SessionTurnRow {
  session_id: string
  turn_id: string
  role: SessionTurnRole
  project_id: string | null
  created_at: string
  snippet: string
}

interface ProposalRow {
  id: string
  scope: FactScope
  project_id: string | null
  subject: string
  predicate: string
  value_json: string
  source: FactSource
  kind: FactKind
  tags_json: string | null
  evidence_json: string | null
  confidence: number | null
  valid_from: string
  reason: string
  status: ProposalStatus
  fact_id: string | null
  supersedes: string | null
  created_at: string
  expires_at: string
  resolved_at: string | null
}

interface CapabilityRow {
  id: string
  type: CapabilityType
  name: string
  version: string | null
  scope: CapabilityRecord['scope']
  source_kind: CapabilityRecord['source']['kind']
  source_ref: string
  checksum: string | null
  status: CapabilityStatus
  permissions_json: string
  health_json: string
  detail_json: string
  installed_at: string
  updated_at: string
}

interface CapabilityAuditRow {
  id: string
  capability_id: string | null
  action: CapabilityAuditAction
  actor: string
  detail_json: string
  created_at: string
}

interface CapabilityProposalRow {
  id: string
  type: CapabilityType
  name: string
  source_kind: CapabilityProposal['sourceKind']
  source_ref: string
  checksum: string
  reason: string
  status: CapabilityProposalStatus
  actor: string
  detail_json: string
  result_json: string
  created_at: string
  expires_at: string
  resolved_at: string | null
  installed_at: string | null
  task_id: string | null
  approval_id: string | null
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    rulesDoc: row.rules_doc,
    defaultExpert: row.default_expert,
    vcs: row.vcs,
    prepareCmd: row.prepare_cmd,
    verifyCmd: row.verify_cmd,
    worktreeRoot: row.worktree_root,
    mergeMode: row.merge_mode,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
  }
}

function parseTags(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function toFact(row: FactRow): MemoryFact {
  const parsed: unknown = JSON.parse(row.value_json)
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.project_id,
    subject: row.subject,
    predicate: row.predicate,
    value: typeof parsed === 'string' ? parsed : String(parsed),
    source: row.source,
    kind: row.kind,
    tags: parseTags(row.tags_json),
    evidence: row.evidence_json === null ? null : JSON.parse(row.evidence_json) as FactEvidence,
    confidence: row.confidence,
    lastInjectedAt: row.last_injected_at,
    validFrom: row.valid_from,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
  }
}

function toEdge(row: EdgeRow): MemoryEdge {
  return {
    id: row.id,
    fromFactId: row.from_fact_id,
    relation: row.relation,
    toFactId: row.to_fact_id,
  }
}

function toProposal(row: ProposalRow): MemoryProposal {
  const parsed: unknown = JSON.parse(row.value_json)
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.project_id,
    subject: row.subject,
    predicate: row.predicate,
    value: typeof parsed === 'string' ? parsed : String(parsed),
    source: row.source,
    kind: row.kind,
    tags: parseTags(row.tags_json),
    evidence: row.evidence_json === null ? null : JSON.parse(row.evidence_json) as FactEvidence,
    confidence: row.confidence,
    validFrom: row.valid_from,
    reason: row.reason,
    status: row.status,
    factId: row.fact_id,
    supersedes: row.supersedes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  }
}

function toSessionHit(row: SessionTurnRow): SessionTurnHit {
  return {
    sessionId: row.session_id,
    turnId: row.turn_id,
    role: row.role,
    projectId: row.project_id,
    createdAt: row.created_at,
    snippet: row.snippet,
  }
}

function toCapability(row: CapabilityRow): CapabilityRecord {
  const permissions = parseJsonObject(row.permissions_json)
  const health = parseJsonObject(row.health_json)
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    version: row.version,
    scope: row.scope,
    source: { kind: row.source_kind, ref: row.source_ref, checksum: row.checksum },
    status: row.status,
    permissions: {
      runsCode: permissions.runsCode === true,
      network: permissions.network === true,
      fs: permissions.fs === 'write' ? 'write' : permissions.fs === 'read' ? 'read' : 'none',
    },
    health: {
      ok: health.ok !== false,
      detail: typeof health.detail === 'string' ? health.detail : null,
    },
    detail: parseJsonObject(row.detail_json),
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  }
}

function toCapabilityAudit(row: CapabilityAuditRow): CapabilityAuditRecord {
  return {
    id: row.id,
    capabilityId: row.capability_id,
    action: row.action,
    actor: row.actor,
    detail: parseJsonObject(row.detail_json),
    createdAt: row.created_at,
  }
}

function toCapabilityProposal(row: CapabilityProposalRow): CapabilityProposal {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    checksum: row.checksum,
    reason: row.reason,
    status: row.status,
    actor: row.actor,
    detail: parseJsonObject(row.detail_json),
    result: parseJsonObject(row.result_json),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    installedAt: row.installed_at,
    taskId: row.task_id,
    approvalId: row.approval_id,
  }
}

function parseJsonObject(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function migrate(db: Database): void {
  const { applied } = runMigrations(db, { module: MIGRATION_MODULE, dir: MIGRATIONS_DIR })
  if (!applied.includes(3)) return
  // v3 defaults `vcs` to `none`; existing git projects should not need a manual
  // re-upsert just to become worktree candidates. The check needs the
  // filesystem, so it cannot live in the SQL file.
  const update = db.prepare('UPDATE projects SET vcs = ? WHERE id = ?')
  const rows = db.prepare('SELECT id, root_path FROM projects').all() as Array<{ id: string; root_path: string }>
  for (const project of rows) {
    if (existsSync(join(project.root_path, '.git'))) update.run('git', project.id)
  }
}

export function createMemoryStore(dbPath: string): MemoryStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseConstructor(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  migrate(db)

  const insertProject = db.prepare(`
    INSERT INTO projects(
      id, name, root_path, rules_doc, default_expert, vcs, prepare_cmd, verify_cmd,
      worktree_root, merge_mode, created_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `)
  const updateProject = db.prepare(`
    UPDATE projects
       SET root_path = ?, rules_doc = ?, default_expert = ?, vcs = ?, prepare_cmd = ?,
           verify_cmd = ?, worktree_root = ?, merge_mode = ?, archived_at = NULL
     WHERE id = ?
  `)
  const selectProject = db.prepare('SELECT * FROM projects WHERE id = ?')
  const selectProjectByName = db.prepare('SELECT * FROM projects WHERE name = ?')
  const listProjectsAll = db.prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC')
  const listProjectsLive = db.prepare(
    'SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at ASC, rowid ASC',
  )
  const archiveProjectStmt = db.prepare(
    'UPDATE projects SET archived_at = ? WHERE id = ? AND archived_at IS NULL',
  )
  const selectProjectByNameInsensitive = db.prepare(
    'SELECT * FROM projects WHERE name = ? COLLATE NOCASE AND archived_at IS NULL LIMIT 1',
  )
  const selectAlias = db.prepare('SELECT * FROM project_aliases WHERE alias = ?')
  const insertAlias = db.prepare(
    'INSERT INTO project_aliases(alias, project_id, created_at) VALUES (?, ?, ?)',
  )
  const deleteAlias = db.prepare('DELETE FROM project_aliases WHERE alias = ? AND project_id = ?')
  const listAliasesByProject = db.prepare(
    'SELECT * FROM project_aliases WHERE project_id = ? ORDER BY alias ASC',
  )
  const resolveAliasStmt = db.prepare(`
    SELECT p.* FROM project_aliases a
    JOIN projects p ON p.id = a.project_id
    WHERE a.alias = ? AND p.archived_at IS NULL
  `)
  const listChoicesStmt = db.prepare(
    'SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT ?',
  )

  const insertFactStmt = db.prepare(`
    INSERT INTO memory_facts(
      id, scope, project_id, subject, predicate, value_json, source, kind,
      tags_json, evidence_json, last_injected_at, confidence, valid_from, superseded_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
  `)
  const selectFact = db.prepare('SELECT * FROM memory_facts WHERE id = ?')
  const supersedeStmt = db.prepare(
    'UPDATE memory_facts SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL',
  )
  const touchStmt = db.prepare(
    'UPDATE memory_facts SET last_injected_at = ? WHERE id = ? AND superseded_by IS NULL',
  )

  const insertEdgeStmt = db.prepare(
    'INSERT INTO memory_edges(id, from_fact_id, relation, to_fact_id) VALUES (?, ?, ?, ?)',
  )
  const edgesOfStmt = db.prepare(
    'SELECT * FROM memory_edges WHERE from_fact_id = ? ORDER BY rowid ASC',
  )

  const insertProposalStmt = db.prepare(`
    INSERT INTO memory_proposals(
      id, scope, project_id, subject, predicate, value_json, source, kind,
      tags_json, evidence_json, confidence, valid_from, reason, status, fact_id, supersedes,
      created_at, expires_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, NULL)
  `)
  const selectProposal = db.prepare('SELECT * FROM memory_proposals WHERE id = ?')
  const expireProposalsStmt = db.prepare(
    `UPDATE memory_proposals SET status = 'expired', resolved_at = ?
      WHERE status = 'pending' AND expires_at <= ?`,
  )
  const resolveProposalStmt = db.prepare(
    `UPDATE memory_proposals SET status = ?, fact_id = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'`,
  )
  const attachConfirmedProposalFactIdStmt = db.prepare(
    `UPDATE memory_proposals SET fact_id = ?
      WHERE id = ? AND status = 'confirmed' AND fact_id IS NULL`,
  )
  const expireConfirmedProposalStmt = db.prepare(
    `UPDATE memory_proposals SET status = 'expired', resolved_at = ?
      WHERE id = ? AND status = 'confirmed'`,
  )
  const expireSlotConfirmedProposalsStmt = db.prepare(
    `UPDATE memory_proposals SET status = 'expired', resolved_at = ?
      WHERE status = 'confirmed' AND id <> ?
        AND scope = ? AND kind = ? AND subject = ? AND predicate = ?
        AND project_id IS ?`,
  )
  const upsertTurnLedgerStmt = db.prepare(`
    INSERT INTO memory_turn_ledger(turn_key, record_ids_json, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT(turn_key) DO UPDATE SET
      record_ids_json = excluded.record_ids_json,
      created_at = excluded.created_at
  `)
  const selectTurnLedgerStmt = db.prepare(
    'SELECT record_ids_json FROM memory_turn_ledger WHERE turn_key = ?',
  )
  const pruneTurnLedgersStmt = db.prepare(
    'DELETE FROM memory_turn_ledger WHERE created_at < ?',
  )

  // docs/25 D-1: transcript index. The FTS table is kept in sync by triggers.
  const upsertSessionTurnStmt = db.prepare(`
    INSERT INTO session_turns(session_id, turn_id, role, text, project_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, turn_id, role) DO UPDATE SET
      text = excluded.text,
      project_id = excluded.project_id,
      created_at = excluded.created_at
  `)
  const sessionSelect = `
    SELECT t.session_id, t.turn_id, t.role, t.project_id, t.created_at,
           substr(t.text, 1, 400) AS snippet
      FROM session_turns_fts
      JOIN session_turns t ON t.rowid = session_turns_fts.rowid
     WHERE session_turns_fts MATCH ?
  `
  const sessionSelectProject = `${sessionSelect} AND t.project_id = ?`
  const sessionSelectLike = `
    SELECT session_id, turn_id, role, project_id, created_at, substr(text, 1, 400) AS snippet
      FROM session_turns
     WHERE text LIKE ?
  `
  const sessionSelectLikeProject = `${sessionSelectLike} AND project_id = ?`
  const searchSessionFts = db.prepare(`${sessionSelect} ORDER BY bm25(session_turns_fts) LIMIT ?`)
  const searchSessionFtsProject = db.prepare(`${sessionSelectProject} ORDER BY bm25(session_turns_fts) LIMIT ?`)
  const searchSessionLike = db.prepare(`${sessionSelectLike} ORDER BY created_at DESC LIMIT ?`)
  const searchSessionLikeProject = db.prepare(`${sessionSelectLikeProject} ORDER BY created_at DESC LIMIT ?`)
  const pruneSessionsStmt = db.prepare('DELETE FROM session_turns WHERE created_at < ?')

  // docs/25 I-1: unified capability inventory (module ⑥).
  const insertCapabilityStmt = db.prepare(`
    INSERT INTO capabilities(
      id, type, name, version, scope, source_kind, source_ref, checksum, status,
      permissions_json, health_json, detail_json, installed_at, updated_at
    ) VALUES (
      @id, @type, @name, @version, @scope, @sourceKind, @sourceRef, @checksum, @status,
      @permissionsJson, @healthJson, @detailJson, @installedAt, @updatedAt
    )
  `)
  const updateCapabilityStmt = db.prepare(`
    UPDATE capabilities SET
      type = @type, name = @name, version = @version, scope = @scope,
      source_kind = @sourceKind, source_ref = @sourceRef, checksum = @checksum,
      status = @status, permissions_json = @permissionsJson, health_json = @healthJson,
      detail_json = @detailJson, updated_at = @updatedAt
    WHERE id = @id
  `)
  const selectCapabilityStmt = db.prepare('SELECT * FROM capabilities WHERE id = ?')
  const listCapabilitiesStmt = db.prepare(`
    SELECT * FROM capabilities
     WHERE (@type IS NULL OR type = @type)
       AND (@status IS NULL OR status = @status)
       AND (@query IS NULL OR name LIKE @query ESCAPE '\\')
     ORDER BY type ASC, name ASC
     LIMIT @limit
  `)
  const countCapabilitiesStmt = db.prepare(
    'SELECT type, COUNT(*) AS total FROM capabilities GROUP BY type',
  )
  const setCapabilityStatusStmt = db.prepare(
    'UPDATE capabilities SET status = ?, updated_at = ? WHERE id = ?',
  )
  const insertCapabilityAuditStmt = db.prepare(`
    INSERT INTO capability_audit(id, capability_id, action, actor, detail_json, created_at)
    VALUES (@id, @capabilityId, @action, @actor, @detailJson, @createdAt)
  `)
  const selectCapabilityAuditStmt = db.prepare(`
    SELECT * FROM capability_audit
     WHERE (@capabilityId IS NULL OR capability_id = @capabilityId)
     ORDER BY created_at DESC, rowid DESC
     LIMIT @limit
  `)

  // docs/25 I-5a: install proposals (model files, host resolves).
  const insertCapabilityProposalStmt = db.prepare(`
    INSERT INTO capability_proposals(
      id, type, name, source_kind, source_ref, checksum, reason, status, actor,
      detail_json, result_json, created_at, expires_at, resolved_at, installed_at,
      task_id, approval_id
    ) VALUES (
      @id, @type, @name, @sourceKind, @sourceRef, @checksum, @reason, 'pending', @actor,
      @detailJson, '{}', @createdAt, @expiresAt, NULL, NULL, @taskId, @approvalId
    )
  `)
  const selectCapabilityProposalStmt = db.prepare(
    'SELECT * FROM capability_proposals WHERE id = ?',
  )
  const listCapabilityProposalsStmt = db.prepare(`
    SELECT * FROM capability_proposals
     WHERE (@status IS NULL OR status = @status)
     ORDER BY created_at DESC, rowid DESC
     LIMIT @limit
  `)
  const updateCapabilityProposalStmt = db.prepare(`
    UPDATE capability_proposals SET
      status = @status,
      result_json = @resultJson,
      resolved_at = COALESCE(@resolvedAt, resolved_at),
      installed_at = COALESCE(@installedAt, installed_at)
    WHERE id = @id
  `)
  const expireCapabilityProposalsStmt = db.prepare(`
    UPDATE capability_proposals SET status = 'expired', resolved_at = ?
     WHERE status = 'pending' AND expires_at <= ?
  `)
  const setCapabilityProposalApprovalStmt = db.prepare(
    'UPDATE capability_proposals SET approval_id = ? WHERE id = ?',
  )

  return {
    upsertProject(input) {
      const existing = selectProjectByName.get(input.name) as ProjectRow | undefined
      // Detect a git checkout once, so callers do not have to repeat it. An
      // explicit `vcs` still wins; existing rows keep their stored value unless
      // the caller overrides it.
      const detectedVcs: 'git' | 'none' =
        input.vcs ?? (existsSync(join(input.rootPath, '.git')) ? 'git' : 'none')
      if (existing === undefined) {
        const row: ProjectRow = {
          id: randomUUID(),
          name: input.name,
          root_path: input.rootPath,
          rules_doc: input.rulesDoc ?? null,
          default_expert: input.defaultExpert ?? null,
          vcs: detectedVcs,
          prepare_cmd: input.prepareCmd ?? null,
          verify_cmd: input.verifyCmd ?? null,
          worktree_root: input.worktreeRoot ?? null,
          merge_mode: input.mergeMode ?? 'manual',
          created_at: new Date().toISOString(),
          archived_at: null,
        }
        insertProject.run(
          row.id,
          row.name,
          row.root_path,
          row.rules_doc,
          row.default_expert,
          row.vcs,
          row.prepare_cmd,
          row.verify_cmd,
          row.worktree_root,
          row.merge_mode,
          row.created_at,
        )
        return toProject(row)
      }
      updateProject.run(
        input.rootPath,
        input.rulesDoc === undefined ? existing.rules_doc : input.rulesDoc,
        input.defaultExpert === undefined ? existing.default_expert : input.defaultExpert,
        input.vcs ?? existing.vcs,
        input.prepareCmd === undefined ? existing.prepare_cmd : input.prepareCmd,
        input.verifyCmd === undefined ? existing.verify_cmd : input.verifyCmd,
        input.worktreeRoot === undefined ? existing.worktree_root : input.worktreeRoot,
        input.mergeMode ?? existing.merge_mode,
        existing.id,
      )
      return toProject(selectProject.get(existing.id) as ProjectRow)
    },
    getProject(id) {
      const row = selectProject.get(id) as ProjectRow | undefined
      return row === undefined ? null : toProject(row)
    },
    getProjectByName(name) {
      const row = selectProjectByName.get(name) as ProjectRow | undefined
      return row === undefined ? null : toProject(row)
    },
    listProjects(options) {
      const rows = (options?.includeArchived === true ? listProjectsAll : listProjectsLive)
        .all() as ProjectRow[]
      return rows.map(toProject)
    },
    archiveProject(id, at) {
      return archiveProjectStmt.run(at ?? new Date().toISOString(), id).changes > 0
    },
    addProjectAlias(input) {
      const alias = input.alias.trim().toLowerCase()
      if (alias === '') throw new MemoryError('invalid-fact', 'alias must not be empty')
      const project = selectProject.get(input.projectId) as ProjectRow | undefined
      if (project === undefined) throw new MemoryError('not-found', `project ${input.projectId} not found`)

      const existing = selectAlias.get(alias) as AliasRow | undefined
      if (existing !== undefined) {
        if (existing.project_id === input.projectId) {
          return { alias: existing.alias, projectId: existing.project_id, createdAt: existing.created_at }
        }
        throw new MemoryError('conflict', `alias ${alias} already belongs to another project`)
      }
      // 别名不得遮蔽另一个项目的真名，否则解析会出现两个都说得通的答案。
      const shadowed = selectProjectByNameInsensitive.get(alias) as ProjectRow | undefined
      if (shadowed !== undefined && shadowed.id !== input.projectId) {
        throw new MemoryError('conflict', `alias ${alias} shadows project ${shadowed.name}`)
      }

      const createdAt = new Date().toISOString()
      insertAlias.run(alias, input.projectId, createdAt)
      return { alias, projectId: input.projectId, createdAt }
    },
    removeProjectAlias(input) {
      return deleteAlias.run(input.alias.trim().toLowerCase(), input.projectId).changes > 0
    },
    listProjectAliases(projectId) {
      return (listAliasesByProject.all(projectId) as AliasRow[]).map((row) => ({
        alias: row.alias,
        projectId: row.project_id,
        createdAt: row.created_at,
      }))
    },
    resolveProjectAlias(alias) {
      const key = alias.trim().toLowerCase()
      if (key === '') return null
      const byAlias = resolveAliasStmt.get(key) as ProjectRow | undefined
      if (byAlias !== undefined) return toProject(byAlias)
      const byName = selectProjectByNameInsensitive.get(key) as ProjectRow | undefined
      return byName === undefined ? null : toProject(byName)
    },
    listProjectChoices(limit) {
      const rows = listChoicesStmt.all(limit ?? 5) as ProjectRow[]
      return rows.map(toProject)
    },
    insertFact(fact) {
      const record: MemoryFact = {
        id: randomUUID(),
        scope: fact.scope,
        projectId: fact.projectId,
        subject: fact.subject,
        predicate: fact.predicate,
        value: fact.value,
        source: fact.source,
        kind: fact.kind,
        tags: fact.tags ?? [],
        evidence: fact.evidence,
        confidence: fact.confidence,
        lastInjectedAt: null,
        validFrom: fact.validFrom,
        supersededBy: null,
        createdAt: new Date().toISOString(),
      }
      insertFactStmt.run(
        record.id,
        record.scope,
        record.projectId,
        record.subject,
        record.predicate,
        JSON.stringify(record.value),
        record.source,
        record.kind,
        JSON.stringify(record.tags),
        record.evidence === null ? null : JSON.stringify(record.evidence),
        record.confidence,
        record.validFrom,
        record.createdAt,
      )
      return record
    },
    supersedeFact(oldId, newId) {
      if (oldId === newId) return false
      return supersedeStmt.run(newId, oldId).changes > 0
    },
    getFact(id) {
      const row = selectFact.get(id) as FactRow | undefined
      return row === undefined ? null : toFact(row)
    },
    liveFacts(filter) {
      const clauses = ['superseded_by IS NULL']
      const params: unknown[] = []
      if (filter?.scope !== undefined) {
        clauses.push('scope = ?')
        params.push(filter.scope)
      }
      if (filter?.projectId !== undefined) {
        clauses.push('project_id = ?')
        params.push(filter.projectId)
      }
      if (filter?.forProject !== undefined) {
        // 项目上下文 = 全局偏好 ∪ 本项目事实；其他项目的行不出现。
        clauses.push("(scope = 'global' OR (scope = 'project' AND project_id = ?))")
        params.push(filter.forProject)
      }
      if (filter?.subject !== undefined) {
        clauses.push('subject = ?')
        params.push(filter.subject)
      }
      if (filter?.predicate !== undefined) {
        clauses.push('predicate = ?')
        params.push(filter.predicate)
      }
      const rawLimit = filter?.limit
      if (rawLimit !== undefined) params.push(Math.max(1, Math.floor(rawLimit)))
      const limitClause = rawLimit === undefined ? '' : ' LIMIT ?'
      const rows = db
        .prepare(`SELECT * FROM memory_facts WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC${limitClause}`)
        .all(...params) as FactRow[]
      return rows.map(toFact)
    },
    touchInjected(ids, at) {
      if (ids.length === 0) return 0
      const stamp = at ?? new Date().toISOString()
      return db.transaction(() => {
        let touched = 0
        for (const id of ids) touched += touchStmt.run(stamp, id).changes
        return touched
      })()
    },
    insertProposal(input) {
      const record: MemoryProposal = {
        id: randomUUID(),
        ...input.fact,
        reason: input.reason,
        status: 'pending',
        factId: null,
        supersedes: input.supersedes,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
        resolvedAt: null,
      }
      insertProposalStmt.run(
        record.id,
        record.scope,
        record.projectId,
        record.subject,
        record.predicate,
        JSON.stringify(record.value),
        record.source,
        record.kind,
        JSON.stringify(record.tags),
        record.evidence === null ? null : JSON.stringify(record.evidence),
        record.confidence,
        record.validFrom,
        record.reason,
        record.supersedes,
        record.createdAt,
        record.expiresAt,
      )
      return record
    },
    getProposal(id) {
      const row = selectProposal.get(id) as ProposalRow | undefined
      return row === undefined ? null : toProposal(row)
    },
    listProposals(options) {
      const clauses: string[] = []
      const params: unknown[] = []
      if (options?.status !== undefined) {
        clauses.push('status = ?')
        params.push(options.status)
      }
      const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
      const limit = options?.limit === undefined ? '' : ' LIMIT ?'
      if (options?.limit !== undefined) params.push(Math.max(1, Math.floor(options.limit)))
      const rows = db
        .prepare(`SELECT * FROM memory_proposals${where} ORDER BY created_at ASC, rowid ASC${limit}`)
        .all(...params) as ProposalRow[]
      return rows.map(toProposal)
    },
    expireProposals(now) {
      const stamp = now ?? new Date().toISOString()
      return expireProposalsStmt.run(stamp, stamp).changes
    },
    resolveProposal(id, status, options) {
      return resolveProposalStmt.run(
        status,
        options?.factId ?? null,
        options?.at ?? new Date().toISOString(),
        id,
      ).changes > 0
    },
    attachConfirmedProposalFactId(id, factId) {
      return attachConfirmedProposalFactIdStmt.run(factId, id).changes > 0
    },
    expireConfirmedProposal(id, at) {
      return expireConfirmedProposalStmt
        .run(at ?? new Date().toISOString(), id).changes > 0
    },
    expireConfirmedProposalsInSlot(slot, keepId, at) {
      return expireSlotConfirmedProposalsStmt.run(
        at ?? new Date().toISOString(),
        keepId,
        slot.scope,
        slot.kind,
        slot.subject,
        slot.predicate,
        slot.projectId,
      ).changes
    },
    upsertTurnLedger(turnKey, recordIds, at) {
      const key = turnKey.trim()
      if (key === '') return
      upsertTurnLedgerStmt.run(key, JSON.stringify([...recordIds]), at)
    },
    getTurnLedger(turnKey) {
      const key = turnKey.trim()
      if (key === '') return null
      const row = selectTurnLedgerStmt.get(key) as { record_ids_json: string } | undefined
      if (row === undefined) return null
      try {
        const parsed = JSON.parse(row.record_ids_json) as unknown
        if (!Array.isArray(parsed)) return null
        return parsed.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      } catch {
        return null
      }
    },
    pruneTurnLedgers(before) {
      return pruneTurnLedgersStmt.run(before).changes
    },
    addEdge(input) {
      const edge: MemoryEdge = { id: randomUUID(), ...input }
      insertEdgeStmt.run(edge.id, edge.fromFactId, edge.relation, edge.toFactId)
      return edge
    },
    edgesOf(factId) {
      return (edgesOfStmt.all(factId) as EdgeRow[]).map(toEdge)
    },
    indexSessionTurn(turn) {
      const text = turn.text.trim()
      if (text === '') return false
      const createdAt = turn.createdAt ?? new Date().toISOString()
      const result = upsertSessionTurnStmt.run(
        turn.sessionId,
        turn.turnId,
        turn.role,
        text,
        turn.projectId ?? null,
        createdAt,
      )
      return result.changes > 0
    },
    searchSessionTurns(input) {
      const query = input.query.trim()
      if (query === '') return []
      const limit = Math.min(50, Math.max(1, input.limit ?? 10))
      const projectId = input.projectId ?? null
      // trigram needs at least three characters; short queries use LIKE.
      if ([...query].length < 3) {
        const pattern = `%${query}%`
        const rows = projectId === null
          ? searchSessionLike.all(pattern, limit)
          : searchSessionLikeProject.all(pattern, projectId, limit)
        return (rows as SessionTurnRow[]).map(toSessionHit)
      }
      const match = query
        .split(/\s+/)
        .filter((token) => token !== '')
        .map((token) => `"${token.replace(/"/g, '""')}"`)
        .join(' AND ')
      const rows = projectId === null
        ? searchSessionFts.all(match, limit)
        : searchSessionFtsProject.all(match, projectId, limit)
      return (rows as SessionTurnRow[]).map(toSessionHit)
    },
    pruneSessionTurns(before) {
      return pruneSessionsStmt.run(before).changes
    },
    upsertCapability(input) {
      const normalized = normalizeCapability(input)
      const existing = selectCapabilityStmt.get(normalized.id) as CapabilityRow | undefined
      const nowIso = new Date().toISOString()
      const values = {
        id: normalized.id,
        type: normalized.type,
        name: normalized.name,
        version: normalized.version,
        scope: normalized.scope,
        sourceKind: normalized.source.kind,
        sourceRef: normalized.source.ref,
        checksum: normalized.source.checksum,
        status: normalized.status,
        permissionsJson: JSON.stringify(normalized.permissions),
        healthJson: JSON.stringify(normalized.health),
        detailJson: JSON.stringify(normalized.detail),
        installedAt: existing?.installed_at ?? nowIso,
        updatedAt: nowIso,
      }
      if (existing !== undefined) {
        const unchanged = existing.type === values.type
          && existing.name === values.name
          && existing.version === values.version
          && existing.scope === values.scope
          && existing.source_kind === values.sourceKind
          && existing.source_ref === values.sourceRef
          && existing.checksum === values.checksum
          && existing.status === values.status
          && existing.permissions_json === values.permissionsJson
          && existing.health_json === values.healthJson
          && existing.detail_json === values.detailJson
        if (unchanged) return { record: toCapability(existing), created: false, changed: false }
        updateCapabilityStmt.run(values)
        return {
          record: toCapability(selectCapabilityStmt.get(normalized.id) as CapabilityRow),
          created: false,
          changed: true,
        }
      }
      insertCapabilityStmt.run(values)
      return {
        record: toCapability(selectCapabilityStmt.get(normalized.id) as CapabilityRow),
        created: true,
        changed: true,
      }
    },
    getCapability(id) {
      const row = selectCapabilityStmt.get(id) as CapabilityRow | undefined
      return row === undefined ? null : toCapability(row)
    },
    listCapabilities(filter = {}) {
      if (filter.type !== undefined && !(CAPABILITY_TYPES as readonly string[]).includes(filter.type)) {
        throw new CapabilityError(`unknown capability type: ${filter.type}`)
      }
      if (filter.status !== undefined
        && !(CAPABILITY_STATUSES as readonly string[]).includes(filter.status)) {
        throw new CapabilityError(`unknown capability status: ${filter.status}`)
      }
      const limit = filter.limit ?? 50
      if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
        throw new CapabilityError('capability limit must be an integer in 1..100000')
      }
      const query = filter.query === undefined || filter.query.trim() === ''
        ? null
        : `%${filter.query.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`
      const rows = listCapabilitiesStmt.all({
        type: filter.type ?? null,
        status: filter.status ?? null,
        query,
        limit,
      }) as CapabilityRow[]
      return rows.map(toCapability)
    },
    capabilityCounts() {
      const counts: Record<CapabilityType, number> = { tool: 0, skill: 0, mcp: 0, plugin: 0 }
      for (const row of countCapabilitiesStmt.all() as Array<{ type: CapabilityType; total: number }>) {
        counts[row.type] = row.total
      }
      return counts
    },
    setCapabilityStatus(id, status) {
      if (!(CAPABILITY_STATUSES as readonly string[]).includes(status)) {
        throw new CapabilityError(`unknown capability status: ${status}`)
      }
      const existing = selectCapabilityStmt.get(id) as CapabilityRow | undefined
      if (existing === undefined) return null
      setCapabilityStatusStmt.run(status, new Date().toISOString(), id)
      return toCapability(selectCapabilityStmt.get(id) as CapabilityRow)
    },
    appendCapabilityAudit(input) {
      if (!(CAPABILITY_AUDIT_ACTIONS as readonly string[]).includes(input.action)) {
        throw new CapabilityError(`unknown capability audit action: ${input.action}`)
      }
      const id = `cap_${randomUUID()}`
      const actor = typeof input.actor === 'string' && input.actor.trim() !== ''
        ? input.actor.trim()
        : 'host'
      const detail = typeof input.detail === 'object' && input.detail !== null && !Array.isArray(input.detail)
        ? input.detail
        : {}
      const createdAt = new Date().toISOString()
      const capabilityId = input.capabilityId ?? null
      insertCapabilityAuditStmt.run({
        id,
        capabilityId,
        action: input.action,
        actor,
        detailJson: JSON.stringify(detail),
        createdAt,
      })
      return { id, capabilityId, action: input.action, actor, detail, createdAt }
    },
    listCapabilityAudit(capabilityId, limit = 20) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new CapabilityError('capability audit limit must be an integer in 1..200')
      }
      const rows = selectCapabilityAuditStmt.all({
        capabilityId: capabilityId ?? null,
        limit,
      }) as CapabilityAuditRow[]
      return rows.map(toCapabilityAudit)
    },
    insertCapabilityProposal(input) {
      if (!(CAPABILITY_TYPES as readonly string[]).includes(input.type)) {
        throw new CapabilityError(`unknown capability type: ${input.type}`)
      }
      if (!(CAPABILITY_SOURCE_KINDS as readonly string[]).includes(input.sourceKind)) {
        throw new CapabilityError(`unknown capability source kind: ${input.sourceKind}`)
      }
      if (typeof input.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(input.checksum.toLowerCase())) {
        throw new CapabilityError('capability proposal checksum must be a sha256 hex digest')
      }
      if (typeof input.name !== 'string' || input.name.trim() === '') {
        throw new CapabilityError('capability proposal name must be a non-empty string')
      }
      const id = `cprop_${randomUUID()}`
      const createdAt = new Date().toISOString()
      insertCapabilityProposalStmt.run({
        id,
        type: input.type,
        name: input.name.trim(),
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef,
        checksum: input.checksum.toLowerCase(),
        reason: input.reason,
        actor: input.actor,
        detailJson: JSON.stringify(input.detail ?? {}),
        createdAt,
        expiresAt: input.expiresAt,
        taskId: input.taskId ?? null,
        approvalId: input.approvalId ?? null,
      })
      return toCapabilityProposal(selectCapabilityProposalStmt.get(id) as CapabilityProposalRow)
    },
    getCapabilityProposal(id) {
      const row = selectCapabilityProposalStmt.get(id) as CapabilityProposalRow | undefined
      return row === undefined ? null : toCapabilityProposal(row)
    },
    listCapabilityProposals(filter = {}) {
      if (filter.status !== undefined
        && !(CAPABILITY_PROPOSAL_STATUSES as readonly string[]).includes(filter.status)) {
        throw new CapabilityError(`unknown capability proposal status: ${filter.status}`)
      }
      const limit = filter.limit ?? 50
      if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
        throw new CapabilityError('capability proposal limit must be an integer in 1..100000')
      }
      const rows = listCapabilityProposalsStmt.all({
        status: filter.status ?? null,
        limit,
      }) as CapabilityProposalRow[]
      return rows.map(toCapabilityProposal)
    },
    resolveCapabilityProposal(id, status, options = {}) {
      if (!(CAPABILITY_PROPOSAL_STATUSES as readonly string[]).includes(status)) {
        throw new CapabilityError(`unknown capability proposal status: ${status}`)
      }
      const at = options.at ?? new Date().toISOString()
      return updateCapabilityProposalStmt.run({
        id,
        status,
        resultJson: JSON.stringify(options.result ?? {}),
        resolvedAt: at,
        installedAt: options.installedAt ?? null,
      }).changes === 1
    },
    expireCapabilityProposals(now = new Date().toISOString()) {
      return expireCapabilityProposalsStmt.run(now, now).changes
    },
    setCapabilityProposalApproval(id, approvalId) {
      if (approvalId !== null && approvalId.trim() === '') {
        throw new CapabilityError('capability proposal approval id must be a non-empty string')
      }
      const result = setCapabilityProposalApprovalStmt.run(approvalId, id)
      if (result.changes === 0) return null
      const row = selectCapabilityProposalStmt.get(id) as CapabilityProposalRow | undefined
      return row === undefined ? null : toCapabilityProposal(row)
    },
    close() {
      db.close()
    },
  }
}
