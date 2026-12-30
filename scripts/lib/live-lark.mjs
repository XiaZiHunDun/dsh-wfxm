/**
 * Shared live-channel helpers for Feishu dialogue suites.
 *
 * `scripts/l3-live.mjs`, `scripts/fixtures/pmem-feishu-p2p.mjs` and
 * `scripts/dialog-live.mjs` all send as the owner through `lark-cli` and then
 * poll the production `ops.sqlite`. Keep the send/poll plumbing here instead of
 * copying it into each scenario runner.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { parseSendOutput } from '../l3-live-lib.mjs'

const LARK_BIN_DIR = '/home/ailearn/.trae-cn/plugins/trae-remote-official/lark/1.0.10/bin'

/** Normalize HOME/PATH for lark-cli and drop Trae's LD_LIBRARY_PATH. */
export function prepareLarkEnv(env = process.env) {
  const out = { ...env }
  delete out.LD_LIBRARY_PATH
  if (!out.HOME || out.HOME.trim() === '') out.HOME = homedir()
  if (existsSync(LARK_BIN_DIR) && !(out.PATH ?? '').split(':').includes(LARK_BIN_DIR)) {
    out.PATH = `${LARK_BIN_DIR}:${out.PATH ?? ''}`
  }
  return out
}

/**
 * Send one owner text message via `lark-cli` and return `{ ok, messageId }`.
 * Errors never throw: callers decide whether a failed send is fatal.
 */
export function sendLarkText({ chatId, text, env, as = 'user', timeoutMs = 45_000 }) {
  if (typeof chatId !== 'string' || chatId === '') {
    return { ok: false, error: 'chatId is required' }
  }
  try {
    const stdout = execFileSync('lark-cli', [
      'im', '+messages-send',
      '--as', as,
      '--chat-id', chatId,
      '--text', text,
      '--format', 'json',
    ], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: prepareLarkEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return parseSendOutput(stdout)
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    const parsed = parseSendOutput(stdout)
    if (parsed.ok) return parsed
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function waitFor(fn, { timeoutMs = 30_000, intervalMs = 500, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value !== null && value !== undefined && value !== false) return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`timeout waiting for ${label}`)
}
