/**
 * Memory adapter (Slice BR): one interface, two storage backends.
 *
 * `local` is the default and needs no agent-rag deployment: it reuses the same
 * `ops.sqlite` facts the knowledge plugin already owns. `agent-rag` is the
 * optional cross-assistant hub and speaks the HTTP contract in docs/15 §17.
 *
 * The provider never decides *what* may be injected — `projectMemoryContext`
 * still does that for local — it only renders a reference block plus the record
 * ids, so the caller (executor) can hand the ids to the child process and skip
 * the duplicate injection there.
 */

import { readFileSync } from 'node:fs'
import { createAgentRagProvider } from './agent-rag-provider.js'
import { MemoryError, prepareFact, type FactKind, type MemoryFact } from './facts.js'
import { projectMemoryContext } from './context.js'
import { searchSessions } from './session-search.js'
import type { MemoryStore } from './store.js'
import { gateFact, type FactProbe } from './verify.js'

export type MemoryProviderName = 'local' | 'agent-rag'
export type MemoryScope = 'user' | 'project'

export const DEFAULT_MEMORY_CHARS = 2500
export const DEFAULT_MEMORY_TIMEOUT_MS = 3_000
export const MEMORY_BLOCK_START = '【记忆参考（dsh-wfxm，不覆盖任务指令）】'
export const MEMORY_BLOCK_END = '【记忆参考结束】'

export interface MemoryContextInput {
  /** Per-task goal; omitted for the always-on plugin context. */
  goal?: string
  projectId?: string | null
  maxChars?: number
  /** Ids already shown in the butler turn ledger (docs/36 §4.3 TaskView). */
  omitRecordIds?: readonly string[]
}

export interface MemoryContextBlock {
  /** Already rendered; `null` means "inject nothing". */
  text: string | null
  /** Record ids included in `text`, used for cross-process de-duplication. */
  recordIds: string[]
  /** docs/25 D-4: set when the provider was unavailable; the turn must say so. */
  degradedReason?: string | null
}

/** docs/25 D-4: health is reported, never silently treated as "no memory". */
export interface MemoryProviderHealth {
  provider: MemoryProviderName
  ok: boolean
  reason: string
  degraded: boolean
}

export interface MemoryHit {
  id: string
  scope: MemoryScope
  kind: string
  title: string
  text: string
  /** ISO expiry for commitments (`validTo`); absent when the backend omits it. */
  validTo?: string | null
}

export interface MemoryRecallInput {
  text: string
  projectId?: string | null
  limit?: number
}

export interface MemoryRememberInput {
  scope: MemoryScope
  projectId?: string | null
  kind: string
  title: string
  text: string
  facts?: Record<string, string | number | boolean | null>
  tags?: string[]
  supersedes?: string[]
  confidence?: number
  /** Optional ISO expiry (`validTo`), e.g. J11 commitment deadlines. */
  validTo?: string
}

export interface MemoryRememberResult {
  written: boolean
  recordId: string | null
  reason: string
}

export interface MemoryFeedbackInput {
  recordIds: string[]
  action: 'adopted' | 'corrected' | 'ignored'
  query?: string
  note?: string
}

export interface MemoryFeedbackResult {
  accepted: number
  reason: string
}

export interface MemoryForgottenItem {
  id: string
  title: string
  reason: string
}

export interface MemoryForgottenInput {
  projectId?: string | null
  limit?: number
}

export interface MemoryForgottenResult {
  supported: boolean
  items: MemoryForgottenItem[]
  reason: string
}

export interface MemoryRestoreInput {
  ids: string[]
  projectId?: string | null
  now?: string
}

export interface MemoryRestoreResult {
  supported: boolean
  restored: string[]
  reason: string
}

export interface MemoryExpireInput {
  projectId?: string | null
  ttlDays?: number
  now?: string
}

export interface MemoryExpireResult {
  supported: boolean
  forgotten: MemoryForgottenItem[]
  reason: string
}

export interface MemoryCompactInput {
  projectId?: string | null
  maxChars?: number
  apply?: boolean
}

export interface MemoryCompactResult {
  supported: boolean
  summary: string
  total: number
  kept: number
  dropped: number
  applied: boolean
  supersededIds: string[]
  reason: string
}

/**
 * Hard-delete target for `POST /v1/forget` (F28). `id` and `source` are
 * mutually exclusive; both exclude `projectId` (agent-rag contract).
 */
export interface MemoryForgetInput {
  id?: string
  source?: string
  /** Scope wipe with the configured owner — only when neither id nor source. */
  projectId?: string | null
}

export interface MemoryForgetResult {
  supported: boolean
  deleted: number
  reason: string
}

export interface MemoryButlerSlice {
  recordId: string
  kind: string
  scope: MemoryScope
  title: string
  text: string
}

export interface MemoryButlerAssembleInput {
  query: string
  projectId?: string | null
  maxChars?: number
  maxRecords?: number
}

export interface MemoryButlerAssembleResult {
  slices: readonly MemoryButlerSlice[]
  degraded: boolean
}

export interface MemoryProvider {
  readonly name: MemoryProviderName
  context(input?: MemoryContextInput): Promise<MemoryContextBlock>
  recall(input: MemoryRecallInput): Promise<MemoryHit[]>
  /** Butler short view (docs/36 §10.2); optional so older/local providers can fall back to recall. */
  assembleButler?(input: MemoryButlerAssembleInput): Promise<MemoryButlerAssembleResult>
  remember(input: MemoryRememberInput): Promise<MemoryRememberResult>
  feedback(input: MemoryFeedbackInput): Promise<MemoryFeedbackResult>
  health(): Promise<MemoryProviderHealth>
  listForgotten(input?: MemoryForgottenInput): Promise<MemoryForgottenResult>
  restore(input: MemoryRestoreInput): Promise<MemoryRestoreResult>
  expire(input?: MemoryExpireInput): Promise<MemoryExpireResult>
  compact(input?: MemoryCompactInput): Promise<MemoryCompactResult>
  forget(input: MemoryForgetInput): Promise<MemoryForgetResult>
}

export interface AgentRagMemoryConfig {
  url: string
  token: string
  owner: string
  maxChars: number
  timeoutMs: number
}

export interface MemoryProviderConfig {
  provider: MemoryProviderName
  maxChars: number
  timeoutMs: number
  /** Present iff `provider === 'agent-rag'`. */
  agentRag: AgentRagMemoryConfig | null
}

function readTokenFile(path: string | undefined): string | undefined {
  if (!path) return undefined
  try {
    return readFileSync(path, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

function boundedInt(raw: string | undefined, fallback: number, min: number): number {
  const value = Number(raw ?? '')
  return Number.isInteger(value) && value >= min ? value : fallback
}

/**
 * Parse `DSH_WFXM_MEMORY_PROVIDER` (default `local`). An explicit `agent-rag`
 * without url/token/owner fails instead of silently switching the owner of
 * preferences — a misconfigured deployment must be visible at startup.
 */
export function readMemoryProviderConfig(env: NodeJS.ProcessEnv = process.env): MemoryProviderConfig {
  const raw = env.DSH_WFXM_MEMORY_PROVIDER?.trim().toLowerCase()
  if (raw !== undefined && raw !== '' && raw !== 'local' && raw !== 'agent-rag') {
    throw new Error(
      `DSH_WFXM_MEMORY_PROVIDER must be "local" or "agent-rag", got ${JSON.stringify(raw)}`,
    )
  }
  const provider: MemoryProviderName = raw === 'agent-rag' ? 'agent-rag' : 'local'
  const maxChars = boundedInt(env.DSH_WFXM_AGENT_RAG_MEMORY_CHARS, DEFAULT_MEMORY_CHARS, 200)
  const timeoutMs = boundedInt(env.DSH_WFXM_AGENT_RAG_MEMORY_TIMEOUT_MS, DEFAULT_MEMORY_TIMEOUT_MS, 1)

  if (provider === 'local') return { provider, maxChars, timeoutMs, agentRag: null }

  const url = env.DSH_WFXM_AGENT_RAG_URL?.trim()
  const token = env.DSH_WFXM_AGENT_RAG_TOKEN?.trim()
    || readTokenFile(env.DSH_WFXM_AGENT_RAG_TOKEN_FILE?.trim())
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim()
  const missing = [
    url === undefined || url === '' ? 'DSH_WFXM_AGENT_RAG_URL' : null,
    token === undefined || token === '' ? 'DSH_WFXM_AGENT_RAG_TOKEN(_FILE)' : null,
    owner === undefined || owner === '' ? 'DSH_WFXM_AGENT_RAG_OWNER' : null,
  ].filter((item): item is string => item !== null)
  if (missing.length > 0) {
    throw new Error(
      `DSH_WFXM_MEMORY_PROVIDER=agent-rag requires ${missing.join(', ')}`,
    )
  }
  return {
    provider,
    maxChars,
    timeoutMs,
    agentRag: {
      url: (url as string).replace(/\/+$/, ''),
      token: token as string,
      owner: owner as string,
      maxChars,
      timeoutMs,
    },
  }
}

function projectScopeOf(fact: MemoryFact): MemoryScope {
  return fact.scope === 'project' ? 'project' : 'user'
}

/** One line per fact; a lone over-long line is truncated instead of dropped. */
export function renderMemoryFacts(
  facts: readonly MemoryFact[],
  maxChars: number = DEFAULT_MEMORY_CHARS,
): MemoryContextBlock {
  const lines: string[] = []
  const recordIds: string[] = []
  let used = 0
  for (const fact of facts) {
    const line = `- [${projectScopeOf(fact)}] ${fact.subject} / ${fact.predicate} = ${fact.value}`
    if (used + line.length + 1 > maxChars) {
      if (lines.length > 0) break
      lines.push(line.slice(0, maxChars))
      recordIds.push(fact.id)
      break
    }
    lines.push(line)
    recordIds.push(fact.id)
    used += line.length + 1
  }
  if (lines.length === 0) return { text: null, recordIds: [] }
  return { text: `${MEMORY_BLOCK_START}\n${lines.join('\n')}\n${MEMORY_BLOCK_END}`, recordIds }
}

/**
 * Lightweight lexical recall for the local store. Chinese runs become bigrams
 * so "磁盘占用" still matches "磁盘"; latin words stay whole.
 */
function tokenize(text: string): string[] {
  const out: string[] = []
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_.-]+|[\u4e00-\u9fff]+/g)) {
    const value = match[0]
    if (/[\u4e00-\u9fff]/.test(value)) {
      if (value.length <= 2) out.push(value)
      else for (let index = 0; index < value.length - 1; index += 1) out.push(value.slice(index, index + 2))
    } else {
      out.push(value)
    }
  }
  return out
}

export interface LocalMemoryProviderOptions {
  store: MemoryStore
  probe?: FactProbe
  predicates?: readonly string[]
}

/**
 * Read-only lexical recall over live fact cards (docs/33 §4.5). Sync on
 * purpose: the front desk recalls once before building its prompt and the
 * local store is a synchronous sqlite read. The provider below and the host
 * share this one ranking, so "what the butler saw" is the same everywhere.
 */
const PREDICATE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  package_manager: ['包管理器', '包管理', '依赖管理'],
  database: ['数据库'],
  response_style: ['回复风格', '回答风格', '说话风格'],
  diet_constraint: ['饮食', '忌口', '过敏'],
}

export function recallFacts(store: MemoryStore, input: MemoryRecallInput): MemoryFact[] {
  const limit = Math.min(50, Math.max(1, input.limit ?? 8))
  const facts = input.projectId === null || input.projectId === undefined
    ? store.liveFacts({ scope: 'global' })
    : store.liveFacts({ forProject: input.projectId })
  const query = input.text.trim().toLowerCase()
  const terms = query === '' ? [] : tokenize(query)
  const scored = facts.map((fact) => {
    const haystack = `${fact.subject} ${fact.predicate} ${fact.value}`.toLowerCase()
    const termScore = terms.reduce((total, term) => (haystack.includes(term) ? total + 1 : total), 0)
    // F37 (docs/16 §12.357): normalized slot predicates are English
    // (`package_manager`) while the owner asks in Chinese ("包管理器"); a tiny
    // alias map keeps lexical recall from returning nothing for those slots.
    const aliases = PREDICATE_ALIASES[fact.predicate] ?? []
    const aliasScore = aliases.some((alias) => query.includes(alias)) ? 2 : 0
    return { fact, score: termScore + aliasScore }
  })
  return (terms.length === 0 ? scored : scored.filter((item) => item.score > 0))
    .sort((left, right) => right.score - left.score
      || right.fact.createdAt.localeCompare(left.fact.createdAt))
    .slice(0, limit)
    .map(({ fact }) => fact)
}

/** 管家一轮最多看几条事实（与宿主原先写死的 5 条一致）。 */
export const DESK_MEMORY_LIMIT = 5

/** 管家渲染需要的三个字段，与 orchestrator `MemoryReadPort` 结构同形。 */
export interface DeskMemoryView {
  text: string
  source: string
  at?: string
  /** Full agent-rag record id or local fact id when known (docs/36 MemoryAssembler). */
  recordId?: string
}

export interface DeskMemoryReadSearchOptions {
  /** Persistent turn ledger key, e.g. `msg:<gatewayMsgId>` (docs/36 §4.3). */
  ledgerKey?: string
}

/** 结构同形副本（AR32）：orchestrator 侧声明端口，这里只实现，不互相 import。 */
export interface DeskMemoryReadPort {
  search(
    query: string,
    projectId: string | null,
    options?: DeskMemoryReadSearchOptions,
  ): Promise<readonly DeskMemoryView[]> | readonly DeskMemoryView[]
}

/**
 * Slice S-BR（docs/23 §5.3）：⑥ 对管家（L2）的唯一只读开口。
 *
 * 一次轮次一次检索，排序与全局/项目隔离都由 `recallFacts` 决定；渲染成
 * `subject / predicate = value`、`kind:id8`、`YYYY-MM-DD`。端口只读——管家
 * 拿不到 `remember` / `propose`，写入仍走任务层 `memory_write`。
 */
export function createMemoryReadPort(store: MemoryStore): DeskMemoryReadPort {
  return {
    search(query, projectId) {
      const text = typeof query === 'string' ? query : ''
      return recallFacts(store, {
        text,
        projectId: projectId ?? null,
        limit: DESK_MEMORY_LIMIT,
      }).map((fact) => ({
        text: `${fact.subject} / ${fact.predicate} = ${fact.value}`,
        source: `${fact.kind}:${fact.id.slice(0, 8)}`,
        at: fact.createdAt.slice(0, 10),
        recordId: fact.id,
      }))
    },
  }
}

const SESSION_QUERY_FILLER_RE = /(?:之前|以前|上次|我们|咱们|敲定的|定好的|说过的|聊过的|提到过的|请问|帮我|告诉我|问一下|查一下|是每周|什么时候|来着|吗|呢|呀|吧|啊|的|了|是|我|你|有|什么|怎么|哪些|哪个|哪里|合适|行不行|要注意|可以|怎么安排)/g

/**
 * docs/35 Step 3: pull up to `limit` relevant historical session snippets as
 * episodic fallback when structured memory recall has room left.
 */
function sessionFallbackViews(
  store: MemoryStore | null | undefined,
  query: string,
  projectId: string | null,
  limit: number,
): DeskMemoryView[] {
  if (store == null || limit <= 0) return []
  const cleaned = query.replace(/[？?！!，,。；;：:、\s]+/g, ' ').trim()
  if (cleaned === '') return []

  const candidates: string[] = []
  const stripped = cleaned.replace(SESSION_QUERY_FILLER_RE, ' ').replace(/\s+/g, ' ').trim()
  for (const part of stripped.split(' ')) {
    if (part.length >= 2) candidates.push(part)
    if (part.length >= 4) {
      candidates.push(part.slice(0, 4))
      candidates.push(part.slice(-4))
    }
  }
  if (candidates.length === 0) candidates.push(cleaned)

  const out: DeskMemoryView[] = []
  const seen = new Set<string>()
  const normalizedQuery = query.trim()

  for (const term of [...new Set(candidates)].slice(0, 4)) {
    if (out.length >= limit) break
    let hits
    try {
      hits = searchSessions(store, {
        query: term,
        ...(projectId !== null ? { projectId } : {}),
        limit: limit + 2,
      })
    } catch {
      continue
    }
    for (const hit of hits) {
      if (out.length >= limit) break
      if (hit.role !== 'user') continue
      if (hit.snippet.trim() === normalizedQuery) continue
      if (seen.has(hit.locator)) continue
      seen.add(hit.locator)
      out.push({
        text: `[历史对话] ${hit.snippet}`,
        source: `session:${hit.sessionId.slice(0, 8)}`,
        at: hit.createdAt.slice(0, 10),
      })
    }
  }
  return out
}

/** Butler short view budget (docs/36 §4.2 / §10.2). */
export const BUTLER_MEMORY_MAX_CHARS = 800

/**
 * docs/35 M2 + Step 3: adapt the async `MemoryProvider` to the foreground read
 * port so `agent-rag` recall reaches the desk, with optional `session_turns`
 * episodic fallback when structured hits leave budget room.
 */
export function createProviderMemoryReadPort(
  provider: MemoryProvider,
  options: { timeoutMs?: number; sessionStore?: MemoryStore | null } = {},
): DeskMemoryReadPort {
  const timeoutMs = options.timeoutMs ?? 1_500
  const sessionStore = options.sessionStore ?? null
  return {
    async search(query, projectId) {
      const text = typeof query === 'string' ? query : ''
      if (text.trim() === '') return []
      const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error(`memory ${label} timed out after ${timeoutMs}ms`)), timeoutMs)
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      const recallViews = async (): Promise<DeskMemoryView[]> => {
        const recallOne = (pid: string | null) =>
          withTimeout(provider.recall({ text, projectId: pid, limit: DESK_MEMORY_LIMIT }), 'recall')
        let hits
        if (projectId) {
          const [projectHits, userHits] = await Promise.all([recallOne(projectId), recallOne(null)])
          const seen = new Set<string>()
          hits = []
          for (const hit of [...projectHits, ...userHits]) {
            if (seen.has(hit.id)) continue
            seen.add(hit.id)
            hits.push(hit)
          }
          hits = hits.slice(0, DESK_MEMORY_LIMIT)
        } else {
          hits = await recallOne(null)
        }
        return hits.map((hit) => ({
          text: `${hit.title} = ${hit.text}`,
          source: `${hit.kind}:${hit.id.slice(0, 8)}`,
          recordId: hit.id,
        }))
      }
      let views: DeskMemoryView[]
      if (typeof provider.assembleButler === 'function') {
        try {
          const assembled = await withTimeout(
            provider.assembleButler({
              query: text,
              projectId,
              maxChars: BUTLER_MEMORY_MAX_CHARS,
              maxRecords: DESK_MEMORY_LIMIT,
            }),
            'assembleButler',
          )
          views = assembled.slices.slice(0, DESK_MEMORY_LIMIT).map((slice) => ({
            text: `${slice.title} = ${slice.text}`,
            source: `${slice.kind}:${slice.recordId.slice(0, 8)}`,
            recordId: slice.recordId,
          }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // Keep availability when the service predates the endpoint; a timeout
          // must still surface as a timeout (AR13), not a second slow call.
          if (message.includes('timed out')) throw error
          views = await recallViews()
        }
      } else {
        views = await recallViews()
      }
      const room = Math.min(2, DESK_MEMORY_LIMIT - views.length)
      if (room > 0 && sessionStore !== null) {
        views.push(...sessionFallbackViews(sessionStore, text, projectId, room))
      }
      return views
    },
  }
}

/** Default backend: same facts, same write gate, no network. */
export function createLocalMemoryProvider(options: LocalMemoryProviderOptions): MemoryProvider {
  const { store } = options
  return {
    name: 'local',

    async context(input = {}) {
      const context = projectMemoryContext(store, { projectId: input.projectId ?? null })
      const omit = new Set(
        (input.omitRecordIds ?? [])
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      )
      const facts = omit.size === 0
        ? context.facts
        : context.facts.filter((fact) => !omit.has(fact.id))
      return renderMemoryFacts(facts, input.maxChars ?? DEFAULT_MEMORY_CHARS)
    },

    async recall(input) {
      return recallFacts(store, input).map((fact) => ({
        id: fact.id,
        scope: projectScopeOf(fact),
        kind: fact.kind,
        title: `${fact.subject}.${fact.predicate}`,
        text: fact.value,
      }))
    },

    async remember(input) {
      if (input.kind !== 'preference') {
        throw new MemoryError(
          'invalid-fact',
          'local provider stores preferences through this path; environment facts are written by mem_remember with probe evidence',
        )
      }
      const scope = input.scope === 'project' ? 'project' : 'global'
      const at = new Date()
      const prepared = prepareFact({
        subject: input.title,
        predicate: input.kind,
        value: input.text,
        kind: input.kind as FactKind,
        source: 'user-confirmed',
        scope,
        ...input.projectId === null || input.projectId === undefined
          ? {}
          : { projectId: input.projectId },
        ...input.confidence === undefined ? {} : { confidence: input.confidence },
        ...input.tags === undefined ? {} : { tags: input.tags },
        evidence: null,
      }, at)
      const gate = await gateFact(prepared.fact, {
        ...options.probe === undefined ? {} : { probe: options.probe },
        ...options.predicates === undefined ? {} : { predicates: options.predicates },
      })
      if (gate.decision === 'reject') {
        return { written: false, recordId: null, reason: gate.reason }
      }
      const stored = store.insertFact({
        ...prepared.fact,
        evidence: prepared.fact.evidence === null
          ? null
          : { ...prepared.fact.evidence, verification: gate.verification },
      })
      for (const oldId of input.supersedes ?? []) {
        const target = store.getFact(oldId)
        if (target !== null && target.supersededBy === null) store.supersedeFact(target.id, stored.id)
      }
      return { written: true, recordId: stored.id, reason: gate.reason }
    },

    async feedback() {
      return { accepted: 0, reason: 'local provider has no recall scoring' }
    },

    async health() {
      return {
        provider: 'local',
        ok: true,
        reason: 'local fact cards are served from ops.sqlite',
        degraded: false,
      }
    },

    async listForgotten() {
      return { supported: false, items: [], reason: 'local provider has no recycle bin; requires agent-rag' }
    },

    async restore() {
      return { supported: false, restored: [], reason: 'local provider has no recycle bin; requires agent-rag' }
    },

    async expire() {
      return { supported: false, forgotten: [], reason: 'local provider has no TTL archive; requires agent-rag' }
    },

    async compact() {
      return {
        supported: false,
        summary: '',
        total: 0,
        kept: 0,
        dropped: 0,
        applied: false,
        supersededIds: [],
        reason: 'local provider has no fact compaction; requires agent-rag',
      }
    },

    async forget() {
      return {
        supported: false,
        deleted: 0,
        reason: 'local provider has no hard forget; requires agent-rag',
      }
    },
  }
}

export interface CreateMemoryProviderOptions {
  store: MemoryStore
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  probe?: FactProbe
  predicates?: readonly string[]
}

/**
 * Factory used by the plugin and the composition root. Agent-rag is imported
 * lazily so a local deployment never loads the HTTP client path.
 */
export function createMemoryProvider(options: CreateMemoryProviderOptions): MemoryProvider {
  const config = readMemoryProviderConfig(options.env ?? process.env)
  if (config.provider === 'local') {
    return createLocalMemoryProvider({
      store: options.store,
      ...options.probe === undefined ? {} : { probe: options.probe },
      ...options.predicates === undefined ? {} : { predicates: options.predicates },
    })
  }
  if (config.agentRag === null) {
    throw new Error('agent-rag provider config is missing')
  }
  const agentRag = config.agentRag
  const fetchImpl = options.fetchImpl ?? fetch
  const resolveProjectId = async (projectId: string): Promise<string> => {
    const project = options.store.getProject(projectId)
    if (project === null) return projectId
    try {
      const response = await fetchImpl(`${agentRag.url}/v1/projects/resolve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${agentRag.token}`,
        },
        body: JSON.stringify({
          ownerId: agentRag.owner,
          localPath: project.rootPath,
          name: project.name,
        }),
        signal: AbortSignal.timeout(agentRag.timeoutMs),
      })
      if (!response.ok) return projectId
      const payload = (await response.json()) as {
        project?: { projectId?: unknown }
      }
      const resolved = payload.project?.projectId
      return typeof resolved === 'string' && resolved !== '' ? resolved : projectId
    } catch {
      return projectId
    }
  }
  return createAgentRagProvider(agentRag, fetchImpl, { resolveProjectId })
}
