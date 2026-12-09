/**
 * Blue-green releases (docs/16 §六): `<root>/releases/<version>` + `<root>/current`
 * symlink. Switching is an atomic rename of the symlink, so a half-written
 * release can never be "current", and N-1 stays on disk for rollback.
 *
 *   node scripts/release.mjs next     [--root /opt/dsh-wfxm]   # preview next date version
 *   node scripts/release.mjs prepare  [--version 2026.11.11-1] [--root /opt/dsh-wfxm]
 *   node scripts/release.mjs verify   --version <v> [--root ...]
 *   node scripts/release.mjs switch   --version <v> [--root ...]
 *   node scripts/release.mjs tag      --version <v> [--dry-run] [--root ...] [--repo <checkout>]
 *   node scripts/release.mjs migrations --version <v> [--db <ops.sqlite>]
 *   node scripts/release.mjs rollback [--root ...]        # back to N-1 if DB-compatible
 *   node scripts/release.mjs list | current [--root ...]
 *   node scripts/release.mjs gc       --keep 3 [--root ...]
 *
 * `prepare` without `--version` uses today's `YYYY.MM.DD-N` (docs/16 §6.1).
 * `tag` annotates the deployed commit as `v<version>`; it only creates the local
 * tag, pushing is a separate explicit step.
 *
 * `prepare` copies code and links dependency trees from this checkout
 * (hard links on the same filesystem, plain copy across devices). Relative
 * `node_modules` symlinks stay inside the release, so verify really exercises
 * the release, not the checkout.
 */

import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { evalHardGate } from './lib/eval-gate.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { compareMigrations, migrationInventory, readAppliedMigrations } from './lib/migration-manifest.mjs'
import { notifyDir, writeNotification } from './lib/notify-spool.mjs'
import { defaultDataDir } from './lib/paths.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const command = args[0]
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const root = resolve(option('root', '/opt/dsh-wfxm'))
const repo = resolve(option('repo', repoRoot))
const version = option('version', null)
const dryRun = args.includes('--dry-run')
const runtimeEnv = {
  ...loadEnvFile(option('env-file', '/etc/dsh-wfxm/env')),
  ...process.env,
}
const EXCLUDES = new Set(['node_modules', '.git', '.wfxm', 'releases', 'current', 'coverage', '.DS_Store'])
const REQUIRED = [
  'package.json',
  'scripts/serve.mjs',
  'scripts/lib/startup.mjs',
  'plugins/orchestrator/assets/frontdesk.sdk.patch.yml',
  'plugins/host/package.json',
  'plugins/gateway/package.json',
  'plugins/tasks/package.json',
]

const pad2 = (value) => String(value).padStart(2, '0')

/** Local date, matching the release names already recorded in docs/16. */
function todayStamp(now = new Date()) {
  return `${now.getFullYear()}.${pad2(now.getMonth() + 1)}.${pad2(now.getDate())}`
}

/** Next `YYYY.MM.DD-N` for today, based on the releases already present. */
function nextReleaseVersion() {
  const prefix = `${todayStamp()}-`
  let max = 0
  if (existsSync(releasesDir())) {
    for (const name of readdirSync(releasesDir())) {
      if (!name.startsWith(prefix)) continue
      const n = Number(name.slice(prefix.length))
      if (Number.isInteger(n) && n > max) max = n
    }
  }
  return `${prefix}${max + 1}`
}

function fail(message) {
  console.error(`release: ${message}`)
  process.exit(1)
}

/** execFileSync 的 message 不含 stderr，而门禁原因通常只在 stderr 里。 */
function describeFailure(error) {
  const stderr = error?.stderr == null ? '' : String(error.stderr).trim()
  const raw = stderr === '' ? (error instanceof Error ? error.message : String(error)) : stderr
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw
}

/**
 * P7-5：硬门禁阻断时，除非 0 退出外，再给 owner 留一条飞书可见的通知。
 *
 * 发布用户没有飞书凭据，这里只落 spool；`dsh-wfxm-health.timer`（2 分钟）取走后代发。
 * 写通知失败只告警：阻断结论不受影响。
 */
function queueGateFailure(detail, targetVersion) {
  const target = writeNotification({
    dir: notifyDir(root),
    kind: 'release-gate',
    text: [
      `[发布门禁] dsh-wfxm ${targetVersion ?? '(未指定版本)'} 被硬门禁阻断`,
      `主机：${hostname()}`,
      `时间：${new Date().toISOString()}`,
      `原因：${detail}`,
      '修复后重新执行 release prepare。',
    ].join('\n'),
  })
  if (target === null) console.warn('release: 无法写入通知队列（阻断结果不变）')
}

function checkVersion(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    fail(`invalid --version ${JSON.stringify(value)}`)
  }
  return value
}

function releasesDir() {
  return join(root, 'releases')
}

function releasePath(value) {
  return join(releasesDir(), checkVersion(value))
}

function currentTarget() {
  const link = join(root, 'current')
  if (!existsSync(link)) return null
  try {
    return realpathSync(link)
  } catch {
    return null
  }
}

function listReleases() {
  const dir = releasesDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => ({ version: name, path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .filter((entry) => statSync(entry.path).isDirectory())
    .sort((a, b) => b.at - a.at)
}

function linkDependencies(sourceRoot, destRoot) {
  const trees = ['node_modules']
  const pluginsDir = join(sourceRoot, 'plugins')
  if (existsSync(pluginsDir)) {
    for (const name of readdirSync(pluginsDir)) {
      if (existsSync(join(pluginsDir, name, 'node_modules'))) trees.push(`plugins/${name}/node_modules`)
    }
  }
  let linked = 0
  let copied = 0
  for (const rel of trees) {
    const from = join(sourceRoot, rel)
    const to = join(destRoot, rel)
    if (!existsSync(from)) continue
    // A hard-link pass can leave a partial tree when it fails mid-way (EXDEV,
    // permissions). Clear the target before each attempt so the copy fallback
    // never dies with EEXIST on its own leftovers.
    rmSync(to, { recursive: true, force: true })
    try {
      execFileSync('cp', ['-a', '--link', from, to], { stdio: 'pipe' })
      linked += 1
    } catch {
      rmSync(to, { recursive: true, force: true })
      // Plain `cp -a` (not Node cpSync) keeps relative workspace symlinks
      // relative; cpSync rewrites them to absolute paths and breaks release
      // self-containment (`release verify` rejects it).
      execFileSync('cp', ['-a', from, to], { stdio: 'pipe' })
      copied += 1
    }
  }
  return { linked, copied }
}

/**
 * P2-1: `/eval` 读随发布走的 `eval/latest.json`。有 agent-eval 就重跑离线门禁；
 * 没有则保留已有快照。
 *
 * P2-4：观察期（至 2026-12-08）内失败只告警；之后默认硬门禁，门禁失败即阻断发布。
 * 判定与 `scripts/eval/snapshot.mjs` 共用 `scripts/lib/eval-gate.mjs`。
 */
function snapshotEval(out, targetVersion) {
  const script = join(repoRoot, 'scripts/eval/snapshot.mjs')
  if (!existsSync(script)) return
  const hard = evalHardGate()
  try {
    execFileSync(process.execPath, [script, '--out', out], { stdio: 'pipe', timeout: 180_000 })
  } catch (error) {
    const detail = describeFailure(error)
    if (hard) {
      queueGateFailure(detail, targetVersion)
      fail(`eval hard gate blocked — ${detail}`)
    }
    console.warn(`release: eval snapshot skipped — ${detail}`)
  }
}

function prepare() {
  // docs/16 §6.1: the date version is the default so a release cannot silently
  // reuse or skip a number; explicit `--version` is kept for tests/backfills.
  const targetVersion = version ?? nextReleaseVersion()
  checkVersion(targetVersion)
  console.log(`release: version ${targetVersion}`)
  const dest = releasePath(targetVersion)
  if (existsSync(dest)) fail(`release already exists: ${dest}`)
  const staging = `${dest}.staging-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    cpSync(repoRoot, staging, {
      recursive: true,
      dereference: false,
      filter: (src) => !EXCLUDES.has(src.split('/').pop()),
    })
    // P2-1: refresh the snapshot inside the release copy only. Writing the repo
    // file here made every `prepare` (and thus `verify-release`) dirty the
    // working tree with a timestamp-only diff.
    snapshotEval(join(staging, 'eval/latest.json'), targetVersion)
    const deps = linkDependencies(repoRoot, staging)
    const commit = (() => {
      try {
        return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      } catch {
        return null
      }
    })()
    writeFileSync(
      join(staging, 'release.json'),
      `${JSON.stringify({ version: targetVersion, commit, node: process.version, preparedAt: new Date().toISOString(), deps }, null, 2)}\n`,
    )
    const missing = REQUIRED.filter((rel) => !existsSync(join(staging, rel)))
    if (missing.length > 0) throw new Error(`release incomplete, missing: ${missing.join(', ')}`)
    renameSync(staging, dest)
    console.log(`prepared ${dest} (deps linked=${deps.linked} copied=${deps.copied}, commit=${commit ?? 'none'})`)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    fail(error instanceof Error ? error.message : String(error))
  }
}

function verify() {
  const dest = releasePath(version)
  if (!existsSync(join(dest, 'scripts/serve.mjs'))) fail(`no such release: ${dest}`)
  // Self-contained check: the release's own module links must resolve inside it.
  const moduleLink = join(dest, 'node_modules/@dsh-wfxm/gateway')
  if (!existsSync(moduleLink)) fail(`dependency tree missing in release: ${moduleLink}`)
  const resolved = realpathSync(moduleLink)
  if (!resolved.startsWith(realpathSync(dest))) fail(`release links point outside itself: ${resolved}`)
  const dataDir = mkdtempSync(join(root, '.verify-'))
  try {
    const output = execFileSync(process.execPath, [join(dest, 'scripts/serve.mjs'), '--check'], {
      encoding: 'utf8',
      cwd: dest,
      env: {
        ...process.env,
        LD_LIBRARY_PATH: undefined,
        // A release verification must never inherit production DB/path
        // overrides. Every derived path below is confined to this fresh tree.
        DSH_WFXM_DB: undefined,
        DSH_WFXM_WORKDIR: undefined,
        DSH_WFXM_SNAPSHOT_DIR: undefined,
        DSH_WFXM_ATTACHMENT_DIR: undefined,
        DSH_WFXM_OUTBOX_FILES: undefined,
        DSH_WFXM_MEDIA_DIR: undefined,
        DSH_WFXM_READINESS: undefined,
        DSH_WFXM_LOCK: undefined,
        DSH_WFXM_DATA_DIR: dataDir,
        DSH_WFXM_CHANNEL: 'loopback',
        DSH_WFXM_FOREGROUND: 'rule',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (!output.includes('[startup] 8/8')) fail(`release check did not reach step 8:\n${output}`)
    console.log(`verified ${dest}`)
    for (const line of output.split('\n').filter((text) => text.includes('[startup]'))) console.log(`  ${line}`)
  } catch (error) {
    fail(`release check failed\n${error?.stdout ?? ''}${error?.stderr ?? error.message}`)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function migrationsCommand() {
  if (version === null) fail('migrations requires --version <target>')
  const target = releasePath(version)
  if (!existsSync(target)) fail(`no such release: ${target}`)
  const dataDir = resolve(option('data-dir', defaultDataDir({ repoRoot, env: runtimeEnv })))
  const dbPath = resolve(option('db', runtimeEnv.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite')))
  const applied = readAppliedMigrations(dbPath)
  if (applied === null) {
    console.log(JSON.stringify({ ok: true, initialized: false, dbPath, pending: [], modified: [], missingFiles: [] }, null, 2))
    console.log('database does not exist yet; first startup will initialize it')
    return
  }
  const comparison = compareMigrations(migrationInventory(target), applied)
  const result = {
    ok: comparison.modified.length === 0 && comparison.missingFiles.length === 0,
    initialized: true,
    dbPath,
    targetVersion: version,
    ...comparison,
  }
  console.log(JSON.stringify(result, null, 2))
  if (comparison.pending.length > 0) {
    console.log(`upgrade will apply ${comparison.pending.length} migration(s); take a verified backup before switching`)
  }
  if (comparison.missingFiles.length > 0) {
    console.log('ROLLBACK BLOCKED: target release lacks migrations already applied to this database; restore the matching pre-upgrade backup')
  }
  if (comparison.modified.length > 0) {
    console.log('MIGRATION CHECKSUM MISMATCH: an applied migration file was modified; do not switch')
  }
  if (!result.ok) process.exitCode = 1
}

function switchTo(targetVersion) {
  const dest = releasePath(targetVersion)
  if (!existsSync(dest)) fail(`no such release: ${dest}`)
  const missing = REQUIRED.filter((rel) => !existsSync(join(dest, rel)))
  if (missing.length > 0) fail(`release ${targetVersion} is incomplete: ${missing.join(', ')}`)
  mkdirSync(root, { recursive: true })
  const tmp = join(root, `.current.${process.pid}`)
  rmSync(tmp, { force: true })
  symlinkSync(join('releases', targetVersion), tmp, 'dir')
  renameSync(tmp, join(root, 'current'))
  console.log(`current -> releases/${targetVersion}`)
}

function switchCommand() {
  checkVersion(version)
  switchTo(version)
}

function rollback() {
  const current = currentTarget()
  if (current === null) fail('no current release to roll back from')
  const currentVersion = current.split('/').pop()
  const previous = listReleases().find((entry) => entry.version !== currentVersion)
  if (previous === undefined) fail('no previous release available')
  if (!args.includes('--allow-migration-risk')) {
    const dataDir = resolve(option('data-dir', defaultDataDir({ repoRoot, env: runtimeEnv })))
    const dbPath = resolve(option('db', runtimeEnv.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite')))
    const applied = readAppliedMigrations(dbPath)
    if (applied === null) {
      fail([
        `rollback cannot verify database compatibility: ${dbPath} does not exist`,
        'pass --db <ops.sqlite> (and optionally --data-dir), or set DSH_WFXM_DATA_DIR for the service account',
        'if this is a genuinely uninitialized installation or an intentional disaster-recovery action, pass --allow-migration-risk',
      ].join('\n  '))
    }
    const risk = compareMigrations(migrationInventory(previous.path), applied)
    if (risk.missingFiles.length > 0 || risk.modified.length > 0) {
      fail([
        `rollback to ${previous.version} blocked by database compatibility`,
        ...risk.missingFiles.map((item) => `missing migration file: ${item.module} v${item.version}`),
        ...risk.modified.map((item) => `modified applied migration: ${item.module} v${item.version}`),
        'stop the service, restore the matching pre-upgrade ops.sqlite backup (and related files), then retry rollback',
        'if this is an intentional disaster-recovery action against a restored compatible DB, pass --allow-migration-risk',
      ].join('\n  '))
    }
  }
  switchTo(previous.version)
  console.log(`rolled back from ${currentVersion} to ${previous.version}`)
}

function listCommand() {
  const current = currentTarget()
  const entries = listReleases()
  if (entries.length === 0) {
    console.log('no releases')
    return
  }
  for (const entry of entries) {
    const marker = current !== null && current === realpathSync(entry.path) ? '*' : ' '
    console.log(`${marker} ${entry.version}\t${new Date(entry.at).toISOString()}\t${entry.path}`)
  }
}

function currentCommand() {
  const current = currentTarget()
  if (current === null) fail('no current release')
  console.log(current)
  try {
    console.log(readFileSync(join(current, 'release.json'), 'utf8').trim())
  } catch {
    // release.json is advisory
  }
}

function gc() {
  const keep = Number(option('keep', '3'))
  if (!Number.isInteger(keep) || keep < 1) fail('--keep must be a positive integer')
  const current = currentTarget()
  const entries = listReleases()
  const removed = []
  entries.slice(keep).forEach((entry) => {
    const path = realpathSync(entry.path)
    if (current !== null && path === current) return
    rmSync(path, { recursive: true, force: true })
    removed.push(entry.version)
  })
  console.log(removed.length === 0 ? 'nothing to remove' : `removed ${removed.join(', ')}`)
}

function gitIn(dir, gitArgs) {
  // Expected "not tagged yet" probes must not print git's fatal lines.
  return execFileSync('git', ['-C', dir, ...gitArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function nextCommand() {
  console.log(nextReleaseVersion())
}

/**
 * Annotate the commit recorded in `release.json` as `v<version>` (docs/16 §6.1).
 * Local tag only: pushing needs the owner's GitHub credentials, so it stays a
 * separate explicit step.
 */
function tagCommand() {
  if (version === null) fail('tag requires --version <v>')
  const targetVersion = checkVersion(version)
  const tag = `v${targetVersion}`
  const manifestPath = join(releasePath(targetVersion), 'release.json')
  if (!existsSync(manifestPath)) fail(`no such release: ${releasePath(targetVersion)}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    fail(`release.json is not valid JSON: ${manifestPath}`)
  }
  if (typeof manifest.commit !== 'string' || manifest.commit === '') {
    fail('release.json has no commit; prepare the release from a git checkout first')
  }
  try {
    gitIn(repo, ['rev-parse', '--git-dir'])
  } catch {
    fail(`tag must run against a git checkout (use --repo): ${repo}`)
  }
  let commit
  try {
    commit = gitIn(repo, ['rev-parse', '--verify', `${manifest.commit}^{commit}`])
  } catch {
    fail(`release commit not found in ${repo}: ${manifest.commit}`)
  }
  let existing = null
  try {
    existing = gitIn(repo, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`])
  } catch {
    // not tagged yet
  }
  if (existing !== null) {
    if (existing !== commit) fail(`tag ${tag} already points to ${existing}, expected ${commit}`)
    console.log(`tag ${tag} already points to ${commit}`)
    return
  }
  if (dryRun) {
    console.log(`would tag ${tag} at ${commit} — rerun without --dry-run`)
    return
  }
  gitIn(repo, ['tag', '-a', tag, commit, '-m', `release ${targetVersion}`])
  console.log(`tagged ${tag} at ${commit}`)
  console.log(`push with: git push origin ${tag}`)
}

switch (command) {
  case 'next':
    nextCommand()
    break
  case 'tag':
    tagCommand()
    break
  case 'prepare':
    prepare()
    break
  case 'verify':
    verify()
    break
  case 'migrations':
    migrationsCommand()
    break
  case 'switch':
    switchCommand()
    break
  case 'rollback':
    rollback()
    break
  case 'list':
    listCommand()
    break
  case 'current':
    currentCommand()
    break
  case 'gc':
    gc()
    break
  default:
    fail('usage: release.mjs next|prepare|verify|migrations|switch|tag|rollback|list|current|gc [--version <v>] [--root <dir>] [--repo <checkout>] [--db <ops.sqlite>]')
}
