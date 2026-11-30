/**
 * Cross-assistant recall at task start (docs/15 §十七): the executor asks
 * agent-rag for an injectable memory block and appends it to the prompt as
 * reference. This is deterministic, like task reporting — no model tool call.
 *
 * Failure is non-fatal: agent-rag downtime must not stop the task.
 */

import { readFileSync } from 'node:fs'
import type { ExecutorTaskRef } from './executor.js'

export interface AgentRagMemoryConfig {
  /** Base URL without a trailing slash, e.g. `http://127.0.0.1:8787`. */
  url: string
  token: string
  owner: string
  /** Character budget for the injected block; default 2500 (core minimum 200). */
  maxChars: number
  /** Whole-request timeout; recall is best-effort. */
  timeoutMs: number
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

export function readAgentRagMemoryConfig(
  env: NodeJS.ProcessEnv = process.env,
): AgentRagMemoryConfig | null {
  const url = env.DSH_WFXM_AGENT_RAG_URL?.trim()
  const token = env.DSH_WFXM_AGENT_RAG_TOKEN?.trim()
    || readTokenFile(env.DSH_WFXM_AGENT_RAG_TOKEN_FILE?.trim())
  const owner = env.DSH_WFXM_AGENT_RAG_OWNER?.trim()
  if (!url || !token || !owner) return null
  const rawChars = Number(env.DSH_WFXM_AGENT_RAG_MEMORY_CHARS ?? '')
  const maxChars = Number.isInteger(rawChars) && rawChars >= 200 ? rawChars : 2500
  const rawTimeout = Number(env.DSH_WFXM_AGENT_RAG_MEMORY_TIMEOUT_MS ?? '')
  const timeoutMs = Number.isInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : 3_000
  return { url: url.replace(/\/+$/, ''), token, owner, maxChars, timeoutMs }
}

/**
 * Build the per-task provider. Returns null when the block is empty so the
 * prompt omits the memory zone entirely.
 */
export function createAgentRagMemoryContext(
  config: AgentRagMemoryConfig,
  fetchImpl: typeof fetch = fetch,
): (task: ExecutorTaskRef) => Promise<string | null> {
  return async (task) => {
    const goal = task.intent?.trim() ?? ''
    if (goal === '') return null
    const response = await fetchImpl(`${config.url}/v1/context`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify({
        ownerId: config.owner,
        goal,
        maxChars: config.maxChars,
        ...(task.projectId === null || task.projectId === undefined
          ? {}
          : { projectId: task.projectId }),
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`agent-rag context failed: HTTP ${response.status}`)
    }
    const payload = (await response.json()) as { text?: unknown }
    return typeof payload.text === 'string' && payload.text.trim() !== ''
      ? payload.text.trim()
      : null
  }
}
