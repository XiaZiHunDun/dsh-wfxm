#!/usr/bin/env node
/**
 * Installed-release updater (docs/32 §4.2, slice S1).
 *
 *   dsh-wfxm update                     # read-only check; exit 10 = update available
 *   dsh-wfxm update --yes               # verify → backup → stop → switch → start
 *   dsh-wfxm update --archive <tar.gz> [--sha256 <file>] --yes
 *   dsh-wfxm update --restore-backup <tar.gz> --yes
 *
 * Code is immutable per version: every release unpacks next to its siblings
 * (`<prefix>/releases/<version>` or `<app_dir>/dsh-wfxm-<version>`) and the
 * `current` symlink is replaced atomically, so a failed update only has to
 * switch the link back. The database is never rolled
 * back automatically — `--restore-backup` is an explicit operator command
 * (docs/32 §4.6).
 *
 * Exit codes: 0 no-op/up to date, 1 failure, 2 usage/missing --yes,
 * 3 another update holds the lock, 10 update available.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { checkManifestCompat, parseVersion } from './lib/compat.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { defaultBackupDir, defaultDataDir, defaultEnvFile, userStateRoot } from './lib/paths.mjs'
import { guardEpipe } from './lib/stdio.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'

const DEFAULT_REPO = 'XiaZiHunDun/dsh-wfxm'
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}-\d+$/
const EXIT_UPDATE_AVAILABLE = 10
const EXIT_LOCKED = 3

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
guardEpipe()
process.umask(0o077)

function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
function has(name) {
  return args.includes(`--${name}`)
}
function usage() {
  return [
    'usage: node scripts/update.mjs [options]',
    '',
    '  (no flags)                    read-only check; exit 10 means an update is available',
    '  --yes                         execute the update (required for any change)',
    '  --check                       force read-only even when --yes is present',
    '  --to <version|latest>         target version (default latest)',
    '  --archive <tar.gz>            offline runtime archive instead of a GitHub download',
    '  --sha256 <file>               checksum file for --archive',
    '  --prefix <dir>                installed prefix (default: detected from this script)',
    '                                accepts <prefix>/releases/<version> or the flat',
    '                                <app_dir>/dsh-wfxm-<version> layout from install.sh',
    '  --env-file <path>             serve.env used by stop/start/doctor/backup',
    '  --keep <n>                    versions kept after success (default 2)',
    '  --no-restart                  switch and stop there, for manual verification',
    '  --restore-backup <tar.gz>     explicit database restore (stops the service)',
    '  --timeout <ms>                readiness/health timeout (default 90000)',
    '  --offline                     use the cached check instead of the network',
    '  --no-confirm                  do not ask before stopping/switching (TTY only)',
    '  --repo <owner/name>           GitHub repository for online checks',
    '  --json                        machine-readable result',
    '',
    'Only runtime archives are installed. A source checkout is upgraded with git,',
    'not with this command. `--restore-backup` discards writes made after the backup.',
  ].join('\n')
}

if (has('help') || has('h')) {
  console.log(usage())
  process.exit(0)
}

const json = has('json')
const yes = has('yes')
const noRestart = has('no-restart')
const offline = has('offline')
const noConfirm = has('no-confirm')
const keepRaw = option('keep', '2')
if (!/^\d+$/.test(keepRaw)) throw new Error(`--keep must be an integer >= 0 (got ${keepRaw})`)
const keep = Number(keepRaw)
const timeoutMs = Number(option('timeout', '90000'))
if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) throw new Error('--timeout must be >= 5000ms')

/**
 * Two installed layouts ship with `current`:
 *   nested  `<prefix>/releases/<version>` (release prepare / hand installs)
 *   flat    `<app_dir>/dsh-wfxm-<version>` (install.sh --release)
 * `current` is a symlink in both; only the version directory lives elsewhere.
 */
const LAYOUT_NESTED = 'nested'
const LAYOUT_FLAT = 'flat'
const VERSION_DIR_RE = /^dsh-wfxm-(v?\d{4}\.\d{2}\.\d{2}-\d+)$/

function versionFromDirName(name) {
  const match = VERSION_DIR_RE.exec(name)
  if (match !== null) return match[1].replace(/^v/, '')
  return VERSION_RE.test(name) ? name : null
}

function resolvePrefix() {
  const explicit = option('prefix', null)
  if (explicit !== null) {
    const dir = resolve(explicit)
    // A version directory is also a valid target: use the app dir that links it.
    if (VERSION_DIR_RE.test(basename(dir)) && existsSync(join(dirname(dir), 'current'))) {
      return { prefix: dirname(dir), layout: LAYOUT_FLAT }
    }
    if (existsSync(join(dir, 'releases'))) return { prefix: dir, layout: LAYOUT_NESTED }
    if (existsSync(join(dir, 'current'))) return { prefix: dir, layout: LAYOUT_FLAT }
    return null
  }
  // `<prefix>/releases/<version>/scripts/update.mjs` → prefix is two levels up.
  const releasesDir = dirname(root)
  if (basename(releasesDir) === 'releases') {
    const candidate = dirname(releasesDir)
    if (existsSync(join(candidate, 'current'))) return { prefix: candidate, layout: LAYOUT_NESTED }
  }
  // `<app_dir>/dsh-wfxm-<version>/scripts/update.mjs` → app dir is one level up.
  if (VERSION_DIR_RE.test(basename(root)) && existsSync(join(dirname(root), 'current'))) {
    return { prefix: dirname(root), layout: LAYOUT_FLAT }
  }
  return null
}

const detected = resolvePrefix()
if (detected === null) {
  console.error(
    'update: this is not an installed release prefix.\n' +
      'Install a GitHub Release and run `current/scripts/update.mjs update`, or pass --prefix.\n' +
      'Supported layouts: <prefix>/releases/<version> + current, and the flat\n' +
      '<app_dir>/dsh-wfxm-<version> + current that `install.sh --release` creates.\n' +
      'Source checkouts upgrade with git.',
  )
  process.exit(1)
}
const prefix = detected.prefix
const layout = detected.layout

function releaseDir(version) {
  return layout === LAYOUT_FLAT ? join(prefix, `dsh-wfxm-${version}`) : join(prefix, 'releases', version)
}
function releaseLink(version) {
  return layout === LAYOUT_FLAT ? `dsh-wfxm-${version}` : join('releases', version)
}
function listReleaseVersions() {
  let names
  try {
    names = readdirSync(layout === LAYOUT_FLAT ? prefix : join(prefix, 'releases'))
  } catch {
    return []
  }
  return names
    .map((name) => versionFromDirName(name))
    .filter((version) => version !== null)
    .sort(compareReleaseVersions)
}
const currentPath = join(prefix, 'current')
if (!existsSync(currentPath)) {
  console.error(`update: ${currentPath} is missing; this prefix is not an installed release`)
  process.exit(1)
}
const currentRoot = realpathSync(currentPath)
const currentRelease = readReleaseInfo(currentRoot)

const envFile = option('env-file', null) !== null
  ? resolve(option('env-file'))
  : defaultEnvFile({ env: process.env, roots: [prefix, dirname(prefix), currentRoot] })
const env = { ...loadEnvFile(envFile), ...process.env }
delete env.LD_LIBRARY_PATH
delete env.LD_PRELOAD
const dataDir = defaultDataDir({ release: true, repoRoot: currentRoot, env })
const dbPath = resolve(env.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite'))
const backupDir = defaultBackupDir({ release: true, repoRoot: currentRoot, env })
const lockPath = resolve(env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock'))
const readinessPath = resolve(env.DSH_WFXM_READINESS ?? join(dataDir, 'readiness'))
const supervisorPath = resolve(env.DSH_WFXM_SUPERVISOR_STATE ?? join(dataDir, 'supervisor.json'))
const serviceLog = resolve(env.DSH_WFXM_SERVICE_LOG ?? join(dataDir, 'serve.log'))
const channel = (env.DSH_WFXM_CHANNEL ?? 'feishu').trim()
const stateRoot = userStateRoot(env)
const updateDir = join(stateRoot, 'update')
const updateLockPath = join(updateDir, 'lock.json')
const receiptPath = join(updateDir, 'last.json')
const checkPath = join(updateDir, 'check.json')

const steps = []
let logFile = null
function logLine(line) {
  if (json) process.stderr.write(`${line}\n`)
  else process.stdout.write(`${line}\n`)
  if (logFile !== null) {
    try {
      writeFileSync(logFile, `${line}\n`, { flag: 'a', mode: 0o600 })
    } catch {
      // The receipt is the durable record; a log write must not fail the update.
    }
  }
}
function record(name, status, detail, ms = null) {
  const text = detail === null || detail === undefined
    ? null
    : typeof detail === 'string' ? detail : JSON.stringify(detail)
  const entry = { name, status, detail: text, ...(ms === null ? {} : { ms }) }
  steps.push(entry)
  logLine(`[${status}] ${name}${text ? `: ${text}` : ''}`)
}
async function step(name, fn) {
  const startedAt = Date.now()
  try {
    const detail = await fn()
    record(name, 'PASS', detail === undefined ? null : detail, Date.now() - startedAt)
    return detail
  } catch (error) {
    record(name, 'FAIL', error instanceof Error ? error.message : String(error), Date.now() - startedAt)
    throw error
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
function tail(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-1200)
}
function runNode(script, scriptArgs, { cwd = root, timeout = 300_000 } = {}) {
  return spawnSync(process.execPath, [script, ...scriptArgs], {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  })
}
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function versionKey(version) {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})-(\d+)$/.exec(String(version ?? ''))
  return match === null ? null : match.slice(1).map(Number)
}
function compareReleaseVersions(left, right) {
  const a = versionKey(left)
  const b = versionKey(right)
  if (a === null || b === null) return left === right ? 0 : String(left) < String(right) ? -1 : 1
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1
  }
  return 0
}
function versionFromArchiveName(archive) {
  const match = /dsh-wfxm-(\d{4}\.\d{2}\.\d{2}-\d+)-(?:runtime|source)\.tar\.gz$/.exec(basename(archive))
  return match === null ? null : match[1]
}

function serviceState() {
  const lock = readJson(lockPath)
  const supervisor = readJson(supervisorPath)
  const supervised = supervisor !== null && isAlive(supervisor.pid)
  const direct = lock !== null && isAlive(lock.pid)
  return { running: supervised || direct, supervised }
}

function acquireUpdateLock() {
  mkdirSync(updateDir, { recursive: true, mode: 0o700 })
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(updateLockPath, 'wx')
      try {
        writeSync(fd, payload)
      } finally {
        closeSync(fd)
      }
      return {
        release() {
          const holder = readJson(updateLockPath)
          if (holder?.pid === process.pid) rmSync(updateLockPath, { force: true })
        },
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const holder = readJson(updateLockPath)
      if (holder !== null && typeof holder.pid === 'number' && isAlive(holder.pid)) {
        console.error(
          `update: another update is running (pid ${holder.pid}, started ${holder.startedAt}); ` +
            `lock ${updateLockPath}`,
        )
        process.exit(EXIT_LOCKED)
      }
      rmSync(updateLockPath, { force: true })
    }
  }
  console.error(`update: cannot acquire ${updateLockPath}`)
  process.exit(EXIT_LOCKED)
}

const curlProbe = spawnSync('curl', ['--version'], { encoding: 'utf8', timeout: 10_000 })
const useCurl = curlProbe.status === 0

function curlFailure(result, url) {
  const code = result.status
  const reasons = {
    6: 'cannot resolve host',
    7: 'cannot connect',
    22: 'HTTP error (missing asset or permission)',
    28: 'timed out',
    35: 'TLS handshake failed',
    56: 'connection reset while receiving',
  }
  const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-3).join(' ').slice(-500)
  const reason = code === null ? 'was killed' : `${code}${reasons[code] ? `, ${reasons[code]}` : ''}`
  return new Error(`download failed (curl exit ${reason})${detail ? `: ${detail}` : ` for ${url}`}`)
}

/**
 * curl first: it honours HTTPS_PROXY/NO_PROXY and retries, while Node's fetch
 * ignores proxy env vars and otherwise stalls until the abort timeout.
 */
async function getReleaseJson(url) {
  if (useCurl) {
    const result = spawnSync('curl', [
      '-fsSL', '--connect-timeout', '20', '--max-time', '60', '--retry', '2', '--retry-delay', '2',
      '-H', 'accept: application/vnd.github+json', '-H', 'user-agent: dsh-wfxm-update', url,
    ], { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    if (result.status !== 0) {
      const detail = (result.stderr ?? '').trim().split('\n').slice(-2).join(' ')
      throw new Error(`GitHub API request failed (curl exit ${result.status})${detail ? `: ${detail}` : ''}`)
    }
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw new Error('GitHub API returned non-JSON')
    }
  }
  const response = await fetch(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-wfxm-update' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`)
  return response.json()
}

async function fetchRelease(repo, to) {
  const apiBase = (process.env.DSH_WFXM_UPDATE_API ?? 'https://api.github.com').replace(/\/$/, '')
  const url = to === 'latest'
    ? `${apiBase}/repos/${repo}/releases/latest`
    : `${apiBase}/repos/${repo}/releases/tags/v${to}`
  const release = await getReleaseJson(url)
  const version = String(release.tag_name ?? '').replace(/^v/, '')
  if (!VERSION_RE.test(version)) throw new Error(`release tag is not vYYYY.MM.DD-N: ${release.tag_name}`)
  const asset = (release.assets ?? []).find((item) => /-runtime\.tar\.gz$/.test(item.name))
  if (!asset) throw new Error(`${release.tag_name} has no *-runtime.tar.gz asset`)
  const checksum = (release.assets ?? []).find((item) => item.name === 'SHA256SUMS')
    ?? (release.assets ?? []).find((item) => item.name === `${asset.name}.sha256`)
    ?? null
  // The manifest is a few KB next to the archive; it lets `--check` report
  // whether the target changes artifactSchema without downloading 130 MB.
  const manifestAsset = (release.assets ?? []).find((item) =>
    item.name === `${asset.name.replace(/\.tar\.gz$/, '')}.manifest.json`)
  let manifest = null
  if (manifestAsset?.browser_download_url) {
    try {
      manifest = await getReleaseJson(manifestAsset.browser_download_url)
    } catch {
      manifest = null
    }
  }
  return { version, asset, checksum, manifest, notes: release.body ?? null }
}

async function download(url, dest, { label, size = null } = {}) {
  const humanSize = size === null ? '' : ` (${(size / 1048576).toFixed(1)} MB)`
  logLine(`downloading ${label ?? basename(dest)}${humanSize}`)
  rmSync(dest, { force: true })
  if (useCurl) {
    const result = spawnSync('curl', [
      '-fL', '--retry', '3', '--retry-delay', '2', '--connect-timeout', '20',
      '--max-time', '1800', '-o', dest, url,
    ], { encoding: 'utf8', timeout: 1_900_000, maxBuffer: 8 * 1024 * 1024 })
    if (result.status !== 0) {
      rmSync(dest, { force: true })
      throw curlFailure(result, url)
    }
  } else {
    const response = await fetch(url, {
      headers: { 'user-agent': 'dsh-wfxm-update' },
      signal: AbortSignal.timeout(1_800_000),
    })
    if (!response.ok) {
      throw new Error(
        `download failed: HTTP ${response.status}; if this host needs a proxy, install curl ` +
          '(Node fetch ignores HTTPS_PROXY) or pass --archive',
      )
    }
    writeFileSync(dest, Buffer.from(await response.arrayBuffer()), { mode: 0o600 })
  }
  const bytes = statSync(dest).size
  if (size !== null && bytes !== size) {
    rmSync(dest, { force: true })
    throw new Error(`download truncated: expected ${size} bytes, got ${bytes}`)
  }
  logLine(`downloaded ${label ?? basename(dest)} (${(bytes / 1048576).toFixed(1)} MB)`)
  return dest
}

async function resolveArchive() {
  const explicit = option('archive', null)
  if (explicit !== null) {
    const archive = resolve(explicit)
    if (!existsSync(archive)) throw new Error(`archive not found: ${archive}`)
    const checksum = option('sha256', null)
    const version = versionFromArchiveName(archive)
    if (version === null) throw new Error('--archive must be named dsh-wfxm-<version>-runtime.tar.gz')
    return { archive, checksum: checksum === null ? null : resolve(checksum), version, source: 'archive' }
  }
  const repo = option('repo', process.env.DSH_WFXM_UPDATE_REPO ?? DEFAULT_REPO)
  const release = await fetchRelease(repo, option('to', 'latest'))
  const tmpDir = join(prefix, '.tmp')
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  const archive = join(tmpDir, release.asset.name)
  const checksum = release.checksum === null ? null : join(tmpDir, release.checksum.name)
  await download(release.asset.browser_download_url, archive, {
    label: release.asset.name,
    size: release.asset.size ?? null,
  })
  if (checksum !== null) {
    await download(release.checksum.browser_download_url, checksum, { label: release.checksum.name })
  }
  return { archive, checksum, version: release.version, source: 'github', repo }
}

function verifierPath() {
  for (const candidate of [join(root, 'scripts/release-artifact.mjs'), join(currentRoot, 'scripts/release-artifact.mjs')]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('release-artifact.mjs is missing; this release predates the update command (install one release manually first)')
}

/** Verify (SHA256 + archive members), extract, then move into the version dir. */
function stageRelease({ archive, checksum, version }) {
  const staging = join(prefix, `.staging-${version}-${process.pid}`)
  rmSync(staging, { recursive: true, force: true })
  const verifyArgs = ['verify', '--archive', archive, '--extract-dir', staging]
  if (checksum !== null) verifyArgs.push('--checksum', checksum)
  const verified = runNode(verifierPath(), verifyArgs, { timeout: 900_000 })
  if (verified.status !== 0) {
    rmSync(staging, { recursive: true, force: true })
    throw new Error(`archive verification failed: ${tail(verified)}`)
  }
  let report
  try {
    report = JSON.parse(verified.stdout)
  } catch {
    rmSync(staging, { recursive: true, force: true })
    throw new Error('archive verification did not return JSON')
  }
  if (report.kind !== 'runtime') {
    rmSync(staging, { recursive: true, force: true })
    throw new Error('update installs runtime archives only; a source archive needs pnpm install/build')
  }
  const targetDir = releaseDir(version)
  let reused = false
  if (existsSync(targetDir)) {
    rmSync(staging, { recursive: true, force: true })
    reused = true
  } else {
    mkdirSync(dirname(targetDir), { recursive: true })
    renameSync(report.root, targetDir)
    rmSync(staging, { recursive: true, force: true })
  }
  const info = readReleaseInfo(targetDir)
  if (info.version !== version) {
    throw new Error(`staged release reports ${info.version ?? 'no version'}, expected ${version}`)
  }
  return { targetDir, sha256: report.sha256, reused, commit: info.commit }
}

function preflight(targetDir) {
  const info = readReleaseInfo(targetDir)
  const compat = checkManifestCompat({
    artifactSchema: info.artifactSchema,
    platform: info.platform,
    node: info.node,
    dsh: info.dsh,
  })
  const blocking = compat.problems.filter((problem) => problem.level === 'FAIL')
  if (blocking.length > 0) throw new Error(blocking.map((problem) => problem.message).join('; '))
  const major = parseVersion(process.versions.node)?.major ?? 0
  if (major < 24) throw new Error(`Node ${process.versions.node} is too old; the release needs Node >= 24`)
  if (!existsSync(join(targetDir, 'scripts', 'service.mjs'))) {
    throw new Error(`${targetDir} has no scripts/service.mjs`)
  }
  const warnings = compat.problems.map((problem) => problem.message)
  return { version: info.version, commit: info.commit, warnings }
}

function backupNow() {
  if (!existsSync(dbPath)) return { skipped: true, detail: `no database at ${dbPath}` }
  const script = join(currentRoot, 'scripts', 'backup.mjs')
  if (!existsSync(script)) throw new Error(`backup.mjs is missing from ${currentRoot}`)
  const result = runNode(script, ['--json', '--data-dir', dataDir, '--out', backupDir], {
    cwd: currentRoot,
    timeout: 900_000,
  })
  if (result.status !== 0) throw new Error(`backup failed: ${tail(result)}`)
  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    throw new Error('backup did not return JSON')
  }
  if (!report.archive) throw new Error('backup reported no archive')
  return { archive: report.archive, sha256: report.sha256 ?? null }
}

function stopService() {
  const state = serviceState()
  if (!state.running) return { skipped: true, supervised: state.supervised }
  const script = join(currentRoot, 'scripts', 'service.mjs')
  const stopArgs = ['stop']
  if (envFile !== null) stopArgs.push('--env-file', envFile)
  const result = runNode(script, stopArgs, { cwd: currentRoot, timeout: 180_000 })
  if (result.status !== 0) throw new Error(`service stop failed: ${tail(result)}`)
  return { skipped: false, supervised: state.supervised }
}

function startService(targetRoot, supervised) {
  const script = join(targetRoot, 'scripts', 'service.mjs')
  const startArgs = ['start']
  if (supervised) startArgs.push('--supervise')
  if (envFile !== null) startArgs.push('--env-file', envFile)
  const result = runNode(script, startArgs, { cwd: targetRoot, timeout: Math.max(timeoutMs, 60_000) })
  const last = (result.stdout ?? '').trim().split('\n').slice(-1)[0] ?? 'started'
  // Exit 3 = another process already serves this data dir. That is a running
  // service, not a failed start, and rolling the code back would only make the
  // operator's next stop hit a version they did not expect.
  if (result.status === 3) return `${last} (already running)`
  if (result.status !== 0) throw new Error(`service start failed: ${tail(result)}`)
  return last
}

function doctorCheck(targetRoot) {
  const script = join(targetRoot, 'scripts', 'doctor.mjs')
  if (!existsSync(script)) throw new Error(`doctor.mjs is missing from ${targetRoot}`)
  const result = runNode(script, ['--json'], { cwd: targetRoot, timeout: 600_000 })
  let report = null
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // Non-JSON output is a failure even when the exit code is 0.
  }
  if (result.status !== 0 || report?.ok === false) {
    throw new Error(`doctor failed on the new release: ${tail(result)}`)
  }
  return 'doctor ok'
}

function tailFile(path, bytes = 128 * 1024) {
  try {
    const text = readFileSync(path, 'utf8')
    return text.slice(-bytes)
  } catch {
    return ''
  }
}

async function waitForHealth(since) {
  const deadline = Date.now() + timeoutMs
  let lastReason = 'no readiness'
  while (Date.now() < deadline) {
    const state = serviceState()
    if (!state.running) {
      lastReason = 'service is not running'
    } else {
      try {
        const fresh = statSync(readinessPath).mtimeMs >= since
        if (!fresh) lastReason = 'readiness not refreshed after switch'
        else if (channel !== 'loopback' && !tailFile(serviceLog).includes('long connection ready')) {
          lastReason = 'waiting for "long connection ready" in the service log'
        } else {
          return `ready after ${Date.now() - since}ms`
        }
      } catch {
        lastReason = `no readiness file at ${readinessPath}`
      }
    }
    await sleep(500)
  }
  throw new Error(`health check timed out after ${timeoutMs}ms (${lastReason}); see ${serviceLog}`)
}

/** `current` stays relative so moving the whole app dir does not break it. */
function relativeLink(target) {
  if (!isAbsolute(target)) return target
  const dir = dirname(target)
  if (layout === LAYOUT_FLAT && dir === prefix) return basename(target)
  if (layout === LAYOUT_NESTED && dir === join(prefix, 'releases')) return join('releases', basename(target))
  return target
}

function switchCurrent(linkTarget) {
  const target = relativeLink(linkTarget)
  const tmp = join(prefix, `.current-${process.pid}-${Date.now()}`)
  symlinkSync(target, tmp, 'dir')
  renameSync(tmp, join(prefix, 'current'))
}

function pruneReleases() {
  const current = currentRelease.version ?? versionFromDirName(basename(currentRoot))
  const names = listReleaseVersions()
  const others = names.filter((name) => name !== current)
  const removable = keep === 0 ? others : others.slice(0, Math.max(0, others.length - keep))
  for (const name of removable) rmSync(releaseDir(name), { recursive: true, force: true })
  return removable.length === 0 ? 'nothing to remove' : `removed ${removable.join(', ')}`
}

/**
 * Leave no download cache behind and make the cached check match the new
 * release, so `status` cannot keep advertising the version we just installed.
 */
function tidyAfterSuccess(version, source) {
  rmSync(join(prefix, '.tmp'), { recursive: true, force: true })
  writeJson(checkPath, {
    schema: 1,
    checkedAt: new Date().toISOString(),
    current: version,
    currentRoot: releaseDir(version),
    latest: version,
    updateAvailable: false,
    source,
  })
  return 'removed download cache; check cache points at the new version'
}

function finish(fields, code) {
  const receipt = { schema: 1, at: new Date().toISOString(), ...fields, steps }
  try {
    writeJson(receiptPath, receipt)
  } catch (error) {
    logLine(`[WARN] receipt: cannot write ${receiptPath}: ${error.message}`)
  }
  if (json) process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
  return code
}

/** Read `runtime-manifest.json` from an offline archive without extracting it. */
function manifestFromArchive(archive) {
  const base = basename(archive).replace(/-runtime\.tar\.gz$/, '').replace(/\.tar\.gz$/, '')
  const result = spawnSync('tar', ['-xOf', archive, `${base}/runtime-manifest.json`], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  })
  if (result.status !== 0) return null
  try {
    return JSON.parse(result.stdout)
  } catch {
    return null
  }
}

async function checkOnly() {
  const cache = readJson(checkPath)
  const archiveOption = option('archive', null)
  let latest
  let detail
  let manifest = null
  if (offline) {
    if (cache === null || !VERSION_RE.test(String(cache.latest ?? ''))) {
      throw new Error('--offline 没有可用的检查缓存；先联网运行一次 `dsh-wfxm update --check`')
    }
    latest = cache.latest
    detail = { source: 'cache', checkedAt: cache.checkedAt ?? null, stale: true }
    manifest = { artifactSchema: cache.plan?.target?.artifactSchema ?? null }
  } else if (archiveOption !== null) {
    const archive = resolve(archiveOption)
    if (!existsSync(archive)) throw new Error(`archive not found: ${archive}`)
    latest = versionFromArchiveName(archive)
    if (latest === null) throw new Error('--archive must be named dsh-wfxm-<version>-runtime.tar.gz')
    detail = { source: 'archive', archive }
    manifest = manifestFromArchive(archive)
  } else {
    const repo = option('repo', process.env.DSH_WFXM_UPDATE_REPO ?? DEFAULT_REPO)
    try {
      const release = await fetchRelease(repo, option('to', 'latest'))
      latest = release.version
      manifest = release.manifest
      detail = { source: 'github', repo, asset: release.asset.name }
    } catch (error) {
      if (cache === null || !VERSION_RE.test(String(cache.latest ?? ''))) throw error
      // A transient network failure must not turn a routine check into a
      // failure on an offline host: fall back to the last cached answer.
      latest = cache.latest
      manifest = { artifactSchema: cache.plan?.target?.artifactSchema ?? null }
      detail = {
        source: 'cache',
        checkedAt: cache.checkedAt ?? null,
        stale: true,
        warning: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const current = currentRelease.version
  const currentSchema = currentRelease.artifactSchema ?? null
  const targetSchema = typeof manifest?.artifactSchema === 'number' ? manifest.artifactSchema : null
  const schemaChanged = targetSchema !== null && currentSchema !== null && targetSchema !== currentSchema
  const available = current === null || compareReleaseVersions(latest, current) > 0
  const state = serviceState()
  const payload = {
    schema: 1,
    checkedAt: new Date().toISOString(),
    current,
    currentRoot,
    latest,
    updateAvailable: available,
    ...detail,
    plan: {
      prefix,
      layout,
      envFile,
      dataDir,
      backupDir,
      keep,
      service: { running: state.running, supervised: state.supervised },
      steps: ['resolve', 'verify', 'preflight', 'backup', 'stop', 'switch', 'doctor', 'start', 'health', 'prune', 'cleanup'],
      target: { version: latest, artifactSchema: targetSchema },
      schema: { current: currentSchema, target: targetSchema, changed: schemaChanged },
    },
  }
  // Offline/stale answers keep the original checkedAt, so a later online check
  // still refreshes the cache.
  if (detail.stale !== true) writeJson(checkPath, payload)
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    if (detail.source === 'cache') {
      logLine(`offline: cached check from ${detail.checkedAt ?? 'unknown'}`)
      if (detail.warning) logLine(`[WARN] network check failed: ${detail.warning}`)
    }
    logLine(`current ${current ?? 'unknown'} (${currentRoot})`)
    logLine(`target  ${latest} (${detail.source}${detail.repo ? ` ${detail.repo}` : ''})`)
    logLine(`plan    ${prefix} (${layout}); keep ${keep}`)
    logLine(`plan    env ${envFile ?? '(none; pass --env-file)'}`)
    logLine(`plan    backup ${backupDir}`)
    logLine(`plan    service ${state.running
      ? `running${state.supervised ? ' (supervisor)' : ''}`
      : 'stopped'}; steps ${payload.plan.steps.join(' → ')}`)
    logLine(`plan    schema ${currentSchema ?? '?'} → ${targetSchema ?? 'unknown'}`
      + `${schemaChanged ? '（目标可能包含数据库迁移；失败不自动回滚）' : ''}`)
    logLine(available
      ? `update available: run \`dsh-wfxm update --yes\`${detail.source === 'archive' ? ` (or add --archive ${detail.archive})` : ''}`
      : `already up to date (${current})`)
  }
  return available ? EXIT_UPDATE_AVAILABLE : 0
}

async function confirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((done) => rl.question(question, done))
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

async function execute() {
  if (!yes) {
    console.error('update: --yes is required to download, stop, switch and start')
    return 2
  }
  // A human at a TTY gets one last confirmation; scripts (`--yes` in CI or
  // `--no-confirm`) stay non-interactive.
  if (process.stdin.isTTY && !noConfirm) {
    const ok = await confirm(
      `update: stop the service, back up the data and switch to ${option('to', 'latest')}? [y/N] `,
    )
    if (!ok) {
      logLine('aborted')
      return 0
    }
  }
  const lock = acquireUpdateLock()
  logFile = join(updateDir, `update-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, 'Z')}.log`)
  try {
    const current = currentRelease.version
    logLine(`current ${current ?? 'unknown'} (${currentRoot})`)

    const resolved = await step('resolve', async () => {
      const target = await resolveArchive()
      if (current !== null && compareReleaseVersions(target.version, current) < 0) {
        throw new Error(`target ${target.version} is older than current ${current}; downgrades are not automated`)
      }
      return target
    })
    if (current !== null && resolved.version === current) {
      record('noop', 'PASS', `already at ${current}`)
      tidyAfterSuccess(current, resolved.source)
      return finish({ ok: true, noop: true, from: current, to: current }, 0)
    }

    const staged = await step('verify', async () => stageRelease(resolved))
    const preflightResult = await step('preflight', async () => preflight(staged.targetDir))
    for (const warning of preflightResult.warnings) logLine(`[WARN] compat: ${warning}`)

    const backup = await step('backup', async () => backupNow())
    const stagedVersion = resolved.version
    const descriptor = {
      from: { version: current, root: currentRoot },
      to: {
        version: stagedVersion,
        root: staged.targetDir,
        sha256: staged.sha256 ?? null,
        commit: staged.commit ?? null,
      },
      backup: backup.skipped === true ? null : backup.archive,
    }

    let stopped = { skipped: true, supervised: false }
    let switched = null
    let phase = 'stop'
    // Readiness must be newer than the switch, not older than the old process.
    const switchAt = Date.now()
    try {
      stopped = await step('stop', async () => stopService())
      phase = 'switch'
      switched = await step('switch', async () => {
        const from = readlinkSync(currentPath)
        switchCurrent(releaseLink(stagedVersion))
        return { from, to: releaseLink(stagedVersion) }
      })
      phase = 'doctor'
      await step('doctor', async () => doctorCheck(staged.targetDir))
      if (noRestart) {
        record('no-restart', 'PASS', 'current switched; start the service after verifying the new version')
        record('cleanup', 'PASS', tidyAfterSuccess(stagedVersion, resolved.source))
        return finish({ ok: true, rolledBack: false, stage: 'switched', ...descriptor, switched }, 0)
      }
      phase = 'start'
      await step('start', async () => startService(staged.targetDir, stopped.supervised === true))
      phase = 'health'
      await step('health', async () => waitForHealth(switchAt))
      phase = 'prune'
      const pruned = await step('prune', async () => pruneReleases())
      phase = 'cleanup'
      await step('cleanup', async () => tidyAfterSuccess(stagedVersion, resolved.source))
      return finish({ ok: true, rolledBack: false, stage: 'running', ...descriptor, switched, pruned }, 0)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logLine(`[FAIL] ${phase}: ${message}`)
      if (switched !== null) {
        try {
          switchCurrent(switched.from)
          record('rollback-switch', 'PASS', `current -> ${switched.from}`)
          const detail = startService(currentRoot, stopped.supervised === true)
          record('rollback-start', 'PASS', detail)
          return finish({
            ok: false,
            rolledBack: true,
            stage: 'rolled_back',
            error: message,
            ...descriptor,
            switched,
          }, 1)
        } catch (rollbackError) {
          const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          record('rollback-start', 'FAIL', rollbackMessage)
          logLine('update: the old version did not start either. Check logs, then restore a backup only if needed:')
          logLine('  dsh-wfxm update --restore-backup <path> --yes')
          return finish({
            ok: false,
            rolledBack: false,
            stage: 'rollback_failed',
            error: message,
            rollbackError: rollbackMessage,
            ...descriptor,
            switched,
          }, 1)
        }
      }
      if (stopped.skipped === false) {
        try {
          record('restart-old', 'PASS', startService(currentRoot, stopped.supervised === true))
        } catch (restartError) {
          record('restart-old', 'FAIL', restartError instanceof Error ? restartError.message : String(restartError))
        }
      }
      return finish({
        ok: false,
        rolledBack: false,
        stage: 'aborted',
        error: message,
        ...descriptor,
        switched,
      }, 1)
    }
  } finally {
    lock.release()
  }
}

async function restoreBackup() {
  const archive = resolve(option('restore-backup'))
  if (!yes) {
    console.error('update: --restore-backup requires --yes; it stops the service and overwrites the database')
    return 2
  }
  if (!existsSync(archive)) throw new Error(`backup archive not found: ${archive}`)
  const lock = acquireUpdateLock()
  logFile = join(updateDir, `update-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, 'Z')}-restore.log`)
  const staging = join(updateDir, `restore-${process.pid}`)
  try {
    await step('verify-backup', async () => {
      const sidecar = `${archive}.sha256`
      if (existsSync(sidecar)) {
        const expected = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]
        const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
        if (expected !== actual) throw new Error(`backup SHA256 mismatch: expected ${expected}, got ${actual}`)
        return 'sha256 ok'
      }
      return 'no .sha256 sidecar (skipped)'
    })
    const extracted = await step('extract', async () => {
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true, mode: 0o700 })
      const result = spawnSync('tar', ['-xzf', archive, '-C', staging], { encoding: 'utf8', timeout: 900_000 })
      if (result.status !== 0) throw new Error(`tar failed: ${tail(result)}`)
      if (!existsSync(join(staging, 'ops.sqlite'))) throw new Error('backup archive has no ops.sqlite')
      return readJson(join(staging, 'manifest.json')) ?? {}
    })
    const stopped = await step('stop', async () => stopService())
    await step('restore', async () => {
      const stamp = new Date().toISOString().replace(/[-:.]/g, '')
      for (const name of ['ops.sqlite', 'ops.sqlite-wal', 'ops.sqlite-shm']) {
        const live = join(dataDir, name)
        if (existsSync(live)) renameSync(live, `${live}.before-restore-${stamp}`)
      }
      cpSync(join(staging, 'ops.sqlite'), join(dataDir, 'ops.sqlite'))
      for (const name of ['memory', 'snapshots', 'outbox-files', 'media']) {
        if (existsSync(join(staging, name))) cpSync(join(staging, name), join(dataDir, name), { recursive: true })
      }
      return `restored into ${dataDir}; previous database kept as *.before-restore-${stamp}`
    })
    if (!noRestart) {
      const restartedAt = Date.now()
      await step('start', async () => startService(currentRoot, stopped.supervised === true))
      await step('health', async () => waitForHealth(restartedAt))
    }
    logLine('update: restored. Writes made after the backup point are now gone; config was not restored.')
    return finish({
      ok: true,
      stage: 'restored',
      restored: { archive, counts: extracted.counts ?? null, createdAt: extracted.createdAt ?? null },
    }, 0)
  } finally {
    rmSync(staging, { recursive: true, force: true })
    lock.release()
  }
}

try {
  const restore = option('restore-backup', null)
  if (restore !== null) process.exitCode = await restoreBackup()
  else if (has('check') || !yes) process.exitCode = await checkOnly()
  else process.exitCode = await execute()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  logLine(`update: ${message}`)
  process.exitCode = 1
}
