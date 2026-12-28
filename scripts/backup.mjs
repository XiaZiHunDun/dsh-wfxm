/**
 * Backup (docs/16 §七): one consistent restore point = `VACUUM INTO` snapshot of
 * ops.sqlite + memory/snapshots/outbox/media files + config, tarred under a single tag,
 * with a sha256 sidecar and a row-count manifest the restore drill can compare.
 *
 *   node scripts/backup.mjs [--data-dir <dataDir>] [--out <backupDir>]
 *                           [--config-dir /etc/dsh-wfxm] [--agent-rag-data-dir <dir>]
 *                           [--restic-repo <repo>] [--keep 7] [--no-prune]
 *
 * restic is optional: configured → real `restic backup` with the same tag;
 * absent → clear "skipped", never a silent success.
 *
 * Retention (docs/16 §七): after a successful run only the newest `keep`
 * `dsh-wfxm-<tag>.tar.gz` archives (and their .sha256 sidecars) are kept.
 * `--keep 0` / `--no-prune` disables pruning; nothing that does not match the
 * archive naming pattern is ever removed.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { defaultBackupDir, defaultDataDir, isReleaseCheckout } from './lib/paths.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const dataDir = resolve(option('data-dir', defaultDataDir({
  release: isReleaseCheckout(repoRoot),
  repoRoot,
  env: process.env,
})))
const outDir = resolve(option('out', defaultBackupDir({
  release: isReleaseCheckout(repoRoot),
  repoRoot,
  env: process.env,
})))

/**
 * Rootless deployments keep config under `~/.config/dsh-wfxm`; the legacy
 * `/etc/dsh-wfxm` may exist but be unreadable. Prefer the user dir, and only
 * fall back to `/etc` when it is actually readable.
 */
function defaultConfigDir() {
  const explicit = process.env.DSH_WFXM_CONFIG_DIR
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const user = join(homedir(), '.config', 'dsh-wfxm')
  if (existsSync(user)) return user
  if (existsSync('/etc/dsh-wfxm')) {
    try {
      readdirSync('/etc/dsh-wfxm')
      return '/etc/dsh-wfxm'
    } catch {
      return null
    }
  }
  return null
}

const configDir = option('config-dir', defaultConfigDir())

function readServeEnvValue(configRoot, key) {
  if (configRoot === null) return null
  const envFile = join(configRoot, 'serve.env')
  if (!existsSync(envFile)) return null
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    if (trimmed.slice(0, eq).trim() !== key) continue
    let value = trimmed.slice(eq + 1).trim()
    if (value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    return value === '' ? null : value
  }
  return null
}

let agentRagDataDir = option(
  'agent-rag-data-dir',
  process.env.DSH_WFXM_AGENT_RAG_DATA_DIR ?? null,
)
if (agentRagDataDir === null) {
  agentRagDataDir = readServeEnvValue(configDir, 'DSH_WFXM_AGENT_RAG_DATA_DIR')
}
const resticRepo = option('restic-repo', process.env.DSH_WFXM_RESTIC_REPO ?? null)
const keepRaw = option('keep', process.env.DSH_WFXM_BACKUP_KEEP ?? '7')
const noPrune = args.includes('--no-prune')
const jsonOutput = args.includes('--json')
const dbPath = join(dataDir, 'ops.sqlite')
const COUNTED = ['projects', 'memory_facts', 'tasks', 'task_events', 'grants', 'approvals', 'outbox', 'inbox']

function fail(message) {
  console.error(`backup: ${message}`)
  process.exit(1)
}

if (!/^\d+$/.test(String(keepRaw).trim())) fail(`invalid --keep/DSH_WFXM_BACKUP_KEEP: ${keepRaw} (expected an integer >= 0)`)
const keep = Number(keepRaw)
if (!Number.isSafeInteger(keep)) fail(`invalid --keep/DSH_WFXM_BACKUP_KEEP: ${keepRaw} (expected an integer >= 0)`)

if (!existsSync(dbPath)) fail(`no database at ${dbPath} (is this the data dir?)`)

const ARCHIVE = /^dsh-wfxm-\d{8}T\d{6}Z\.tar\.gz$/

function prune(dir, limit) {
  const names = readdirSync(dir)
    .filter((name) => ARCHIVE.test(name))
    .sort()
    .reverse()
  if (limit === 0) return { kept: names.length, removed: 0 }
  const stale = names.slice(limit)
  for (const name of stale) {
    rmSync(join(dir, name), { force: true })
    rmSync(join(dir, `${name}.sha256`), { force: true })
  }
  return { kept: names.length - stale.length, removed: stale.length }
}

const tag = `dsh-wfxm-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, 'Z')}`
const staging = mkdtempSync(join(tmpdir(), 'wfxm-backup-'))

try {
  // 1. SQLite consistency snapshot, not a file copy: WAL is folded in.
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const escaped = join(staging, 'ops.sqlite').replaceAll("'", "''")
    db.exec(`VACUUM INTO '${escaped}'`)
    const counts = {}
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    )
    for (const table of COUNTED) {
      if (tables.has(table)) counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
    }
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check
    if (integrity !== 'ok') fail(`source database integrity_check = ${integrity}`)

    // 2. Data directories the DB references (docs/16 §七: same tag, one point).
    const components = ['ops.sqlite']
    for (const dir of ['memory', 'snapshots', 'outbox-files', 'media']) {
      const from = join(dataDir, dir)
      if (!existsSync(from)) continue
      cpSync(from, join(staging, dir), { recursive: true, dereference: false })
      components.push(dir)
    }
    if (configDir !== null && existsSync(configDir)) {
      cpSync(configDir, join(staging, 'config'), { recursive: true, dereference: false })
      components.push('config')
    }
    if (agentRagDataDir !== null && existsSync(agentRagDataDir)) {
      const ragOut = join(staging, 'agent-rag-data')
      mkdirSync(ragOut, { recursive: true })
      const ragSqlite = join(agentRagDataDir, 'memory.sqlite')
      if (existsSync(ragSqlite)) {
        // Same rule as ops.sqlite: a standalone VACUUM INTO snapshot folds WAL in.
        // Never copy memory.sqlite + -wal + -shm hot (not atomic under live writes).
        const ragDb = new DatabaseSync(ragSqlite, { readOnly: true })
        try {
          const escaped = join(ragOut, 'memory.sqlite').replaceAll("'", "''")
          ragDb.exec(`VACUUM INTO '${escaped}'`)
          const integrity = ragDb.prepare('PRAGMA integrity_check').get().integrity_check
          if (integrity !== 'ok') fail(`agent-rag memory.sqlite integrity_check = ${integrity}`)
        } finally {
          ragDb.close()
        }
      }
      for (const entry of readdirSync(agentRagDataDir)) {
        if (entry === 'memory.sqlite' || entry === 'memory.sqlite-wal' || entry === 'memory.sqlite-shm') continue
        cpSync(join(agentRagDataDir, entry), join(ragOut, entry), { recursive: true, dereference: false })
      }
      components.push('agent-rag-data')
    }

    // 3. Manifest: what restore-drill compares against.
    writeFileSync(
      join(staging, 'manifest.json'),
      `${JSON.stringify(
        {
          tag,
          createdAt: new Date().toISOString(),
          source: {
            dataDir,
            dbPath,
            ...agentRagDataDir === null ? {} : { agentRagDataDir },
          },
          counts,
          components,
          node: process.version,
        },
        null,
        2,
      )}\n`,
    )
  } finally {
    db.close()
  }

  mkdirSync(outDir, { recursive: true })
  const archive = join(outDir, `${tag}.tar.gz`)
  execFileSync('tar', ['-czf', archive, '-C', staging, '.'], { stdio: 'pipe' })
  // The archive contains credentials/config; never leave it group/world-readable.
  chmodSync(archive, 0o600)
  const hash = createHash('sha256').update(readFileSync(archive)).digest('hex')
  writeFileSync(`${archive}.sha256`, `${hash}  ${basename(archive)}\n`)
  chmodSync(`${archive}.sha256`, 0o600)
  const size = statSync(archive).size

  // 4. Off-site copy is a separate, explicit step; never claim it silently.
  if (resticRepo !== null) {
    execFileSync('restic', ['-r', resticRepo, 'backup', '--tag', tag, staging], { stdio: 'inherit' })
    console.log(`restic: tagged ${tag} in ${resticRepo}`)
  } else if (jsonOutput) {
    console.error('restic: skipped (no --restic-repo / DSH_WFXM_RESTIC_REPO)')
  } else {
    console.log('restic: skipped (no --restic-repo / DSH_WFXM_RESTIC_REPO)')
  }

  const counts = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8')).counts
  if (jsonOutput) {
    // Machine mode: all human progress goes to stderr; stdout is one JSON document.
    console.error(`backup: ${archive} (${size} bytes, sha256 ${hash.slice(0, 16)}…)`)
  } else {
    console.log(`backup: ${archive} (${size} bytes, sha256 ${hash.slice(0, 16)}…)`)
    console.log(`manifest: ${JSON.stringify(counts)}`)
  }

  let pruning = { skipped: true, kept: null, removed: 0 }
  if (noPrune) {
    if (!jsonOutput) console.log('prune: skipped (--no-prune)')
  } else {
    const result = prune(outDir, keep)
    pruning = { skipped: false, ...result, keep }
    if (!jsonOutput) console.log(`prune: kept ${result.kept}, removed ${result.removed} (keep=${keep})`)
  }
  if (jsonOutput) {
    console.log(JSON.stringify({ ok: true, archive, checksum: `${archive}.sha256`, sha256: hash, size, counts, prune: pruning }))
  }
} finally {
  rmSync(staging, { recursive: true, force: true })
}
