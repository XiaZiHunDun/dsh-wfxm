/**
 * Local IM send ledger (S-AX, docs/16 §12.216).
 *
 * `im_sent` needs a read-only, deterministic proof that *this task* actually
 * sent a message. The Feishu read API cannot serve that cheaply (no chat list
 * scope, and `message.list` needs a container id the verifier does not have),
 * so `im_send` appends one JSONL row per successful send — after Feishu
 * returned a `message_id` — and the Verifier only counts rows for the task id
 * carrying the send.
 *
 * The ledger is a local record, not an authority: a missing or unreadable file
 * makes `im_sent` `fail`/`skipped`, never "maybe sent".
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { ImReceiveIdType } from './send.js'

export const IM_LEDGER_FILE = 'im-sends.jsonl'

/**
 * `DSH_WFXM_IM_LEDGER` wins, then the service data dir (serve exports it into
 * the task child), then the dsh home — the same order the audit store uses.
 */
export function imLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_WFXM_IM_LEDGER?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const dataDir = env.DSH_WFXM_DATA_DIR?.trim()
  if (dataDir !== undefined && dataDir !== '') return join(dataDir, IM_LEDGER_FILE)
  const dshHome = env.DSH_HOME?.trim()
  return join(dshHome !== undefined && dshHome !== '' ? dshHome : join(homedir(), '.dsh'), IM_LEDGER_FILE)
}

export interface ImSendLedgerEntry {
  /** Task that carried the send; the Verifier matches on it. */
  taskId: string
  receiveId: string
  receiveIdType: ImReceiveIdType
  messageId: string
  uuid: string
  /** ISO timestamp, written by the sender. */
  sentAt: string
}

/** Append one row; the caller decides whether a write failure is fatal (it is not). */
export function recordImSend(entry: ImSendLedgerEntry, path = imLedgerPath()): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/**
 * Count ledger rows for one task. A missing file is 0 (nothing was sent);
 * an unreadable file throws so the adapter can report `skipped`, not `pass`.
 */
export function countImSends(input: { path?: string; taskId: string }): number {
  const path = input.path ?? imLedgerPath()
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  let count = 0
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const parsed = row as { taskId?: unknown } | null
    if (parsed !== null && typeof parsed === 'object' && parsed.taskId === input.taskId) count += 1
  }
  return count
}
