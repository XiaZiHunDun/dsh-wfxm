/**
 * Cross-assistant task reporting (docs/15 §十七): a terminal task is queued in
 * `agent_rag_outbox` inside the same transaction that writes its receipt, then
 * this flusher posts it to agent-rag. No model tool call is involved, so a task
 * cannot "forget" to report; agent-rag downtime only delays delivery.
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import type { TaskStore } from './store.js'

const runFile = promisify(execFile)

export interface AgentRagReportConfig {
  /** Base URL without a trailing slash, e.g. `http://127.0.0.1:8787`. */
  url: string
  token: string
  owner: string
  client: string
  /** Optional fallback repo root for serial-isolation tasks. */
  workspaceRoot: string | null
}

/** Credentials never live in `/etc/dsh-wfxm/env`; only the file path does. */
function readTokenFile(path: string | undefined): string | undefined {
  if (!path) return undefined
  try {
    return readFileSync(path, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

export function readAgentRagReportConfig(
  env: NodeJS.ProcessEnv = process.env,
): AgentRagReportConfig | null {
  const url = env.DSH_WFXM_AGENT_RAG_URL?.trim()
  const token = env.DSH_WFXM_AGENT_RAG_TOKEN?.trim()
    || readTokenFile(env.DSH_WFXM_AGENT_RAG_TOKEN_FILE?.trim())
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim()
  if (!url || !token || !owner) return null
  return {
    url: url.replace(/\/+$/, ''),
    token,
    owner,
    client: env.DSH_WFXM_AGENT_RAG_CLIENT?.trim() || 'dsh-wfxm',
    workspaceRoot: env.DSH_WFXM_WORKSPACE?.trim() || null,
  }
}

interface QueuedAssertion {
  kind: string
  status: string
}

interface QueuedReport {
  taskId: string
  intent: string
  status: string
  summary: string
  projectId: string | null
  branch: string | null
  baseCommit: string | null
  worktreePath: string | null
  finishedAt: string
  assertions: QueuedAssertion[]
}

interface Logger {
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
}

export interface AgentRagReporterDeps {
  store: TaskStore
  config: AgentRagReportConfig
  logger?: Logger
  fetchImpl?: typeof fetch
  now?: () => Date
  /** Injected in tests; resolves changed files without touching git. */
  diffFiles?: (repo: string, baseCommit: string, branch: string) => Promise<string[]>
  intervalMs?: number
  batchSize?: number
}

export interface AgentRagReporter {
  flush(): Promise<{ delivered: number; retried: number; skipped: number }>
  start(): () => void
}

const MAX_BACKOFF_MS = 300_000
const FETCH_TIMEOUT_MS = 5_000
const MAX_CHANGED_FILES = 50

/** dsh terminal status → agent-rag task status (projectors/task-result.ts). */
export function toAgentRagStatus(status: string): 'completed' | 'failed' | 'partial' {
  if (status === 'succeeded') return 'completed'
  if (status === 'failed') return 'failed'
  return 'partial'
}

export function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** Math.min(Math.max(attempts - 1, 0), 6))
}

async function gitChangedFiles(repo: string, baseCommit: string, branch: string): Promise<string[]> {
  const { stdout } = await runFile(
    'git',
    ['-C', repo, 'diff', '--name-only', `${baseCommit}..${branch}`],
    { timeout: 5_000, maxBuffer: 1024 * 1024 },
  )
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, MAX_CHANGED_FILES)
}

function parseReport(json: string): QueuedReport | null {
  try {
    const value = JSON.parse(json) as Partial<QueuedReport>
    if (typeof value.taskId !== 'string' || typeof value.intent !== 'string') return null
    if (typeof value.status !== 'string' || typeof value.summary !== 'string') return null
    return {
      taskId: value.taskId,
      intent: value.intent,
      status: value.status,
      summary: value.summary,
      projectId: typeof value.projectId === 'string' ? value.projectId : null,
      branch: typeof value.branch === 'string' ? value.branch : null,
      baseCommit: typeof value.baseCommit === 'string' ? value.baseCommit : null,
      worktreePath: typeof value.worktreePath === 'string' ? value.worktreePath : null,
      finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : new Date().toISOString(),
      assertions: Array.isArray(value.assertions)
        ? value.assertions.filter(
            (item): item is QueuedAssertion =>
              typeof item === 'object' && item !== null &&
              typeof (item as QueuedAssertion).kind === 'string' &&
              typeof (item as QueuedAssertion).status === 'string',
          )
        : [],
    }
  } catch {
    return null
  }
}

export function createAgentRagReporter(deps: AgentRagReporterDeps): AgentRagReporter {
  const { store, config } = deps
  const logger = deps.logger
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => new Date())
  const diffFiles = deps.diffFiles ?? gitChangedFiles
  const batchSize = deps.batchSize ?? 20
  const intervalMs = deps.intervalMs ?? 30_000

  async function report(row: { id: string; payloadJson: string; attempts: number }): Promise<'delivered' | 'retried' | 'skipped'> {
    const payload = parseReport(row.payloadJson)
    if (payload === null) {
      store.markAgentRagReportDelivered(row.id, now())
      return 'skipped'
    }
    const repo = payload.worktreePath ?? store.projectRoot(payload.projectId) ?? config.workspaceRoot
    const body: Record<string, unknown> = {
      ownerId: config.owner,
      taskId: payload.taskId,
      goal: payload.intent,
      summary: payload.summary,
      status: toAgentRagStatus(payload.status),
      client: config.client,
      occurredAt: payload.finishedAt,
    }
    if (repo !== null) body['project'] = { localPath: repo }
    if (repo !== null && payload.branch && payload.baseCommit) {
      try {
        const files = await diffFiles(repo, payload.baseCommit, payload.branch)
        if (files.length > 0) body['changedFiles'] = files
      } catch (error) {
        logger?.warn?.('[tasks] agent-rag changedFiles diff failed', error)
      }
    }
    if (payload.assertions.length > 0) {
      body['tests'] = {
        command: 'dsh-wfxm assertions',
        passed: payload.assertions.every((item) => item.status !== 'fail'),
        summary: payload.assertions.map((item) => `${item.kind}:${item.status}`).join(', '),
      }
    }

    try {
      const response = await fetchImpl(`${config.url}/v1/tasks/report`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`HTTP ${response.status}${text === '' ? '' : `: ${text.slice(0, 200)}`}`)
      }
      store.markAgentRagReportDelivered(row.id, now())
      return 'delivered'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const next = new Date(now().getTime() + backoffMs(row.attempts + 1)).toISOString()
      store.retryAgentRagReport({ id: row.id, error: message, nextAttemptAt: next })
      logger?.warn?.(`[tasks] agent-rag report retry in ${backoffMs(row.attempts + 1)}ms: ${message}`)
      return 'retried'
    }
  }

  async function flush(): Promise<{ delivered: number; retried: number; skipped: number }> {
    const rows = store.pendingAgentRagReports({ now: now(), limit: batchSize })
    const result = { delivered: 0, retried: 0, skipped: 0 }
    for (const row of rows) {
      const outcome = await report(row)
      result[outcome] += 1
    }
    if (result.delivered > 0) {
      logger?.info?.(`[tasks] agent-rag reports delivered: ${result.delivered}`)
    }
    return result
  }

  function start(): () => void {
    const timer = setInterval(() => {
      void flush().catch((error: unknown) => logger?.warn?.('[tasks] agent-rag flush failed', error))
    }, intervalMs)
    timer.unref?.()
    void flush().catch((error: unknown) => logger?.warn?.('[tasks] agent-rag flush failed', error))
    return () => clearInterval(timer)
  }

  return { flush, start }
}
