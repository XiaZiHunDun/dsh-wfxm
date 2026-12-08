#!/usr/bin/env node
/**
 * docs/25 H-2 / H-3: attachment lifecycle and retrieval.
 *
 *   node scripts/attachments.mjs sweep [--days=30] [--max-bytes=5368709120] [--apply]
 *   node scripts/attachments.mjs index [--db=<ops.sqlite>] [--dir=<attachments>]
 *
 * `sweep` defaults to a dry run; `--apply` removes expired / over-quota message
 * directories and appends one JSON line per removal to `<dataDir>/attachments-cleanup.log`.
 * `index` puts text attachments into the same FTS5 index as session turns, so
 * `session_search` can recall them (binary files are skipped).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defaultDataDir } from './lib/paths.mjs'

export const DEFAULT_RETENTION_DAYS = 30
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024
export const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.log', '.json', '.csv', '.yaml', '.yml'])
export const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024

function dataDirOf(env = process.env) {
  return defaultDataDir({ env })
}

export function attachmentsDirOf(env = process.env) {
  return env.DSH_WFXM_ATTACHMENT_DIR?.trim() || join(dataDirOf(env), 'attachments')
}

export function opsDbOf(env = process.env) {
  return env.DSH_WFXM_DB?.trim() || join(dataDirOf(env), 'ops.sqlite')
}

function dirSize(dir) {
  let total = 0
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = dirSize(path)
      total += nested.total
      newest = Math.max(newest, nested.newest)
    } else if (entry.isFile()) {
      const stat = statSync(path)
      total += stat.size
      newest = Math.max(newest, stat.mtimeMs)
    }
  }
  return { total, newest }
}

/**
 * Decide which message directories to remove. Oldest first: expired by age,
 * then enough oldest directories to get the total back under quota.
 */
export function planSweep(root, options = {}) {
  const days = options.days ?? DEFAULT_RETENTION_DAYS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const now = options.now ?? Date.now()
  const cutoff = now - days * 86_400_000
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const path = join(root, entry.name)
        const { total, newest } = dirSize(path)
        return { name: entry.name, path, bytes: total, newest }
      })
  } catch {
    return { entries: [], remove: [], totalBytes: 0, reason: 'missing' }
  }
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
  const remove = new Set()
  const selected = []
  for (const entry of entries) {
    if (entry.newest < cutoff) {
      remove.add(entry.path)
      selected.push({ ...entry, reason: 'expired' })
    }
  }
  let remaining = entries.filter((entry) => !remove.has(entry.path)).reduce((sum, entry) => sum + entry.bytes, 0)
  for (const entry of [...entries].sort((a, b) => a.newest - b.newest)) {
    if (remaining <= maxBytes) break
    if (remove.has(entry.path)) continue
    remove.add(entry.path)
    selected.push({ ...entry, reason: 'quota' })
    remaining -= entry.bytes
  }
  return { entries, remove: selected, totalBytes, reason: null }
}

export function applySweep(root, remove, options = {}) {
  const logPath = options.logPath ?? join(dirname(root), 'attachments-cleanup.log')
  const removed = []
  for (const entry of remove) {
    try {
      rmSync(entry.path, { recursive: true, force: true })
      removed.push(entry)
      appendFileSync(logPath, `${JSON.stringify({
        at: new Date(options.now ?? Date.now()).toISOString(),
        path: entry.path,
        bytes: entry.bytes,
        reason: entry.reason,
      })}\n`)
    } catch {
      // A busy file is retried on the next sweep; never fail the whole run.
    }
  }
  return removed
}

function isTextFile(path) {
  const lower = path.toLowerCase()
  return [...TEXT_EXTENSIONS].some((extension) => lower.endsWith(extension))
}

/**
 * Index text attachments into `session_turns` (content-addressed by message
 * directory + relative path). Returns the number of turns written.
 */
export function indexAttachments({ dir, store, now = new Date() }) {
  let written = 0
  let messageDirs = []
  try {
    messageDirs = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return 0
  }
  for (const message of messageDirs) {
    const messageDir = join(dir, message.name)
    let files = []
    try {
      files = readdirSync(messageDir, { withFileTypes: true }).filter((entry) => entry.isFile())
    } catch {
      continue
    }
    for (const file of files) {
      const path = join(messageDir, file.name)
      if (!isTextFile(path)) continue
      const stat = statSync(path)
      if (stat.size > MAX_INDEX_FILE_BYTES) continue
      let text = ''
      try {
        const buffer = readFileSync(path)
        if (buffer.subarray(0, 8192).includes(0)) continue // binary disguised as text
        text = buffer.toString('utf8')
      } catch {
        continue
      }
      if (text.trim() === '') continue
      if (store.indexSessionTurn({
        sessionId: `attachment:${message.name}`,
        turnId: `${file.name}`,
        role: 'system',
        text,
        projectId: null,
        createdAt: new Date(stat.mtimeMs).toISOString(),
      })) written += 1
    }
  }
  return written
}

function parseArgs(argv) {
  const options = {}
  for (const arg of argv) {
    const match = arg.match(/^--([a-z-]+)(?:=(.*))?$/)
    if (match === null) continue
    options[match[1]] = match[2] ?? true
  }
  return options
}

async function main(argv) {
  const [command = 'sweep', ...rest] = argv
  const options = parseArgs(rest)
  const env = process.env
  if (command === 'sweep') {
    const root = typeof options.dir === 'string' ? resolve(options.dir) : attachmentsDirOf(env)
    const plan = planSweep(root, {
      days: Number(options.days ?? DEFAULT_RETENTION_DAYS),
      maxBytes: Number(options['max-bytes'] ?? DEFAULT_MAX_BYTES),
    })
    if (options.apply === true) applySweep(root, plan.remove, { logPath: join(dirname(root), 'attachments-cleanup.log') })
    console.log(JSON.stringify({
      root,
      apply: options.apply === true,
      totalBytes: plan.totalBytes,
      remove: plan.remove.map((entry) => ({ path: entry.path, bytes: entry.bytes, reason: entry.reason })),
    }, null, 2))
    return
  }
  if (command === 'index') {
    const dir = typeof options.dir === 'string' ? resolve(options.dir) : attachmentsDirOf(env)
    const db = typeof options.db === 'string' ? resolve(options.db) : opsDbOf(env)
    if (!existsSync(db)) {
      console.error(`no database at ${db}`)
      process.exit(1)
    }
    const { createMemoryStore } = await import('../plugins/knowledge/lib/index.js')
    const store = createMemoryStore(db)
    try {
      console.log(JSON.stringify({ dir, db, indexed: indexAttachments({ dir, store }) }, null, 2))
    } finally {
      store.close()
    }
    return
  }
  console.error(`unknown command: ${command}`)
  process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
