import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  MemoryError,
  normalizeFactValue,
  prepareFact,
  type FactKind,
  type FactScope,
  type FactSource,
  type PreparedFact,
} from './facts.js'
import { extractDocConclusions } from './doc-conclusions.js'
import { checkFacts } from './health.js'
import { createPathProbe } from './probes.js'
import { proposalExpiry, type MemoryProposal } from './proposals.js'
import { createMemoryStore, type MemoryStore } from './store.js'
import { DEFAULT_ENVIRONMENT_PREDICATES, gateFact, type FactProbe } from './verify.js'
import { readContextBudget } from './budget.js'
import { FileRefError, readFileSnippet } from './file-ref.js'
import { searchSessions } from './session-search.js'
import { defaultCapabilityRoot, syncCapabilities } from './capabilities.js'
import { registerCapabilityTools } from './capability-tools.js'
import { environmentFactsForAgentRag } from './agent-rag-environment.js'
import { resolveMemoryProposal } from './resolve-proposal.js'
import {
  CAPABILITIES_ADMIN_PATH,
  createBearerAuthorizer,
  createCapabilitiesAdminRoutes,
  type AdminRoute,
} from './web/capabilities-admin.js'
import { createAgentRagRecordStateProbe } from './agent-rag-provider.js'
import { snapshotAgentRagCorpusHealth, type AgentRagCorpusHealthSnapshot } from './agent-rag-ops-health.js'
import {
  DEFAULT_MEMORY_CHARS,
  createLocalMemoryProvider,
  createMemoryProvider,
  readMemoryProviderConfig,
  renderMemoryFacts,
  type MemoryProvider,
  type MemoryProviderName,
} from './memory-provider.js'

/** Plugin name registered with the dsh Loader. */
export const name = 'dsh-wfxm-knowledge'

/**
 * Host services this plugin consumes. `systemPrompt` is required (not probed)
 * because cordis refuses an undeclared service read; the plugin is mounted in
 * the headless profile, which always provides it.
 */
export const inject = ['tools', 'systemPrompt']

/**
 * Risk baseline per tool (11 §九·补 A):
 * R0 reads are autonomous; writing a fact is local and reversible (supersede),
 * hence R1 — autonomous with a summary, no approval round-trip.
 */
export const MEMORY_TOOL_RISK = {
  mem_facts: 'R0',
  mem_recall: 'R0',
  mem_feedback: 'R0',
  mem_remember: 'R1',
  mem_propose: 'R1',
  mem_doc_propose: 'R1',
  mem_proposals: 'R0',
  mem_resolve: 'R1',
  mem_health: 'R0',
  mem_provider_health: 'R0',
  mem_forgotten: 'R0',
  mem_restore: 'R1',
  mem_expire: 'R1',
  mem_compact: 'R1',
  mem_forget: 'R1',
  file_ref: 'R0',
  session_search: 'R0',
} as const satisfies Record<string, 'R0' | 'R1'>

export const MEMORY_TOOL_PORT = 'Memory'

/**
 * 偏好正本在 agent-rag（docs/15 §十七）。dsh 的 `memory_facts` 只保留可探针核验的
 * 环境事实；在工具边界直接拒绝并给出替代路径，避免同一个偏好出现两个写者。
 */
const PREFERENCE_OWNER_MESSAGE =
  'kind=preference is owned by agent-rag (user scope); record it with memory_report_session or remember there. dsh memory_facts accepts environment/convention/decision facts only.'

/** docs/36 §4.2 L3：任务层不得直写 preference（宿主 S1 / 会话投影 / G5 confirm 除外）。 */
const TASK_PREFERENCE_WRITE_MESSAGE =
  'kind=preference cannot be written from a task (mem_remember). Record it in owner chat (S1), session report, or confirm a G5 proposal with mem_resolve; use mem_remember for probe-verified environment facts or project convention/decision.'

/** dsh owns preferences only in the default `local` deployment (Slice BR). */
function assertDshFactKind(kind: FactKind, provider: MemoryProviderName = 'local'): void {
  if (kind === 'preference' && provider === 'agent-rag') {
    throw new MemoryError('invalid-fact', PREFERENCE_OWNER_MESSAGE)
  }
}

interface Logger {
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
}

/** Structural twin of the `systemPrompt` service; no dsh package import. */
interface SystemPromptLike {
  context(entry: {
    name: string
    order: number
    required: boolean
    text: string | ((context: unknown) => string)
  }): unknown
}

interface WebServerLike {
  register(route: AdminRoute): () => void
}

/** The child context cordis hands to `ctx.inject(['webServer'], …)`. */
interface InjectedWebContext extends ContextLike {
  webServer: WebServerLike
  effect(run: () => () => void): unknown
}

interface ContextLike {
  tools?: { register(tool: ToolDefinition): void }
  systemPrompt?: SystemPromptLike
  logger?: Logger
  effect?(run: () => () => void): unknown
  on?(event: string, handler: () => void): void
  inject?(deps: string[], callback: (ctx: InjectedWebContext) => void): void
}

export interface MemoryToolsDeps {
  store: MemoryStore
  /** Read-only probe used by the write gate and the health check. */
  probe?: FactProbe
  predicates?: readonly string[]
  now?: () => Date
  /** Routing target for recall / remember(preference) / feedback. Defaults to local. */
  provider?: MemoryProvider
  /** Injected for tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
}

/** Same ops database as governance/svcops (single `ops.sqlite`, docs/15 §二). */
/** Aligns with docs/15 §二：AUDIT_DB → DSH_WFXM_DB → DATA_DIR/ops.sqlite → DSH_HOME/ops.sqlite. */
export function memoryDbPath(): string {
  const audit = process.env.DSH_WFXM_AUDIT_DB?.trim()
  if (audit !== undefined && audit !== '') return audit
  const db = process.env.DSH_WFXM_DB?.trim()
  if (db !== undefined && db !== '') return db
  const dataDir = process.env.DSH_WFXM_DATA_DIR?.trim()
  if (dataDir !== undefined && dataDir !== '') return join(dataDir, 'ops.sqlite')
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(dshHome, 'ops.sqlite')
}

const FACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    scope: { type: 'string', required: true },
    projectId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    subject: { type: 'string', required: true },
    predicate: { type: 'string', required: true },
    value: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    source: { type: 'string', required: true },
    confidence: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    verification: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    lastInjectedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    validFrom: { type: 'string', required: true },
  },
} as const

const FACTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    total: { type: 'integer', required: true },
    facts: { type: 'array', required: true, items: FACT_SCHEMA },
  },
} as const

const REMEMBER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    written: { type: 'boolean', required: true },
    decision: { type: 'string', required: true },
    reason: { type: 'string', required: true },
    factId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    superseded: { type: 'boolean', required: true },
    redactions: { type: 'integer', required: true },
  },
} as const

const DOC_PROPOSE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    proposalId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    kind: { type: 'string', required: true },
    value: { type: 'string', required: true },
    locator: { type: 'string', required: true },
    status: { type: 'string', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const DOC_PROPOSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    projectId: { type: 'string', required: true },
    extracted: { type: 'integer', required: true },
    proposed: { type: 'integer', required: true },
    duplicate: { type: 'integer', required: true },
    items: { type: 'array', required: true, items: DOC_PROPOSE_ITEM_SCHEMA },
  },
} as const

const FINDING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    check: { type: 'string', required: true },
    factId: { type: 'string', required: true },
    subject: { type: 'string', required: true },
    predicate: { type: 'string', required: true },
    detail: { type: 'string', required: true },
  },
} as const

const CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    factId: { type: 'string', required: true },
    subject: { type: 'string', required: true },
    predicate: { type: 'string', required: true },
    lastInjectedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    createdAt: { type: 'string', required: true },
    ageDays: { type: 'number', required: true },
  },
} as const

const HEALTH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    checkedAt: { type: 'string', required: true },
    scanned: { type: 'integer', required: true },
    status: { type: 'string', required: true },
    counts: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        conflict: { type: 'integer', required: true },
        expired: { type: 'integer', required: true },
        'no-source': { type: 'integer', required: true },
        orphan: { type: 'integer', required: true },
        stale: { type: 'integer', required: true },
      },
    },
    findings: { type: 'array', required: true, items: FINDING_SCHEMA },
    reviewCandidates: { type: 'array', required: true, items: CANDIDATE_SCHEMA },
    probeUnavailable: { type: 'integer', required: true },
    agentRagCorpus: {
      oneOf: [{ type: 'null' }, {
        type: 'object',
        additionalProperties: false,
        properties: {
          localPreferenceSplit: { type: 'integer', required: true },
          proposalDrift: { type: 'integer', required: true },
          confirmedWithoutFactId: { type: 'integer', required: true },
          activeSlotConflictGroups: { type: 'integer', required: true },
          localSplitSample: { type: 'array', required: true, items: { type: 'string' } },
          proposalDriftSample: { type: 'array', required: true, items: { type: 'string' } },
          orphanProposalIds: { type: 'array', required: true, items: { type: 'string' } },
          conflictSamples: { type: 'array', required: true, items: { type: 'string' } },
          audit: {
            oneOf: [{ type: 'null' }, {
              type: 'object',
              additionalProperties: false,
              properties: {
                status: { type: 'string', required: true },
                scanned: { type: 'integer', required: true },
                findings: { type: 'integer', required: true },
                counts: {
                  type: 'object',
                  required: true,
                  additionalProperties: false,
                  properties: {
                    conflict: { type: 'integer', required: true },
                    expired: { type: 'integer', required: true },
                    'no-source': { type: 'integer', required: true },
                    orphan: { type: 'integer', required: true },
                    stale: { type: 'integer', required: true },
                  },
                },
                samples: { type: 'array', required: true, items: { type: 'string' } },
              },
            }],
            required: true,
          },
        },
      }],
      required: true,
    },
  },
} as const

const PROPOSAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    proposalId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    status: { type: 'string', required: true },
    reason: { type: 'string', required: true },
    existingFactId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    existingValue: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    supersedes: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    alreadyPending: { type: 'boolean', required: true },
    expiresAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  },
} as const

const PROPOSALS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    total: { type: 'integer', required: true },
    proposals: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          subject: { type: 'string', required: true },
          predicate: { type: 'string', required: true },
          value: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          scope: { type: 'string', required: true },
          projectId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          reason: { type: 'string', required: true },
          ageDays: { type: 'number', required: true },
          expiresAt: { type: 'string', required: true },
          supersedes: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
        },
      },
    },
  },
} as const

const RESOLVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    resolved: { type: 'boolean', required: true },
    status: { type: 'string', required: true },
    factId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    superseded: { type: 'boolean', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const HIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    scope: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    title: { type: 'string', required: true },
    text: { type: 'string', required: true },
  },
} as const

const RECALL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    total: { type: 'integer', required: true },
    hits: { type: 'array', required: true, items: HIT_SCHEMA },
  },
} as const

const FILE_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    absolutePath: { type: 'string', required: true },
    startLine: { type: 'integer', required: true },
    endLine: { type: 'integer', required: true },
    totalLines: { type: 'integer', required: true },
    locator: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    text: { type: 'string', required: true },
  },
} as const

const SESSION_HIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    turnId: { type: 'string', required: true },
    role: { type: 'string', required: true },
    projectId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    createdAt: { type: 'string', required: true },
    snippet: { type: 'string', required: true },
    locator: { type: 'string', required: true },
  },
} as const

const SESSION_SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    total: { type: 'integer', required: true },
    hits: { type: 'array', required: true, items: SESSION_HIT_SCHEMA },
  },
} as const

const PROVIDER_HEALTH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    ok: { type: 'boolean', required: true },
    reason: { type: 'string', required: true },
    degraded: { type: 'boolean', required: true },
  },
} as const

const FEEDBACK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'integer', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const FORGOTTEN_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const FORGOTTEN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supported: { type: 'boolean', required: true },
    items: { type: 'array', required: true, items: FORGOTTEN_ITEM_SCHEMA },
    reason: { type: 'string', required: true },
  },
} as const

const RESTORE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supported: { type: 'boolean', required: true },
    restored: { type: 'array', required: true, items: { type: 'string' } },
    reason: { type: 'string', required: true },
  },
} as const

const EXPIRE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supported: { type: 'boolean', required: true },
    forgotten: { type: 'array', required: true, items: FORGOTTEN_ITEM_SCHEMA },
    reason: { type: 'string', required: true },
  },
} as const

const COMPACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supported: { type: 'boolean', required: true },
    summary: { type: 'string', required: true },
    total: { type: 'integer', required: true },
    kept: { type: 'integer', required: true },
    dropped: { type: 'integer', required: true },
    applied: { type: 'boolean', required: true },
    supersededIds: { type: 'array', required: true, items: { type: 'string' } },
    reason: { type: 'string', required: true },
  },
} as const

const FORGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    supported: { type: 'boolean', required: true },
    deleted: { type: 'integer', required: true },
    reason: { type: 'string', required: true },
  },
} as const

/** A proposal stores exactly the `PreparedFact` columns, so confirmation reuses the gate. */
function factOf(proposal: MemoryProposal): PreparedFact {
  return {
    scope: proposal.scope,
    projectId: proposal.projectId,
    subject: proposal.subject,
    predicate: proposal.predicate,
    value: proposal.value,
    source: proposal.source,
    kind: proposal.kind,
    tags: proposal.tags,
    evidence: proposal.evidence,
    confidence: proposal.confidence,
    validFrom: proposal.validFrom,
  }
}

function renderFacts(facts: Array<{
  subject: string
  predicate: string
  value: string
  kind: string
  source: string
  verification: string | null
  lastInjectedAt: string | null
}>): string {
  if (facts.length === 0) return 'no live facts'
  return facts.map((fact) => {
    const proof = fact.verification === null ? '' : ` [${fact.verification}]`
    const injected = fact.lastInjectedAt === null ? '' : ` injected ${fact.lastInjectedAt}`
    return `- ${fact.subject} / ${fact.predicate} = ${fact.value} (${fact.kind}/${fact.source}${proof}${injected})`
  }).join('\n')
}

type AgentRagCorpusRender = {
  localPreferenceSplit: number
  proposalDrift: number
  confirmedWithoutFactId: number
  activeSlotConflictGroups: number
  localSplitSample: readonly string[]
  proposalDriftSample: readonly string[]
  orphanProposalIds: readonly string[]
  conflictSamples: readonly string[]
  audit: {
    status: string
    scanned: number
    findings: number
    counts: { conflict: number; expired: number; 'no-source': number; orphan: number; stale: number }
    samples: readonly string[]
  } | null
}

function renderHealth(report: {
  checkedAt: string
  scanned: number
  status: string
  counts: { conflict: number; expired: number; 'no-source': number; orphan: number; stale: number }
  findings: Array<{ check: string; subject: string; predicate: string; detail: string }>
  reviewCandidates: Array<{ subject: string; predicate: string; ageDays: number }>
  probeUnavailable: number
  agentRagCorpus: AgentRagCorpusRender | null
}): string {
  const head = `fact health: ${report.status} — ${report.scanned} live fact(s) @ ${report.checkedAt}`
  const counts = `conflict ${report.counts.conflict} / expired ${report.counts.expired} / no-source ${report.counts['no-source']} / orphan ${report.counts.orphan} / stale ${report.counts.stale}`
  const lines = [
    head,
    counts,
    ...report.findings.map((f) => `finding ${f.check}: ${f.subject} / ${f.predicate} — ${f.detail}`),
    ...report.reviewCandidates.map((c) => `review candidate: ${c.subject} / ${c.predicate} — ${c.ageDays}d without injection`),
  ]
  if (report.probeUnavailable > 0) {
    lines.push(`probe unavailable for ${report.probeUnavailable} environment fact(s); not treated as stale`)
  }
  if (report.agentRagCorpus !== null) {
    lines.push(formatAgentRagCorpusLines(report.agentRagCorpus))
  }
  return lines.join('\n')
}

function formatAgentRagCorpusLines(snapshot: AgentRagCorpusRender): string {
  const parts: string[] = []
  if (snapshot.localPreferenceSplit > 0) {
    parts.push(`${snapshot.localPreferenceSplit} local preference split`)
  }
  if (snapshot.confirmedWithoutFactId > 0) {
    parts.push(`${snapshot.confirmedWithoutFactId} confirmed without fact_id`)
  }
  if (snapshot.proposalDrift > 0) {
    parts.push(`${snapshot.proposalDrift} fact_id drift`)
  }
  // Always surface slot count so task receipts can quote it (0 is omitted when >0-only).
  parts.push(`${snapshot.activeSlotConflictGroups} slot conflict group(s)`)
  if (snapshot.audit !== null && snapshot.audit.findings > 0) {
    const c = snapshot.audit.counts
    const sample = snapshot.audit.samples.length === 0 ? '' : ` (${snapshot.audit.samples.join(', ')})`
    parts.push(
      `O2 audit: conflict ${c.conflict} / expired ${c.expired} / no-source ${c['no-source']}`
      + ` / orphan ${c.orphan} / stale ${c.stale}${sample}`,
    )
  }
  if (parts.length === 1 && snapshot.activeSlotConflictGroups === 0) {
    return 'agent-rag corpus: ok (0 slot conflict group(s))'
  }
  return `agent-rag corpus: ${parts.join('; ')}`
}

/**
 * Register the memory tools. `mem_facts` / `mem_proposals` / `mem_health` are
 * read-only; writing a fact is local and reversible (supersede), so
 * `mem_remember` / `mem_propose` / `mem_resolve` are R1 and do not ask approval.
 */
export function registerMemoryTools(ctx: ContextLike, deps: MemoryToolsDeps): void {
  const registry = ctx.tools
  if (registry === undefined) {
    throw new Error('knowledge: ctx.tools is missing; mount the plugin in a scope that owns the tools registry')
  }

  // Slice CF (P2-2): schema + risk + port are mandatory on every tool.
  const register = (tool: ToolDefinition): void => {
    if (tool.name === '' || tool.description === undefined || tool.description === ''
      || tool.parameters === undefined) {
      throw new Error(`knowledge: tool ${tool.name || '(unnamed)'} has no schema`)
    }
    if ((MEMORY_TOOL_RISK as Record<string, string | undefined>)[tool.name] === undefined) {
      throw new Error(`knowledge: tool ${tool.name} has no risk baseline`)
    }
    if ((MEMORY_TOOL_PORT as string) === '') throw new Error(`knowledge: tool ${tool.name} has no port`)
    registry.register(tool)
  }
  const now = deps.now ?? (() => new Date())
  const budget = readContextBudget(deps.env ?? process.env)
  const provider: MemoryProvider = deps.provider ?? createLocalMemoryProvider({
    store: deps.store,
    ...deps.probe === undefined ? {} : { probe: deps.probe },
    ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
  })
  const providerName: MemoryProviderName = provider.name

  register(defineTool({
    name: 'mem_facts',
    description: 'Query live fact cards (module ⑥): superseded rows are excluded. Filter by scope, project, subject and predicate. Read-only.',
    parameters: {
      scope: { type: 'string', enum: ['project', 'global'], description: 'Fact scope filter.' },
      projectId: { type: 'string', description: 'Project id filter (scope=project facts).' },
      subject: { type: 'string', description: 'Exact subject filter.' },
      predicate: { type: 'string', description: 'Exact predicate filter.' },
      limit: { type: 'integer', description: 'Max rows, 1-50. Defaults to 20.' },
    },
    output: {
      schema: FACTS_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.total === 0 ? 'no live facts' : `${value.total} live fact(s)\n${renderFacts(value.facts)}`,
      }],
    },
    async execute(args) {
      const limit = Math.min(50, Math.max(1, args.limit ?? 20))
      // 跨项目边界（08 §七 #3）：给 projectId 就读「本项目 + 全局偏好」；
      // 不给 projectId 时只读全局，绝不默认跨项目。
      if (args.scope === 'project' && (args.projectId === undefined || args.projectId === null)) {
        throw new MemoryError('missing-project', 'scope=project requires projectId')
      }
      const facts = deps.store.liveFacts({
        limit,
        ...args.projectId === undefined || args.projectId === null
          ? { scope: (args.scope ?? 'global') as FactScope }
          : { forProject: args.projectId },
        ...args.subject === undefined ? {} : { subject: args.subject },
        ...args.predicate === undefined ? {} : { predicate: args.predicate },
      })
      return {
        total: facts.length,
        facts: facts.map((fact) => ({
          id: fact.id,
          scope: fact.scope,
          projectId: fact.projectId,
          subject: fact.subject,
          predicate: fact.predicate,
          value: fact.value,
          kind: fact.kind,
          source: fact.source,
          confidence: fact.confidence,
          verification: fact.evidence?.verification ?? null,
          lastInjectedAt: fact.lastInjectedAt,
          validFrom: fact.validFrom,
        })),
      }
    },
  }))

  register(defineTool({
    name: 'mem_remember',
    description: 'Write one memory when the owner explicitly says "记住 X" / "remember X". For a fact you merely inferred or observed, use mem_propose instead so the owner can confirm. kind=environment needs evidence and is checked by a read-only probe first: agreement writes, contradiction is rejected (old value kept), an unavailable probe writes with verification=unverified. kind=convention / decision record project-scoped knowledge and require scope=project with projectId. kind=preference is allowed only in local provider mode; with agent-rag active tasks must not write preferences here (use owner chat / mem_resolve on a proposal instead). Pass `supersedes` to replace an existing fact; rows are never deleted.',
    parameters: {
      subject: { type: 'string', required: true, description: 'What the fact is about, e.g. "dsh-wfxm".' },
      predicate: { type: 'string', required: true, description: 'The attribute, e.g. "package-manager" / "path".' },
      value: { type: 'string', required: true, description: 'The asserted value.' },
      kind: { type: 'string', required: true, enum: ['environment', 'preference', 'convention', 'decision'], description: 'environment = probe-verifiable; convention/decision = project-scoped knowledge; preference = local provider only (agent-rag rejects task writes).' },
      source: { type: 'string', required: true, enum: ['user-confirmed', 'observed', 'inferred', 'summary'], description: 'Provenance. inferred requires confidence.' },
      scope: { type: 'string', enum: ['project', 'global'], description: 'Defaults to global.' },
      projectId: { type: 'string', description: 'Required when scope=project.' },
      confidence: { type: 'number', description: 'In (0, 1]; required for source=inferred.' },
      probe: { type: 'string', description: 'Probe name for environment facts; defaults to predicate.' },
      observedValue: { type: 'string', description: 'What the probe saw; defaults to value.' },
      observedAt: { type: 'string', description: 'ISO timestamp; defaults to now.' },
      fingerprint: { type: 'string', description: 'Environment fingerprint; derived from the observation when omitted.' },
      supersedes: { type: 'string', description: 'Id of the live fact this one replaces.' },
    },
    output: {
      schema: REMEMBER_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.written
          ? `written ${value.factId} (${value.decision})${value.superseded ? ', previous fact superseded' : ''}${value.redactions > 0 ? `, ${value.redactions} secret(s) masked` : ''}\n${value.reason}`
          : `not written (${value.decision}): ${value.reason}`,
      }],
    },
    async execute(args) {
      const kind = args.kind as FactKind
      if (kind === 'preference' && providerName === 'agent-rag') {
        return {
          written: false,
          decision: 'reject',
          reason: TASK_PREFERENCE_WRITE_MESSAGE,
          factId: null,
          superseded: false,
          redactions: 0,
        }
      }
      assertDshFactKind(kind, providerName)
      const prepared = prepareFact({
        subject: args.subject,
        predicate: args.predicate,
        value: args.value,
        kind,
        source: args.source as FactSource,
        ...args.scope === undefined ? {} : { scope: args.scope as FactScope },
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
        ...args.confidence === undefined ? {} : { confidence: args.confidence },
        evidence: args.kind === 'environment'
          ? {
              ...args.probe === undefined ? {} : { probe: args.probe },
              ...args.observedValue === undefined ? {} : { value: args.observedValue },
              ...args.observedAt === undefined ? {} : { observedAt: args.observedAt },
              ...args.fingerprint === undefined ? {} : { fingerprint: args.fingerprint },
            }
          : null,
      }, now())

      const target = args.supersedes === undefined ? null : deps.store.getFact(args.supersedes)
      if (args.supersedes !== undefined && (target === null || target.supersededBy !== null)) {
        throw new MemoryError(
          'invalid-fact',
          `supersedes target ${JSON.stringify(args.supersedes)} does not exist or is already superseded`,
        )
      }

      const gate = await gateFact(prepared.fact, {
        ...deps.probe === undefined ? {} : { probe: deps.probe },
        ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
      })
      if (gate.decision === 'reject') {
        return {
          written: false,
          decision: gate.decision,
          reason: gate.reason,
          factId: null,
          superseded: false,
          redactions: prepared.redactions.length,
        }
      }

      const verifiedFact = {
        ...prepared.fact,
        evidence: prepared.fact.evidence === null
          ? null
          : { ...prepared.fact.evidence, verification: gate.verification },
      }
      if (
        kind === 'environment'
        && providerName === 'agent-rag'
        && 'remember' in provider
        && typeof provider.remember === 'function'
        && verifiedFact.scope === 'project'
        && verifiedFact.projectId !== null
      ) {
        const facts = environmentFactsForAgentRag(verifiedFact)
        if (facts !== null) {
          const stored = await provider.remember({
            scope: 'project',
            projectId: verifiedFact.projectId,
            kind: 'environment',
            title: `${verifiedFact.subject}.${verifiedFact.predicate}`,
            text: verifiedFact.value,
            facts,
            ...(verifiedFact.confidence === null ? {} : { confidence: verifiedFact.confidence }),
          })
          return {
            written: stored.written,
            decision: stored.written ? 'allow' : 'reject',
            reason: stored.reason,
            factId: stored.recordId,
            superseded: false,
            redactions: prepared.redactions.length,
          }
        }
      }

      if (
        (kind === 'convention' || kind === 'decision')
        && providerName === 'agent-rag'
        && 'remember' in provider
        && typeof provider.remember === 'function'
        && verifiedFact.scope === 'project'
        && verifiedFact.projectId !== null
      ) {
        const stored = await provider.remember({
          scope: 'project',
          projectId: verifiedFact.projectId,
          kind,
          title: `${verifiedFact.subject}.${verifiedFact.predicate}`,
          text: verifiedFact.value,
          ...(verifiedFact.confidence === null ? {} : { confidence: verifiedFact.confidence }),
        })
        return {
          written: stored.written,
          decision: stored.written ? 'allow' : 'reject',
          reason: stored.reason,
          factId: stored.recordId,
          superseded: false,
          redactions: prepared.redactions.length,
        }
      }

      const stored = deps.store.insertFact(verifiedFact)
      const superseded = args.supersedes === undefined
        ? false
        : deps.store.supersedeFact(args.supersedes, stored.id)
      return {
        written: true,
        decision: gate.decision,
        reason: gate.reason,
        factId: stored.id,
        superseded,
        redactions: prepared.redactions.length,
      }
    },
  }))

  register(defineTool({
    name: 'mem_recall',
    description: 'Recall memory through the active provider: local fact cards by default, agent-rag records when DSH_WFXM_MEMORY_PROVIDER=agent-rag. Read-only. Use this before asking the owner to repeat a preference or project convention.',
    parameters: {
      query: { type: 'string', description: 'What to look for. Empty lists the most recent records (local) or lets agent-rag rank by recency.' },
      projectId: { type: 'string', description: 'Project scope. Defaults to the task project when the host passed one.' },
      limit: { type: 'integer', description: 'Max hits, 1-50. Defaults to 8.' },
    },
    output: {
      schema: RECALL_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.total === 0
          ? `no memory hits (${value.provider})`
          : value.hits
            .map((hit) => `- ${hit.id} [${hit.scope}/${hit.kind}] ${hit.title}: ${hit.text}`)
            .join('\n'),
      }],
    },
    async execute(args) {
      const projectId = args.projectId ?? deps.env?.DSH_WFXM_MEMORY_PROJECT_ID ?? null
      const hits = await provider.recall({
        text: args.query ?? '',
        projectId,
        limit: Math.min(50, Math.max(1, args.limit ?? budget.factCount)),
      })
      return { provider: providerName, total: hits.length, hits }
    },
  }))

  register(defineTool({
    name: 'mem_feedback',
    description: 'Report whether injected memory was useful. agent-rag records adoption/correction/dismissal per record id; the local provider has no recall scoring and returns accepted=0 with a reason. Read-only by design (it never rewrites facts).',
    parameters: {
      ids: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Record ids from mem_recall or from the memory block (1-50).',
      },
      action: {
        type: 'string',
        required: true,
        enum: ['adopted', 'corrected', 'ignored'],
        description: 'adopted = used as-is; corrected = used after the owner fixed it; ignored = irrelevant.',
      },
      note: { type: 'string', description: 'Optional short reason, never the full conversation.' },
    },
    output: {
      schema: FEEDBACK_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `feedback accepted ${value.accepted}: ${value.reason}`,
      }],
    },
    async execute(args) {
      return provider.feedback({
        recordIds: args.ids.slice(0, 50),
        action: args.action as 'adopted' | 'corrected' | 'ignored',
        ...args.note === undefined ? {} : { note: args.note },
      })
    },
  }))

  register(defineTool({
    name: 'mem_propose',
    description: 'Propose one fact for the owner to confirm (G5 memory maintenance). Use this for inferred or observed facts the owner has not explicitly asked to store; when the owner already said "记住 X", write it with mem_remember instead. Nothing is written now: tell the owner the proposal id, and when they answer "记住 <id>"/"不记 <id>" call mem_resolve. kind=convention / decision record project-scoped knowledge and require scope=project with projectId. With agent-rag active, duplicate/conflict checks read the agent-rag corpus. An identical live fact returns duplicate; a different live value returns conflict and will supersede on confirm; two or more different live values must be cleaned up first.',
    parameters: {
      subject: { type: 'string', required: true, description: 'What the fact is about, e.g. "dsh-wfxm".' },
      predicate: { type: 'string', required: true, description: 'The attribute, e.g. "package-manager" / "path".' },
      value: { type: 'string', required: true, description: 'The proposed value.' },
      kind: { type: 'string', required: true, enum: ['environment', 'preference', 'convention', 'decision'], description: 'environment = probe-verifiable; convention/decision = project-scoped knowledge; preference is owned by agent-rag when that provider is active, and stored locally otherwise.' },
      source: { type: 'string', required: true, enum: ['user-confirmed', 'observed', 'inferred', 'summary'], description: 'Provenance. inferred requires confidence.' },
      reason: { type: 'string', required: true, description: 'Why this is worth remembering, shown to the owner.' },
      scope: { type: 'string', enum: ['project', 'global'], description: 'Defaults to global.' },
      projectId: { type: 'string', description: 'Required when scope=project.' },
      confidence: { type: 'number', description: 'In (0, 1]; required for source=inferred.' },
      probe: { type: 'string', description: 'Probe name for environment facts; defaults to predicate.' },
      observedValue: { type: 'string', description: 'What the probe saw; defaults to value.' },
      observedAt: { type: 'string', description: 'ISO timestamp; defaults to now.' },
      fingerprint: { type: 'string', description: 'Environment fingerprint; derived from the observation when omitted.' },
    },
    output: {
      schema: PROPOSAL_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.status === 'duplicate'
          ? `already known (${value.existingFactId}): ${value.reason}`
          : value.proposalId === null
            ? `not proposed (${value.status}): ${value.reason}`
            : `proposal ${value.proposalId} (${value.status}): ${value.reason}\n`
              + 'Ask the owner to reply 记住/不记 with this id.',
      }],
    },
    async execute(args) {
      assertDshFactKind(args.kind as FactKind, providerName)
      const at = now()
      const prepared = prepareFact({
        subject: args.subject,
        predicate: args.predicate,
        value: args.value,
        kind: args.kind as FactKind,
        source: args.source as FactSource,
        ...args.scope === undefined ? {} : { scope: args.scope as FactScope },
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
        ...args.confidence === undefined ? {} : { confidence: args.confidence },
        evidence: args.kind === 'environment'
          ? {
              ...args.probe === undefined ? {} : { probe: args.probe },
              ...args.observedValue === undefined ? {} : { value: args.observedValue },
              ...args.observedAt === undefined ? {} : { observedAt: args.observedAt },
              ...args.fingerprint === undefined ? {} : { fingerprint: args.fingerprint },
            }
          : null,
      }, at)
      const fact = prepared.fact

      // 整理策略 1/3：同键的活事实先查，同值不再重复提案。
      const liveLocal = deps.store.liveFacts({
        scope: fact.scope,
        ...fact.projectId === null ? {} : { projectId: fact.projectId },
        subject: fact.subject,
        predicate: fact.predicate,
      })
      let live: ReadonlyArray<{ id: string; value: string }> = liveLocal
      if (providerName === 'agent-rag' && typeof provider.recall === 'function') {
        try {
          const expectedScope = fact.scope === 'project' ? 'project' : 'user'
          const expectedTitle = `${fact.subject}.${fact.predicate}`.trim().toLowerCase()
          const hits = await provider.recall({
            text: '',
            projectId: fact.scope === 'project' ? fact.projectId : null,
            limit: 50,
          })
          live = hits
            .filter((hit) =>
              hit.scope === expectedScope
              && hit.kind === fact.kind
              && hit.title.trim().toLowerCase() === expectedTitle)
            .map((hit) => ({ id: hit.id, value: hit.text }))
        } catch {
          // Best-effort: an unavailable corpus must not block filing a proposal;
          // confirmation still re-checks via the slot write path.
          live = liveLocal
        }
      }
      const identical = live.find((row) => row.value === fact.value)
      if (identical !== undefined) {
        return {
          proposalId: null,
          status: 'duplicate',
          reason: `same value is already live as ${identical.id}`,
          existingFactId: identical.id,
          existingValue: identical.value,
          supersedes: null,
          alreadyPending: false,
          expiresAt: null,
        }
      }
      const different = live.filter((row) => row.value !== fact.value)
      // 整理策略 2/3：已经多条冲突时先让人清理，不叠加第三条。
      if (different.length > 1) {
        return {
          proposalId: null,
          status: 'conflict',
          reason: `${different.length} live values already conflict; resolve them first (mem_facts / mem_health)`,
          existingFactId: null,
          existingValue: null,
          supersedes: null,
          alreadyPending: false,
          expiresAt: null,
        }
      }
      // 整理策略 3/3：同键同值的待确认提案直接复用。
      const sameKeyValue = (proposal: MemoryProposal): boolean =>
        proposal.scope === fact.scope
        && proposal.projectId === fact.projectId
        && proposal.kind === fact.kind
        && proposal.subject === fact.subject
        && proposal.predicate === fact.predicate
        && proposal.value === fact.value
      const pending = deps.store.listProposals({ status: 'pending' }).find(sameKeyValue)
      if (pending !== undefined) {
        return {
          proposalId: pending.id,
          status: 'pending',
          reason: 'an identical proposal is already waiting for confirmation',
          existingFactId: different[0]?.id ?? null,
          existingValue: different[0]?.value ?? null,
          supersedes: pending.supersedes,
          alreadyPending: true,
          expiresAt: pending.expiresAt,
        }
      }

      const proposal = deps.store.insertProposal({
        fact,
        reason: args.reason,
        expiresAt: proposalExpiry(at),
        supersedes: different[0]?.id ?? null,
      })
      return {
        proposalId: proposal.id,
        status: different.length === 1 ? 'conflict' : 'pending',
        reason: different.length === 1
          ? `will supersede ${different[0].id} (current: ${different[0].value}) on confirm`
          : 'new fact; waiting for owner confirmation',
        existingFactId: different[0]?.id ?? null,
        existingValue: different[0]?.value ?? null,
        supersedes: proposal.supersedes,
        alreadyPending: false,
        expiresAt: proposal.expiresAt,
      }
    },
  }))

  register(defineTool({
    name: 'mem_doc_propose',
    description: 'Extract durable conclusions from one project document (Markdown/text) and file them as G5 memory proposals. The document body stays in git; only short conclusion lines are proposed, tagged with `doc:<path>#L<line>`. Deterministic (no model); the owner confirms with mem_resolve or "记住 <id>". kind=decision|convention (project scope).',
    parameters: {
      path: { type: 'string', required: true, description: 'Document path (absolute or relative to the task workspace).' },
      projectId: { type: 'string', description: 'Project id; defaults to the task project when the host passed one.' },
      kind: { type: 'string', enum: ['decision', 'convention'], description: 'Force the fact kind; defaults to decision for decision sections/markers, convention otherwise.' },
      limit: { type: 'integer', description: 'Max conclusions, 1-50. Defaults to 20.' },
    },
    output: {
      schema: DOC_PROPOSE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.extracted === 0
          ? `no document conclusions found in ${value.path}`
          : `document ${value.path}: extracted ${value.extracted}, proposed ${value.proposed}, duplicate ${value.duplicate}\n`
            + value.items.map((item) =>
              `- [${item.kind}] ${item.value} (${item.locator}) ${item.proposalId === null ? `duplicate: ${item.reason}` : `proposal ${item.proposalId}`}`,
            ).join('\n')
            + (value.proposed > 0 ? '\nAsk the owner to confirm with 记住 <id> / 不记 <id>.' : ''),
      }],
    },
    async execute(args) {
      const projectId = args.projectId?.trim()
        || deps.env?.DSH_WFXM_MEMORY_PROJECT_ID?.trim()
        || ''
      if (projectId === '') {
        throw new MemoryError('missing-project', 'mem_doc_propose requires projectId or a task project context')
      }
      const absolute = resolve(args.path)
      let content: string
      try {
        const stat = statSync(absolute)
        if (!stat.isFile()) throw new MemoryError('not-found', `not a regular file: ${args.path}`)
        if (stat.size > 1_000_000) {
          throw new MemoryError('invalid-fact', `document exceeds 1000000 bytes: ${args.path}`)
        }
        const buffer = readFileSync(absolute)
        if (buffer.subarray(0, 8192).includes(0)) {
          throw new MemoryError('invalid-fact', `binary document is not readable as text: ${args.path}`)
        }
        content = buffer.toString('utf8')
      } catch (error) {
        if (error instanceof MemoryError) throw error
        throw new MemoryError('not-found', `document does not exist: ${args.path}`)
      }
      const project = deps.store.getProject(projectId) ?? deps.store.getProjectByName(projectId)
      const rawPath = args.path.replace(/\\/g, '/').replace(/^\.\//, '')
      let docPath = rawPath
      if (project !== null) {
        const rel = relative(project.rootPath, absolute).replace(/\\/g, '/')
        if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) docPath = rel
      }
      const conclusions = extractDocConclusions({
        path: docPath,
        content,
        ...(args.kind === undefined ? {} : { kind: args.kind as 'decision' | 'convention' }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      })
      const at = now()
      const subject = (project?.name ?? projectId).slice(0, 200)
      const pending = deps.store.listProposals({ status: 'pending', limit: 500 })
      const items: Array<{
        proposalId: string | null
        kind: string
        value: string
        locator: string
        status: string
        reason: string
      }> = []
      let proposed = 0
      let duplicate = 0
      for (const conclusion of conclusions) {
        const hash = createHash('sha256')
          .update(normalizeFactValue(conclusion.text))
          .digest('hex')
          .slice(0, 12)
        const predicate = `doc.${hash}`
        const { fact } = prepareFact({
          subject,
          predicate,
          value: conclusion.text,
          kind: conclusion.kind,
          source: 'summary',
          scope: 'project',
          projectId,
          tags: [`doc:${docPath}#L${conclusion.line}`, 'source:doc'],
        }, at)
        const normalize = normalizeFactValue(fact.value)
        const sameSlotLive = deps.store.liveFacts({
          scope: 'project',
          projectId,
          subject: fact.subject,
          predicate: fact.predicate,
        }).some((row) => normalizeFactValue(row.value) === normalize)
        const samePending = pending.some((row) =>
          row.scope === 'project'
          && row.projectId === projectId
          && row.kind === fact.kind
          && row.subject === fact.subject
          && row.predicate === fact.predicate
          && normalizeFactValue(row.value) === normalize)
        let activeInAgentRag = false
        if (
          !sameSlotLive
          && !samePending
          && providerName === 'agent-rag'
          && typeof provider.recall === 'function'
        ) {
          try {
            const expectedTitle = `${fact.subject}.${fact.predicate}`.trim().toLowerCase()
            const hits = await provider.recall({
              text: fact.value,
              projectId,
              limit: 5,
            })
            activeInAgentRag = hits.some((hit) =>
              hit.scope === 'project'
              && hit.kind === fact.kind
              && hit.title.trim().toLowerCase() === expectedTitle
              && normalizeFactValue(hit.text) === normalize)
          } catch {
            // Best-effort duplicate check; confirmation still re-checks the slot.
          }
        }
        if (sameSlotLive || samePending || activeInAgentRag) {
          duplicate += 1
          items.push({
            proposalId: null,
            kind: fact.kind,
            value: fact.value,
            locator: conclusion.locator,
            status: 'duplicate',
            reason: samePending ? 'already-pending' : 'already-live',
          })
          continue
        }
        const proposal = deps.store.insertProposal({
          fact,
          reason: `文档结论 ${docPath}:${conclusion.line}${conclusion.section === null ? '' : `（${conclusion.section}）`}`,
          expiresAt: proposalExpiry(at),
          supersedes: null,
        })
        proposed += 1
        items.push({
          proposalId: proposal.id,
          kind: fact.kind,
          value: fact.value,
          locator: conclusion.locator,
          status: 'pending',
          reason: 'waiting for owner confirmation',
        })
      }
      return {
        path: docPath,
        projectId,
        extracted: conclusions.length,
        proposed,
        duplicate,
        items,
      }
    },
  }))

  register(defineTool({
    name: 'mem_proposals',
    description: 'List pending memory proposals (G5). Read-only; expired proposals are marked expired before listing. The owner confirms with mem_resolve using these ids.',
    parameters: {
      limit: { type: 'integer', description: 'Max pending proposals, 1-50. Defaults to 20.' },
    },
    output: {
      schema: PROPOSALS_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.total === 0
          ? 'no pending memory proposals'
          : value.proposals
            .map((item) => `- ${item.id} ${item.subject}.${item.predicate} = ${item.value} (${item.kind}, ${item.ageDays}d) — ${item.reason}`)
            .join('\n'),
      }],
    },
    async execute(args) {
      const at = now()
      deps.store.expireProposals(at.toISOString())
      const limit = Math.min(50, Math.max(1, args.limit ?? 20))
      const rows = deps.store.listProposals({ status: 'pending', limit })
      return {
        total: rows.length,
        proposals: rows.map((proposal) => ({
          id: proposal.id,
          subject: proposal.subject,
          predicate: proposal.predicate,
          value: proposal.value,
          kind: proposal.kind,
          scope: proposal.scope,
          projectId: proposal.projectId,
          reason: proposal.reason,
          ageDays: Math.max(0, (at.getTime() - Date.parse(proposal.createdAt)) / 86_400_000),
          expiresAt: proposal.expiresAt,
          supersedes: proposal.supersedes,
        })),
      }
    },
  }))

  register(defineTool({
    name: 'mem_resolve',
    description: 'Resolve one pending memory proposal (G5) after the owner answers in chat. confirm re-runs the same write gate as mem_remember (probe contradiction keeps the old fact); reject writes nothing. Only pending proposals can be resolved; expired ones stay expired.',
    parameters: {
      id: { type: 'string', required: true, description: 'Proposal id from mem_propose / mem_proposals.' },
      decision: { type: 'string', required: true, enum: ['confirm', 'reject'], description: 'Owner decision.' },
    },
    output: {
      schema: RESOLVE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.resolved
          ? `${value.status}${value.factId === null ? '' : ` -> fact ${value.factId}`}${value.superseded ? ', previous fact superseded' : ''}: ${value.reason}`
          : `not resolved (${value.status}): ${value.reason}`,
      }],
    },
    async execute(args) {
      return resolveMemoryProposal(
        {
          store: deps.store,
          provider,
          ...deps.probe === undefined ? {} : { probe: deps.probe },
          ...deps.predicates === undefined ? {} : { predicates: deps.predicates },
          now,
        },
        args,
      )
    },
  }))

  register(defineTool({
    name: 'mem_health',
    description: 'Run the fact health check (A2): conflicts / expired / no-source / orphan / stale, plus review candidates (D19-4). When provider=agent-rag, also reports corpus split / G5 orphan proposals / fact_id drift (docs/36 O2). Read-only.',
    parameters: {},
    output: {
      schema: HEALTH_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderHealth(value) }],
    },
    async execute() {
      const at = now()
      const base = await checkFacts({
        store: deps.store,
        now: at,
        ...deps.probe === undefined ? {} : { probe: deps.probe },
      })
      let agentRagCorpus: AgentRagCorpusHealthSnapshot | null = null
      if (providerName === 'agent-rag') {
        const ragConfig = readMemoryProviderConfig(deps.env ?? process.env)
        if (ragConfig.agentRag !== null) {
          agentRagCorpus = await snapshotAgentRagCorpusHealth({
            store: deps.store,
            recordState: createAgentRagRecordStateProbe(ragConfig.agentRag, deps.fetchImpl),
            agentRag: ragConfig.agentRag,
            fetchImpl: deps.fetchImpl,
            now: at,
          })
        }
      }
      const corpusWarn = agentRagCorpus !== null
        && (agentRagCorpus.localPreferenceSplit > 0
          || agentRagCorpus.proposalDrift > 0
          || agentRagCorpus.confirmedWithoutFactId > 0
          || agentRagCorpus.activeSlotConflictGroups > 0
          || (agentRagCorpus.audit !== null && agentRagCorpus.audit.findings > 0))
      const auditValue: AgentRagCorpusHealthSnapshot['audit'] = agentRagCorpus?.audit == null
        ? null
        : {
          status: agentRagCorpus.audit.status,
          scanned: agentRagCorpus.audit.scanned,
          findings: agentRagCorpus.audit.findings,
          counts: { ...agentRagCorpus.audit.counts },
          samples: [...agentRagCorpus.audit.samples],
        }
      return {
        ...base,
        status: base.status === 'warn' || corpusWarn ? 'warn' : 'ok',
        agentRagCorpus: agentRagCorpus === null
          ? null
          : {
            localPreferenceSplit: agentRagCorpus.localPreferenceSplit,
            proposalDrift: agentRagCorpus.proposalDrift,
            confirmedWithoutFactId: agentRagCorpus.confirmedWithoutFactId,
            activeSlotConflictGroups: agentRagCorpus.activeSlotConflictGroups,
            localSplitSample: [...agentRagCorpus.localSplitSample],
            proposalDriftSample: [...agentRagCorpus.proposalDriftSample],
            orphanProposalIds: [...agentRagCorpus.orphanProposalIds],
            conflictSamples: [...agentRagCorpus.conflictSamples],
            audit: auditValue,
          },
      }
    },
  }))

  register(defineTool({
    name: 'file_ref',
    description: 'Read one bounded file snippet and return a stable `path:start-end` locator (docs/25 D-2). Use this instead of reading a whole large file: the snippet is capped by the context budget, and the locator can be quoted back and re-read later. Read-only.',
    parameters: {
      path: { type: 'string', required: true, description: 'File path (absolute or relative to the task workspace).' },
      startLine: { type: 'integer', description: '1-based first line; defaults to 1.' },
      lines: { type: 'integer', description: 'Requested line count; capped by the context budget.' },
    },
    output: {
      schema: FILE_REF_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `${value.locator} (${value.endLine - value.startLine + 1}/${value.totalLines} line(s)${value.truncated ? ', truncated' : ''})\n${value.text}`,
      }],
    },
    async execute(args) {
      try {
        return readFileSnippet({
          path: args.path,
          ...args.startLine === undefined ? {} : { startLine: args.startLine },
          ...args.lines === undefined ? {} : { lines: args.lines },
          budget,
        })
      } catch (error) {
        if (error instanceof FileRefError) throw new MemoryError('not-found', error.message)
        throw error
      }
    },
  }))

  register(defineTool({
    name: 'mem_provider_health',
    description: 'Report the active memory provider health (docs/25 D-4). When it is degraded, tell the owner that this turn has no long-term memory instead of treating silence as "no memory". Read-only.',
    parameters: {},
    output: {
      schema: PROVIDER_HEALTH_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `memory provider ${value.provider}: ok (${value.reason})`
          : `memory provider ${value.provider}: DEGRADED — ${value.reason}; this turn has no long-term memory`,
      }],
    },
    async execute() {
      return provider.health()
    },
  }))

  register(defineTool({
    name: 'mem_forgotten',
    description: 'List restorable forgotten records in agent-rag recycle bin (GET /v1/forgotten). Read-only; returns supported=false on the local provider.',
    parameters: {
      projectId: { type: 'string', description: 'Optional project scope id; omit to list across user/all scopes.' },
      limit: { type: 'integer', description: 'Max records to return (1-100).' },
    },
    output: {
      schema: FORGOTTEN_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: !value.supported
          ? value.reason
          : value.items.length === 0
            ? 'no forgotten records'
            : value.items.map((item) => `- ${item.id} ${item.title} (${item.reason})`).join('\n'),
      }],
    },
    async execute(args) {
      return provider.listForgotten({
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
        ...args.limit === undefined ? {} : { limit: args.limit },
      })
    },
  }))

  register(defineTool({
    name: 'mem_restore',
    description: 'Restore forgotten records from agent-rag recycle bin (POST /v1/restore). Only restorable superseded records are reactivated; returns supported=false on the local provider.',
    parameters: {
      ids: { type: 'array', required: true, items: { type: 'string' }, description: 'Record ids returned by mem_forgotten / mem_expire / mem_compact.' },
      projectId: { type: 'string', description: 'Optional project scope id.' },
    },
    output: {
      schema: RESTORE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: !value.supported ? value.reason : `${value.reason}: ${value.restored.join(', ') || 'none'}`,
      }],
    },
    async execute(args) {
      return provider.restore({
        ids: args.ids,
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
      })
    },
  }))

  register(defineTool({
    name: 'mem_expire',
    description: 'Archive expired records into agent-rag recycle bin (POST /v1/expire). Archived records remain restorable via mem_restore; returns supported=false on the local provider.',
    parameters: {
      projectId: { type: 'string', description: 'Optional project scope id; omit to check all owner scopes.' },
      ttlDays: { type: 'integer', description: 'TTL threshold in days; defaults to server setting.' },
    },
    output: {
      schema: EXPIRE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: !value.supported
          ? value.reason
          : `${value.reason}${value.forgotten.length === 0 ? '' : `: ${value.forgotten.map((f) => f.id).join(', ')}`}`,
      }],
    },
    async execute(args) {
      return provider.expire({
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
        ...args.ttlDays === undefined ? {} : { ttlDays: args.ttlDays },
      })
    },
  }))

  register(defineTool({
    name: 'mem_compact',
    description: 'Compact active facts in one agent-rag scope (POST /v1/compact). Defaults to read-only preview (apply=false); pass apply=true to mark fully dropped source records superseded (still restorable via mem_restore). Returns supported=false on the local provider.',
    parameters: {
      projectId: { type: 'string', description: 'Optional project scope id; omit for user scope.' },
      maxChars: { type: 'integer', description: 'Character budget for kept fact values.' },
      apply: { type: 'boolean', description: 'false (default) = read-only preview; true = mark dropped source records superseded.' },
    },
    output: {
      schema: COMPACT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: !value.supported
          ? value.reason
          : `${value.reason}\n${value.summary || '(empty summary)'}`,
      }],
    },
    async execute(args) {
      return provider.compact({
        ...args.projectId === undefined ? {} : { projectId: args.projectId },
        ...args.maxChars === undefined ? {} : { maxChars: args.maxChars },
        ...args.apply === undefined ? {} : { apply: args.apply },
      })
    },
  }))

  register(defineTool({
    name: 'mem_forget',
    description: 'Hard-delete a memory record in agent-rag (POST /v1/forget, irreversible). Prefer id from mem_recall; alternatively pass source client name. Do not invent ids — recall first. Returns supported=false on the local provider. Prefer mem_remember with a correction when the user wants an update rather than a hard delete.',
    parameters: {
      id: { type: 'string', description: 'Record id from mem_recall (preferred). Mutually exclusive with source.' },
      source: { type: 'string', description: 'Delete every record whose source.client matches. Mutually exclusive with id.' },
    },
    output: {
      schema: FORGET_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: !value.supported ? value.reason : value.reason,
      }],
    },
    async execute(args) {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      const source = typeof args.source === 'string' ? args.source.trim() : ''
      if (id !== '' && source !== '') {
        throw new Error('mem_forget: pass either id or source, not both')
      }
      if (id === '' && source === '') {
        throw new Error('mem_forget: id or source is required')
      }
      return provider.forget({
        ...id === '' ? {} : { id },
        ...source === '' ? {} : { source },
      })
    },
  }))

  register(defineTool({
    name: 'session_search',
    description: 'Search past session turns (docs/25 D-1) with SQLite FTS5. Returns session/turn locators so a decision can be recalled and quoted. Project facts stay isolated: pass projectId to stay inside one project, omit it to search across sessions. Read-only.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords; Chinese and English substrings are supported (queries under 3 characters use a LIKE fallback).' },
      projectId: { type: 'string', description: 'Restrict to one project; defaults to the task project when the host passed one.' },
      limit: { type: 'integer', description: 'Max hits, 1-50. Defaults to 10.' },
    },
    output: {
      schema: SESSION_SEARCH_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.total === 0
          ? 'no matching session turns'
          : value.hits
            .map((hit) => `- ${hit.locator} (${hit.createdAt}): ${hit.snippet}`)
            .join('\n'),
      }],
    },
    async execute(args) {
      const projectId = args.projectId ?? deps.env?.DSH_WFXM_MEMORY_PROJECT_ID ?? null
      const hits = searchSessions(deps.store, {
        query: args.query,
        projectId,
        ...args.limit === undefined ? {} : { limit: args.limit },
      }, budget)
      return { total: hits.length, hits }
    },
  }))
}

interface MemoryContextOptions {
  store: MemoryStore
  env: NodeJS.ProcessEnv
  providerName: MemoryProviderName
  maxChars?: number
  /** docs/25 D-3: fact rows are capped before rendering. */
  factCount?: number
}

/**
 * Always-on reference block (Slice BR). Synchronous on purpose: the prompt
 * assembler evaluates provider text without awaiting, so agent-rag memory is
 * injected per task by the executor instead of here. Ids already injected by
 * the executor are skipped, keeping one record from appearing twice.
 */
function registerMemoryContext(systemPrompt: SystemPromptLike, options: MemoryContextOptions): void {
  const injected = new Set(
    (options.env.DSH_WFXM_MEMORY_INJECTED_IDS ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  )
  const projectId = options.env.DSH_WFXM_MEMORY_PROJECT_ID?.trim()
  const taskMemory = (options.env.DSH_WFXM_TASK_MEMORY_CONTEXT ?? '').trim()
  const budget = readContextBudget(options.env)
  const maxChars = options.maxChars ?? budget.factsChars
  const factCount = options.factCount ?? budget.factCount
  systemPrompt.context({
    name: 'dsh-wfxm:memory',
    order: 8000,
    required: false,
    text: () => {
      const facts = projectId === undefined || projectId === ''
        ? options.store.liveFacts({ scope: 'global' })
        : options.store.liveFacts({ forProject: projectId })
      const visible = facts.filter((fact) =>
        (options.providerName === 'local' || fact.kind === 'environment')
        && !injected.has(fact.id)).slice(0, factCount)
      const local = renderMemoryFacts(visible, maxChars).text ?? ''
      const parts: string[] = []
      if (taskMemory !== '') {
        parts.push(`【记忆参考（仅供参考，不覆盖任务指令）】\n${taskMemory}\n【记忆参考结束】`)
      }
      if (local !== '') parts.push(local)
      return parts.join('\n')
    },
  })
}

/** Bundle entry point: open the memory store, pick the provider, register tools. */
export function apply(ctx: ContextLike): void {
  const env = process.env
  const store = createMemoryStore(memoryDbPath())
  const probe = createPathProbe()
  const provider = createMemoryProvider({ store, env, probe })
  ctx.logger?.info?.(`[knowledge] memory store ready at ${memoryDbPath()}`)
  ctx.logger?.info?.(`[knowledge] memory provider: ${provider.name}`)
  // docs/25 I-1: rebuild the capability inventory from local sources. A broken
  // or unreadable tree must not prevent the plugin from mounting.
  try {
    const synced = syncCapabilities(store, { root: defaultCapabilityRoot() })
    ctx.logger?.info?.(
      `[knowledge] capabilities: ${synced.added} added, ${synced.updated} updated, `
      + `${synced.unchanged} unchanged, ${synced.stale.length} stale`,
    )
  } catch (error) {
    ctx.logger?.warn?.(
      `[knowledge] capability sync skipped: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  // docs/25 I-6: project the inventory to the dsh Web settings surface as data.
  // No mutations here; install/rollback stay on the host CLI.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        const routes = createCapabilitiesAdminRoutes({
          store,
          root: defaultCapabilityRoot(),
          authorize: createBearerAuthorizer({
            token: process.env.DSH_WFXM_ADMIN_TOKEN ?? null,
          }),
        })
        const disposers = routes.map((route) => webCtx.webServer.register(route))
        return () => {
          for (const dispose of disposers) dispose()
        }
      })
      ctx.logger?.info?.(
        `[knowledge] capability data at ${CAPABILITIES_ADMIN_PATH} (read-only)`,
      )
    })
  } else {
    ctx.logger?.warn?.('[knowledge] no ctx.inject; capability admin data not mounted')
  }
  // cordis has no `dispose` event; fiber-bound effects run on plugin unload.
  ctx.effect?.(() => () => store.close())
  ctx.logger?.info?.(
    `[knowledge] write gate probes: path only; predicates beyond ${DEFAULT_ENVIRONMENT_PREDICATES.join('/')} stay unverified`,
  )
  if (ctx.systemPrompt !== undefined) {
    registerMemoryContext(ctx.systemPrompt, { store, env, providerName: provider.name })
  } else {
    ctx.logger?.warn?.('[knowledge] systemPrompt service missing; memory context not injected')
  }
  registerMemoryTools(ctx, { store, probe, provider, env })
  registerCapabilityTools(ctx, { store, root: defaultCapabilityRoot() })
}
