#!/usr/bin/env node
/**
 * docs/25 H-2 / H-3: attachment TTL + quota sweep, and text attachment indexing.
 *
 * Run: node scripts/verify-attachments.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applySweep,
  indexAttachments,
  planSweep,
} from './attachments.mjs'
import { createMemoryStore, searchSessions } from '../plugins/knowledge/lib/index.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'attachments-'))
const now = new Date('2026-12-02T00:00:00.000Z').getTime()

function messageDir(name, bytes, mtime) {
  const dir = join(root, 'attachments', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'payload.txt'), 'x'.repeat(bytes))
  const seconds = mtime / 1000
  utimesSync(dir, seconds, seconds)
  utimesSync(join(dir, 'payload.txt'), seconds, seconds)
  return dir
}

const oldDir = messageDir('old-msg', 10, now - 40 * 86_400_000)
const newDir = messageDir('new-msg', 10, now - 1 * 86_400_000)

check('H2: a message directory older than the TTL is selected for removal', () => {
  const plan = planSweep(join(root, 'attachments'), { days: 30, maxBytes: 1_000_000, now })
  return plan.remove.length === 1
    && plan.remove[0].path === oldDir
    && plan.remove[0].reason === 'expired'
})
check('H2: a fresh directory is kept', () => {
  const plan = planSweep(join(root, 'attachments'), { days: 30, maxBytes: 1_000_000, now })
  return !plan.remove.some((entry) => entry.path === newDir)
})
check('H2: --apply removes the directory and writes an audit line', () => {
  const audit = join(root, 'attachments-cleanup.log')
  const plan = planSweep(join(root, 'attachments'), { days: 30, maxBytes: 1_000_000, now })
  const removed = applySweep(join(root, 'attachments'), plan.remove, { logPath: audit, now })
  const line = JSON.parse(readFileSync(audit, 'utf8').trim())
  return removed.length === 1
    && !existsSync(oldDir)
    && existsSync(newDir)
    && line.reason === 'expired'
    && line.path === oldDir
})
check('H2: over-quota sweeps the oldest directory even when fresh', () => {
  const quotaRoot = join(root, 'quota')
  mkdirSync(join(quotaRoot, 'a'), { recursive: true })
  mkdirSync(join(quotaRoot, 'b'), { recursive: true })
  writeFileSync(join(quotaRoot, 'a', 'f'), 'x'.repeat(600))
  writeFileSync(join(quotaRoot, 'b', 'f'), 'x'.repeat(600))
  for (const [name, mtime] of [['a', now - 2_000], ['b', now - 1_000]]) {
    utimesSync(join(quotaRoot, name), mtime / 1000, mtime / 1000)
    utimesSync(join(quotaRoot, name, 'f'), mtime / 1000, mtime / 1000)
  }
  const plan = planSweep(quotaRoot, { days: 365, maxBytes: 700, now })
  return plan.remove.length === 1
    && plan.remove[0].path === join(quotaRoot, 'a')
    && plan.remove[0].reason === 'quota'
})

check('H3: text attachments are indexed and searchable; binary is skipped', () => {
  const dir = join(root, 'attachments', 'msg-1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'note.txt'), 'unique-attachment-token 附件正文')
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x61, 0x00, 0x62]))
  const db = join(root, 'ops.sqlite')
  const store = createMemoryStore(db)
  try {
    const written = indexAttachments({ dir: join(root, 'attachments'), store })
    const hits = searchSessions(store, { query: 'unique-attachment-token' })
    return written === 2
      && hits.length === 1
      && hits[0].sessionId === 'attachment:msg-1'
      && hits[0].locator === 'attachment:msg-1/note.txt/system'
  } finally {
    store.close()
  }
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
