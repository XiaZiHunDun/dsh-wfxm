/**
 * docs/25 I-2: read-only capability inspection tools.
 *
 * Both are R0: they only read the module ⑥ inventory. Installation stays on the
 * control plane (P1); a worker can see what is installed but cannot change it.
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CapabilityError } from './capabilities.js'
import {
  CAPABILITY_STATUSES,
  CAPABILITY_TYPES,
  type CapabilityRecord,
} from './capabilities.js'
import { CapabilityInstallError, proposeCapabilityInstall } from './capability-install.js'
import type { MemoryStore } from './store.js'

export const CAPABILITY_TOOL_RISK = {
  capability_list: 'R0',
  capability_inspect: 'R0',
  capability_propose_install: 'R1',
} as const satisfies Record<string, 'R0' | 'R1'>

/**
 * 注册三件套的第三件（docs/23 §4.18 L4-D1）：每个工具执行路径上必需的 store
 * 端口。缺端口时旧实现要到模型真的调用工具才炸出 `TypeError`，现在在注册期就
 * 拒绝挂载，与「工具缺 schema / 缺 risk 基线」同一口径。
 */
export const CAPABILITY_TOOL_PORTS = {
  capability_list: ['capabilityCounts', 'listCapabilities'],
  capability_inspect: ['getCapability', 'listCapabilityAudit'],
  capability_propose_install: [
    'insertCapabilityProposal',
    'appendCapabilityAudit',
    'expireCapabilityProposals',
    'getCapabilityProposal',
    'resolveCapabilityProposal',
  ],
} as const satisfies Record<keyof typeof CAPABILITY_TOOL_RISK, readonly (keyof MemoryStore)[]>

interface Logger {
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
}

interface ContextLike {
  tools?: { register(tool: ToolDefinition): void }
  logger?: Logger
}

export interface CapabilityToolsDeps {
  store: MemoryStore
  /** Repository root used to resolve a proposal's local path. */
  root?: string
}

const CAPABILITY_VIEW = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    type: { type: 'string', required: true },
    name: { type: 'string', required: true },
    version: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    scope: { type: 'string', required: true },
    status: { type: 'string', required: true },
    sourceKind: { type: 'string', required: true },
    sourceRef: { type: 'string', required: true },
    checksum: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    permissions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runsCode: { type: 'boolean', required: true },
        network: { type: 'boolean', required: true },
        fs: { type: 'string', required: true },
      },
      required: true,
    },
    health: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        detail: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
      },
      required: true,
    },
    detail: { type: 'string', required: true },
    installedAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
  },
} as const

const COUNTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tool: { type: 'integer', required: true },
    skill: { type: 'integer', required: true },
    mcp: { type: 'integer', required: true },
    plugin: { type: 'integer', required: true },
  },
} as const

const LIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    counts: COUNTS_SCHEMA,
    total: { type: 'integer', required: true },
    capabilities: { type: 'array', items: CAPABILITY_VIEW, required: true },
  },
} as const

const AUDIT_VIEW = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    capabilityId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    action: { type: 'string', required: true },
    actor: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
  },
} as const

const INSPECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    found: { type: 'boolean', required: true },
    // Left open so the not-found case can return `{}` without a nullable object.
    capability: { type: 'object', additionalProperties: true, required: true },
    audit: { type: 'array', items: AUDIT_VIEW, required: true },
  },
} as const

const PROPOSE_INSTALL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    proposalId: { type: 'string', required: true },
    status: { type: 'string', required: true },
    name: { type: 'string', required: true },
    checksum: { type: 'string', required: true },
    alreadyPending: { type: 'boolean', required: true },
    expiresAt: { type: 'string', required: true },
    reason: { type: 'string', required: true },
  },
} as const

type CapabilityView = ReturnType<typeof toView>

function toView(record: CapabilityRecord) {
  return {
    id: record.id,
    type: record.type,
    name: record.name,
    version: record.version,
    scope: record.scope,
    status: record.status,
    sourceKind: record.source.kind,
    sourceRef: record.source.ref,
    checksum: record.source.checksum,
    permissions: record.permissions,
    health: record.health,
    detail: JSON.stringify(record.detail),
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
  }
}

export function registerCapabilityTools(ctx: ContextLike, deps: CapabilityToolsDeps): void {
  const registry = ctx.tools
  if (registry === undefined) {
    throw new Error('knowledge: ctx.tools is missing; mount the plugin in a scope that owns the tools registry')
  }

  const register = (tool: ToolDefinition): void => {
    if (tool.name === '' || tool.description === undefined || tool.description === ''
      || tool.parameters === undefined) {
      throw new Error(`knowledge: tool ${tool.name || '(unnamed)'} has no schema`)
    }
    if ((CAPABILITY_TOOL_RISK as Record<string, string | undefined>)[tool.name] === undefined) {
      throw new Error(`knowledge: tool ${tool.name} has no risk baseline`)
    }
    const ports = (CAPABILITY_TOOL_PORTS as Record<string, readonly string[] | undefined>)[tool.name]
    if (ports === undefined || ports.length === 0) {
      throw new Error(`knowledge: tool ${tool.name} has no port declaration`)
    }
    // 端口自检：装配期就报出缺哪几个 store 方法，而不是让模型第一次调用时
    // 收到 `store.x is not a function`（该错误还会被当成执行失败重试）。
    const available = deps.store as unknown as Record<string, unknown>
    const missing = ports.filter((port) => typeof available[port] !== 'function')
    if (missing.length > 0) {
      throw new Error(
        `knowledge: tool ${tool.name} is missing port(s): ${missing.map((port) => `store.${port}`).join(', ')}`,
      )
    }
    registry.register(tool)
  }

  register(defineTool({
    name: 'capability_list',
    description: 'List the unified capability inventory (module ⑥, read-only): tools, skills, MCP servers and plugins with their type, version, scope, source, status and permissions. Use it before proposing an install or when asked what the agent can use. Installation is not available here.',
    parameters: {
      type: {
        type: 'string',
        enum: [...CAPABILITY_TYPES],
        description: 'Filter by capability type.',
      },
      status: {
        type: 'string',
        enum: [...CAPABILITY_STATUSES],
        description: 'Filter by lifecycle status.',
      },
      query: { type: 'string', description: 'Case-sensitive substring match on the name.' },
      limit: { type: 'integer', description: 'Max rows, 1-200. Defaults to 50.' },
    },
    output: {
      schema: LIST_SCHEMA,
      render: (args, value) => {
        const counts = value.counts as Record<string, number>
        const header = `capabilities: tool ${counts.tool} · skill ${counts.skill} · mcp ${counts.mcp} · plugin ${counts.plugin}`
        const rows = (value.capabilities as CapabilityView[]).map((item) =>
          `${item.type} ${item.name}${item.version === null ? '' : `@${item.version}`} [${item.status}] (${item.scope})`)
        const filter = args.type === undefined && args.status === undefined && args.query === undefined
          ? ''
          : ` — filtered, ${value.total} shown`
        return [{
          type: 'text',
          text: rows.length === 0
            ? `${header}\nno capabilities registered${filter}`
            : `${header}${filter}\n${rows.join('\n')}`,
        }]
      },
    },
    async execute(args) {
      const limit = Math.min(200, Math.max(1, args.limit ?? 50))
      const capabilities = deps.store.listCapabilities({
        ...args.type === undefined ? {} : { type: args.type as CapabilityRecord['type'] },
        ...args.status === undefined ? {} : { status: args.status as CapabilityRecord['status'] },
        ...args.query === undefined ? {} : { query: args.query },
        limit,
      })
      return {
        counts: deps.store.capabilityCounts(),
        total: capabilities.length,
        capabilities: capabilities.map(toView),
      }
    },
  }))

  register(defineTool({
    name: 'capability_inspect',
    description: 'Inspect one capability from the unified inventory (module ⑥, read-only) by id, e.g. `skill:code-review` or `plugin:@dsh-wfxm/knowledge`. Returns source, checksum, permissions, health, detail and the recent audit trail. Returns found=false instead of failing for an unknown id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Capability id: `<type>:<name>`.' },
    },
    output: {
      schema: INSPECT_SCHEMA,
      render: (args, value) => {
        if (value.found !== true) {
          return [{ type: 'text', text: `capability not found: ${args.id}` }]
        }
        const item = value.capability as unknown as CapabilityView
        const audit = value.audit as Array<{ createdAt: string; action: string; actor: string }>
        const lines = [
          `${item.type} ${item.name}${item.version === null ? '' : `@${item.version}`} [${item.status}] (${item.scope})`,
          `source: ${item.sourceKind}:${item.sourceRef}${item.checksum === null ? '' : ` sha256=${item.checksum.slice(0, 12)}`}`,
          `permissions: runsCode=${String(item.permissions.runsCode)} network=${String(item.permissions.network)} fs=${item.permissions.fs}`,
          `health: ${item.health.ok ? 'ok' : 'degraded'}${item.health.detail === null ? '' : ` (${item.health.detail})`}`,
          `detail: ${item.detail}`,
          `updated: ${item.updatedAt}`,
          ...audit.map((entry) => `• ${entry.createdAt} ${entry.action} by ${entry.actor}`),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const capability = deps.store.getCapability(args.id)
      if (capability === null) {
        return { found: false, capability: {} as Record<string, never>, audit: [] }
      }
      const audit = deps.store.listCapabilityAudit(args.id, 20).map((entry) => ({
        id: entry.id,
        capabilityId: entry.capabilityId,
        action: entry.action,
        actor: entry.actor,
        detail: JSON.stringify(entry.detail),
        createdAt: entry.createdAt,
      }))
      return {
        found: true,
        capability: toView(capability) as unknown as Record<string, never>,
        audit,
      }
    },
  }))

  register(defineTool({
    name: 'capability_propose_install',
    description: 'Propose installing a skill, MCP server or plugin bundle from a local path (docs/25 I-5). Nothing is installed: this only files a pending proposal in module ⑥, and the host executes it after the owner approves. skill: a directory with SKILL.md; mcp: a JSON file holding one mcpServers entry (command+args or url+headers) plus a name; plugin: a built local dsh bundle (package.json + lib/index.js). Tools ship inside plugins and are not installed separately. Local paths only, no network/npm/git. Tell the owner the proposal id; approval happens on the control plane.',
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: ['skill', 'mcp', 'plugin'],
        description: 'What to install; tool is not a standalone artifact.',
      },
      path: {
        type: 'string',
        required: true,
        description: 'Local path (absolute or relative to the repository root): skill directory, MCP descriptor JSON, or plugin bundle directory.',
      },
      name: {
        type: 'string',
        description: 'Target name. Required for mcp (server name); skill/plugin default to frontmatter / package.json name.',
      },
      reason: { type: 'string', description: 'Why this capability is needed, shown to the owner.' },
      checksum: { type: 'string', description: 'Expected sha256 of the source manifest; the proposal is rejected when it differs.' },
    },
    output: {
      schema: PROPOSE_INSTALL_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.alreadyPending
          ? `proposal ${value.proposalId} already pending: ${value.name} sha256=${value.checksum.slice(0, 12)}\nNothing is installed yet; the host executes it after owner approval.`
          : `proposal ${value.proposalId} (${value.status}): ${value.name} sha256=${value.checksum.slice(0, 12)}\nNothing is installed yet; the host executes it after owner approval.`,
      }],
    },
    async execute(args) {
      try {
        const result = proposeCapabilityInstall(deps.store, {
          type: args.type as 'skill' | 'mcp' | 'plugin',
          path: args.path,
          ...args.name === undefined ? {} : { name: args.name },
          ...args.reason === undefined ? {} : { reason: args.reason },
          ...args.checksum === undefined ? {} : { expectedChecksum: args.checksum },
          ...deps.root === undefined ? {} : { root: deps.root },
          actor: 'model',
          // docs/25 I-5c: the host injects the running task so the proposal can
          // be turned into a Feishu approval card in the originating thread.
          taskId: (process.env.DSH_WFXM_TASK_ID ?? '').trim() || null,
        })
        return {
          proposalId: result.proposal.id,
          status: result.proposal.status,
          name: result.name,
          checksum: result.checksum,
          alreadyPending: result.alreadyPending,
          expiresAt: result.proposal.expiresAt,
          reason: result.proposal.reason,
        }
      } catch (error) {
        if (error instanceof CapabilityInstallError) {
          throw new CapabilityError(`${error.code}: ${error.message}`)
        }
        throw error
      }
    },
  }))
}
