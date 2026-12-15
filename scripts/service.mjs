#!/usr/bin/env node
/**
 * Rootless service lifecycle (docs/16 §一之一).
 *
 * systemd is the production supervisor, but a fresh checkout must be runnable
 * by a normal user: no root, no /etc, no unit files. This wrapper only manages
 * the `serve.mjs` process and reuses its existing single-instance lock and
 * readiness file as the source of truth.
 *
 *   node scripts/service.mjs start|stop|restart|status|logs|run
 *
 * `DSH_WFXM_DATA_DIR` wins; source checkouts default to `.wfxm/serve`, releases
 * to the invoking user's data directory, matching `parseServeConfig`.
 * `serve.lock` still guarantees one writer per data dir.
 */

import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { defaultConfigFile, defaultDataDir, defaultEnvFile, isReleaseCheckout, userStateRoot } from './lib/paths.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { applyModelRoles, modelRoleWarnings } from './lib/model-roles.mjs'
import { guardEpipe } from './lib/stdio.mjs'
import { envForRender, readWfxmConfig, resolveWfxmConfig } from './lib/wfxm-config.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
guardEpipe()
// Match the legacy unit's UMask=0077: lock/readiness/db files stay owner-only.
process.umask(0o077)
const args = process.argv.slice(2)
const command = args[0] ?? 'status'
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

function defaultEnvFileForService() {
  return defaultEnvFile({
    env: process.env,
    roots: [repoRoot, dirname(repoRoot), dirname(dirname(repoRoot))],
  })
}
const envFile = option('env-file', defaultEnvFileForService())
const env = { ...loadEnvFile(envFile), ...process.env }
// dsh refuses a SOCKS `all_proxy`; drop it when an interactive shell leaks it
// into the daemon. HTTP(S)_PROXY remain untouched.
for (const key of ['all_proxy', 'ALL_PROXY']) {
  if (/^socks/i.test(env[key] ?? '')) delete env[key]
}
// Native modules (better-sqlite3) must load the system libstdc++; an editor or
// agent shell may export a private LD_LIBRARY_PATH that breaks them at startup.
delete env.LD_LIBRARY_PATH
delete env.LD_PRELOAD
const dataDir = defaultDataDir({
  release: isReleaseCheckout(repoRoot),
  repoRoot,
  env,
})
const lockPath = resolve(env['DSH_WFXM_LOCK'] ?? join(dataDir, 'serve.lock'))
const readinessPath = resolve(env['DSH_WFXM_READINESS'] ?? join(dataDir, 'readiness'))
const logPath = resolve(env['DSH_WFXM_SERVICE_LOG'] ?? join(dataDir, 'serve.log'))
const nodeBin = env['DSH_WFXM_NODE_BIN'] ?? process.execPath
const serveEntry = resolve(env['DSH_WFXM_SERVE_ENTRY'] ?? join(repoRoot, 'scripts', 'serve.mjs'))
const supervisorPath = resolve(env['DSH_WFXM_SUPERVISOR_STATE'] ?? join(dataDir, 'supervisor.json'))
const serviceEntry = fileURLToPath(import.meta.url)

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function readLock() {
  try {
    const value = JSON.parse(readFileSync(lockPath, 'utf8'))
    return typeof value?.pid === 'number' ? value : null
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

/** Atomic: `status` must never observe a half-written supervisor state. */
function writeSupervisor(state) {
  mkdirSync(dirname(supervisorPath), { recursive: true })
  const tmp = `${supervisorPath}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, supervisorPath)
}

function readSupervisor() {
  try {
    const value = JSON.parse(readFileSync(supervisorPath, 'utf8'))
    return typeof value?.pid === 'number' ? value : null
  } catch {
    return null
  }
}

function aliveSupervisor() {
  const state = readSupervisor()
  return state !== null && isAlive(state.pid) ? state : null
}

function readReadiness() {
  try {
    return JSON.parse(readFileSync(readinessPath, 'utf8'))
  } catch {
    return null
  }
}

/** The service loads native modules built for Node 24; fail loudly instead of SIGSEGV. */
function assertNode24() {
  const probe = spawnSync(nodeBin, ['-p', 'process.versions.node'], { encoding: 'utf8' })
  const version = probe.stdout?.trim() ?? ''
  const major = Number(version.split('.')[0])
  if (probe.status !== 0 || !Number.isFinite(major) || major < 24) {
    process.stdout.write(
      `error: ${nodeBin} is Node ${version || '(unknown)'}, need >= 24 ` +
        '(set DSH_WFXM_NODE_BIN to a Node 24 binary)\n',
    )
    return false
  }
  return true
}

function tailLog(lines) {
  if (!existsSync(logPath)) return ''
  const size = statSync(logPath).size
  const start = Math.max(0, size - 256 * 1024)
  const buffer = Buffer.alloc(size - start)
  const fd = openSync(logPath, 'r')
  try {
    readSync(fd, buffer, 0, buffer.length, start)
  } finally {
    closeSync(fd)
  }
  return buffer
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .slice(-lines)
    .join('\n')
}

function pairingHint(ready) {
  if (ready?.pairingRequired !== true) return
  let bound = false
  try {
    // status is an operator command; refresh the startup snapshot so a completed
    // /bind does not keep showing the first-run hint until the next restart.
    const dbPath = resolve(env.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite'))
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try { bound = db.prepare('SELECT COUNT(*) AS n FROM channel_bindings WHERE revoked_at IS NULL').get().n > 0 } finally { db.close() }
  } catch { /* keep the startup hint if the DB cannot be inspected */ }
  if (!bound) process.stdout.write('next: no Feishu user is bound; run `node scripts/pair.mjs` to mint /bind code\n')
}

/**
 * `update` writes its last read-only check here (docs/32 §4.2). Showing it in
 * `status` is the only "automatic" update surface we ship: a hint, never a run.
 */
function updateHint() {
  try {
    const stateRoot = userStateRoot(env)
    const check = JSON.parse(readFileSync(join(stateRoot, 'update', 'check.json'), 'utf8'))
    if (check?.updateAvailable !== true) return
    // The cache describes one release root; after a switch it is stale, and a
    // `status` run from another checkout must not advertise someone else's check.
    const ownRoot = realpathSync(repoRoot)
    if (typeof check.currentRoot !== 'string' || realpathSync(check.currentRoot) !== ownRoot) return
    const checkedAt = Date.parse(check.checkedAt)
    if (!Number.isFinite(checkedAt) || Date.now() - checkedAt > 7 * 24 * 3600_000) return
    process.stdout.write(
      `next: release ${check.latest} is available (checked ${check.checkedAt}); run \`dsh-wfxm update --yes\`\n`,
    )
  } catch {
    // No cached check (or an unreadable state dir) is not a status failure.
  }
}

function status() {
  const supervisor = aliveSupervisor()
  const holder = readLock()
  const ready = readReadiness()
  if (supervisor !== null) {
    process.stdout.write(
      `running supervisor ${supervisor.pid} child ${supervisor.childPid ?? 'starting'} ` +
        `restarts ${supervisor.restarts ?? 0}`,
    )
    if (holder !== null && isAlive(holder.pid)) process.stdout.write(` pid ${holder.pid}`)
    if (typeof supervisor.codeRoot === 'string' && supervisor.codeRoot !== repoRoot) {
      process.stdout.write(` from ${supervisor.codeRoot}`)
    }
    if (ready !== null) process.stdout.write(` ready at ${ready.at ?? 'unknown'}`)
    process.stdout.write(` (${dataDir})\n`)
    pairingHint(ready)
    updateHint()
    return 0
  }
  if (holder === null) {
    process.stdout.write(`not running (${dataDir})\n`)
    return 1
  }
  if (!isAlive(holder.pid)) {
    process.stdout.write(`not running (stale lock pid ${holder.pid})\n`)
    return 1
  }
  process.stdout.write(`running pid ${holder.pid} (direct)`)
  if (holder.startedAt) process.stdout.write(` since ${holder.startedAt}`)
  const holderRoot = codeRootOf(holder.pid)
  if (holderRoot !== null && holderRoot !== repoRoot) process.stdout.write(` from ${holderRoot}`)
  if (ready !== null) process.stdout.write(` ready at ${ready.at ?? 'unknown'}`)
  process.stdout.write(`\n`)
  pairingHint(ready)
  updateHint()
  return 0
}

async function waitUntil(predicate, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return false
}

/**
 * Every process that serves this data dir, whichever code root started it.
 * `serve.lock` already lives in the data dir, so a release from another
 * directory (or an older install) is still visible here; `supervisor.json`
 * adds the wrapper so `start` never wipes a live instance's state.
 */
function liveInstance() {
  const supervisor = aliveSupervisor()
  if (supervisor !== null) {
    return { kind: 'supervisor', pid: supervisor.pid, codeRoot: supervisor.codeRoot ?? null }
  }
  const holder = readLock()
  if (holder !== null && isAlive(holder.pid)) return { kind: 'serve', pid: holder.pid, codeRoot: null }
  return null
}

/** The code root a foreign pid runs from, so the two versions are distinguishable. */
function codeRootOf(pid) {
  try {
    return realpathSync(readlinkSync(`/proc/${pid}/cwd`))
  } catch {
    return null
  }
}

/** Exit code 3 matches docs/16 §五 and `serve.mjs`'s own refusal. */
function refuseBecauseRunning(instance) {
  const root = instance.codeRoot ?? codeRootOf(instance.pid)
  const from = root === null ? '' : ` from ${root}`
  process.stdout.write(
    `already running ${instance.kind} pid ${instance.pid}${from}; ` +
      `stop it first (\`service.mjs stop\`), then start again\n`,
  )
  return 3
}

async function startDirect() {
  const timeoutMs = Number(option('timeout', '60000'))
  if (!assertNode24()) return 1
  const existing = liveInstance()
  if (existing !== null) return refuseBecauseRunning(existing)
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dirname(logPath), { recursive: true })
  // A readiness file left by an earlier run must not make us report "ready"
  // before the new process passes its own eight startup steps.
  rmSync(readinessPath, { force: true })
  const logFd = openSync(logPath, 'a')
  const child = spawn(nodeBin, [serveEntry], {
    cwd: repoRoot,
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  })
  child.unref()
  closeSync(logFd)
  let exited = null
  child.once('exit', (code, signal) => {
    exited = { code, signal }
  })
  const ready = await waitUntil(() => {
    if (exited !== null) return true
    const current = readLock()
    return current?.pid === child.pid && readReadiness() !== null
  }, timeoutMs)
  if (exited !== null) {
    process.stdout.write(`failed to start (exit ${exited.code ?? exited.signal})\n`)
    const text = tailLog(20)
    if (text !== '') process.stdout.write(`${text}\n`)
    return 1
  }
  if (!ready) {
    process.stdout.write(`still starting after ${timeoutMs}ms -> ${logPath}\n`)
    return 1
  }
  process.stdout.write(`started pid ${child.pid} (${dataDir})\n`)
  pairingHint(readReadiness())
  return 0
}

async function startSupervised() {
  const timeoutMs = Number(option('timeout', '60000'))
  if (!assertNode24()) return 1
  // Probe before touching any state file: deleting a live instance's
  // supervisor.json/readiness is how two supervisors end up in one data dir.
  const existing = liveInstance()
  if (existing !== null) return refuseBecauseRunning(existing)
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dirname(logPath), { recursive: true })
  // A readiness file from an earlier run must not make `start` look ready
  // before the supervisor's first child passes its own eight startup steps.
  rmSync(readinessPath, { force: true })
  rmSync(supervisorPath, { force: true })
  const child = spawn(nodeBin, [serviceEntry, 'supervise'], {
    cwd: repoRoot,
    env,
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const ready = await waitUntil(() => {
    const state = readSupervisor()
    return state?.pid === child.pid && readReadiness() !== null
  }, timeoutMs)
  if (!ready) {
    process.stdout.write(`supervisor did not become ready after ${timeoutMs}ms -> ${logPath}\n`)
    return 1
  }
  const state = readSupervisor()
  process.stdout.write(
    `supervised pid ${state?.pid ?? child.pid} child ${state?.childPid ?? 'starting'} (${dataDir})\n`,
  )
  pairingHint(readReadiness())
  return 0
}

async function start() {
  return args.includes('--supervise') ? startSupervised() : startDirect()
}

/**
 * Supervise `serve.mjs` without systemd: restart on unexpected exit with
 * exponential backoff, and stop the child gracefully on SIGTERM/SIGINT.
 * Exit code 3 means another instance already holds `serve.lock`; retrying would
 * only flap, so the supervisor gives up and reports the same code.
 */
async function supervise() {
  if (!assertNode24()) return 1
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(dirname(logPath), { recursive: true })
  mkdirSync(dirname(supervisorPath), { recursive: true })
  // A second supervisor must not overwrite the state of a live one.
  const other = liveInstance()
  if (other !== null) {
    appendFileSync(
      logPath,
      `${new Date().toISOString()} supervise:already-running ${other.kind} pid ${other.pid}\n`,
    )
    return 3
  }
  const state = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    childPid: null,
    restarts: 0,
    dataDir,
    codeRoot: repoRoot,
  }
  writeSupervisor(state)
  const logFd = openSync(logPath, 'a')
  let stopping = false
  let child = null
  let exit = null

  const stopChild = async () => {
    if (child === null || !isAlive(child.pid)) return
    try {
      child.kill('SIGTERM')
    } catch {
      // The child may exit between the liveness check and the signal.
    }
    const deadline = Date.now() + 30_000
    while (isAlive(child.pid) && Date.now() < deadline) await sleep(100)
    if (isAlive(child.pid)) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Same race as above.
      }
    }
  }
  const finish = async (code) => {
    await stopChild()
    rmSync(supervisorPath, { force: true })
    closeSync(logFd)
    return code
  }
  const onSignal = () => {
    stopping = true
    if (child !== null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // The loop observes `stopping` and performs the final wait.
      }
    }
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)

  const launch = () => {
    exit = null
    child = spawn(nodeBin, [serveEntry], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', logFd, logFd],
    })
    state.childPid = child.pid ?? null
    writeSupervisor(state)
    child.once('exit', (code, signal) => {
      exit = { code, signal }
    })
  }

  launch()
  while (true) {
    while (exit === null && !stopping) await sleep(100)
    if (stopping) return finish(0)
    const code = exit.code
    if (code === 3) {
      appendFileSync(logPath, `${new Date().toISOString()} supervise:already-running\n`)
      return finish(3)
    }
    // The previous child's readiness must not mask the restart window.
    rmSync(readinessPath, { force: true })
    state.restarts += 1
    writeSupervisor(state)
    const delay = Math.min(1000 * 2 ** (state.restarts - 1), 30_000)
    appendFileSync(
      logPath,
      `${new Date().toISOString()} supervise:restart ${state.restarts} in ${delay}ms ` +
        `(exit ${code ?? exit.signal})\n`,
    )
    const deadline = Date.now() + delay
    while (!stopping && Date.now() < deadline) await sleep(100)
    if (stopping) return finish(0)
    launch()
  }
}

async function stop() {
  const supervisor = aliveSupervisor()
  if (supervisor !== null) {
    process.kill(supervisor.pid, 'SIGTERM')
    const stopped = await waitUntil(() => !isAlive(supervisor.pid), 35_000, 200)
    if (!stopped) {
      process.stdout.write(`stop timed out, sending SIGKILL to supervisor ${supervisor.pid}\n`)
      try {
        process.kill(supervisor.pid, 'SIGKILL')
      } catch {
        // The supervisor may exit between the timeout and the kill.
      }
      await waitUntil(() => !isAlive(supervisor.pid), 5_000, 100)
    }
    // The supervisor stops its child during the same signal; this is only a
    // last resort if the child outlived it.
    const lingering = readLock()
    if (lingering !== null && isAlive(lingering.pid)) {
      try {
        process.kill(lingering.pid, 'SIGKILL')
      } catch {
        // Same race as above.
      }
      await waitUntil(() => !isAlive(lingering.pid), 5_000, 100)
    }
    rmSync(supervisorPath, { force: true })
    process.stdout.write(`stopped supervisor ${supervisor.pid}\n`)
    return 0
  }
  const holder = readLock()
  if (holder === null) {
    process.stdout.write(`not running (${dataDir})\n`)
    return 0
  }
  if (!isAlive(holder.pid)) {
    process.stdout.write(`not running (stale lock pid ${holder.pid})\n`)
    return 0
  }
  process.kill(holder.pid, 'SIGTERM')
  const stopped = await waitUntil(() => !isAlive(holder.pid), 30_000, 200)
  if (!stopped) {
    process.stdout.write(`stop timed out, sending SIGKILL to ${holder.pid}\n`)
    try {
      process.kill(holder.pid, 'SIGKILL')
    } catch {
      // The process may exit between the timeout and the kill.
    }
    await waitUntil(() => !isAlive(holder.pid), 5_000, 100)
  }
  if (isAlive(holder.pid)) {
    process.stdout.write(`still running pid ${holder.pid}\n`)
    return 1
  }
  process.stdout.write(`stopped pid ${holder.pid}\n`)
  return 0
}

function run() {
  if (!assertNode24()) return 1
  return new Promise((done) => {
    const child = spawn(nodeBin, [serveEntry], {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
    })
    child.once('exit', (code, signal) => {
      done(code ?? (signal === null ? 1 : 0))
    })
  })
}

function logs() {
  const lines = Number(option('lines', '100'))
  const text = tailLog(Number.isFinite(lines) && lines > 0 ? lines : 100)
  process.stdout.write(text === '' ? `${logPath} is empty\n` : `${text}\n`)
  return 0
}

function usage() {
  process.stdout.write(
    [
      'usage: node scripts/service.mjs <start|stop|restart|status|logs|run> [options]',
      '',
      '  --supervise        start a supervisor that restarts serve.mjs on exit',
      '  --env-file <path>  KEY=VALUE file (default: <config>/serve.env or the install layout)',
      '  --timeout <ms>     start readiness timeout (default 60000)',
      '  --lines <n>        logs tail lines (default 100)',
      '  --no-config        restart without validating/rendering wfxm.yaml first',
      '',
      `  data dir   ${dataDir}`,
      `  log file   ${logPath}`,
      `  env file   ${envFile ?? '(none)'}`,
      `  node bin   ${nodeBin}`,
    ].join('\n') + '\n',
  )
  return 0
}

/**
 * `service restart` picks up `wfxm.yaml` changes before touching the process.
 * Validation runs first so a typo cannot stop a healthy service; the restart is
 * then re-executed so rendered path changes (data dir, credentials) take effect.
 */
async function applyConfigBeforeRestart() {
  if (args.includes('--no-config')) return false
  const yamlFile = defaultConfigFile({ env, envFile })
  if (!existsSync(yamlFile)) return false
  // The pre-render supervisor tells the re-exec how to start the new instance;
  // after a dataDir change its state file lives under another directory.
  const supervised = aliveSupervisor() !== null
  const configScript = join(repoRoot, 'scripts', 'config.mjs')
  // Hand the child the same merged env the service sees, so fields the yaml
  // leaves out (dataDir, credentials) keep their current serve.env value while
  // fields it does set win over a stale serve.env copy.
  const spawnOptions = { cwd: repoRoot, env, encoding: 'utf8', timeout: 120_000 }
  const valid = spawnSync(process.execPath,
    [configScript, 'validate', '--json', '--file', yamlFile], spawnOptions)
  if (valid.status !== 0) {
    process.stderr.write(valid.stderr || valid.stdout || '')
    console.error(`service: 配置校验失败，未重启（${yamlFile}）`)
    process.exit(2)
  }
  const rendered = spawnSync(process.execPath,
    [configScript, 'render', '--file', yamlFile,
      ...(envFile === null ? [] : ['--env-file', envFile])], spawnOptions)
  if (rendered.status !== 0) {
    process.stderr.write(rendered.stderr || rendered.stdout || '')
    console.error('service: 配置渲染失败，未重启')
    process.exit(1)
  }
  process.stdout.write(`config ${yamlFile} → ${envFile ?? '(default serve.env)'}\n`)
  // Models live in wfxm.yaml and take effect through the dsh profile patches.
  // Applying them here keeps "edit config + restart" as the only path.
  try {
    const read = readWfxmConfig({ file: yamlFile, env })
    const resolved = resolveWfxmConfig(read.fileConfig, { env: envForRender(read.fileConfig, env), repoRoot })
    const dshHome = resolve(env.DSH_HOME?.trim()
      || resolved.config.runtime?.dshHome
      || join(env.HOME?.trim() || homedir(), '.dsh'))
    const models = applyModelRoles(resolved.config, { dshHome })
    if (models.applied.length > 0) {
      process.stdout.write(`models ${models.applied.join(',')} 已应用（${dshHome}）\n`)
    }
    for (const warning of modelRoleWarnings(models)) {
      process.stderr.write(`[WARN] ${warning}\n`)
    }
  } catch (error) {
    console.error(`service: 应用模型配置失败，未重启：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  // Paths in this process still come from the previous serve.env. Stop that
  // instance now: the re-exec resolves data/lock paths from the freshly
  // rendered file and would otherwise start a second instance next to it.
  if (liveInstance() !== null) {
    const code = await stop()
    if (code !== 0) {
      console.error('service: 旧配置的实例未能停止，未重启')
      process.exit(code)
    }
  }
  return { supervised }
}

const handlers = {
  start,
  stop,
  supervise,
  restart: async () => {
    // `restart` is the human "I edited wfxm.yaml" path: validate + render
    // first, then re-exec so the new data/channel/credential paths apply.
    const applied = await applyConfigBeforeRestart()
    if (applied !== false) {
      const result = spawnSync(process.execPath, [
        fileURLToPath(import.meta.url), 'restart', '--no-config',
        ...(applied.supervised ? ['--supervise'] : []),
        ...(envFile === null ? [] : ['--env-file', envFile]),
      ], { stdio: 'inherit', env: process.env })
      return result.status ?? 1
    }
    const useSupervisor = args.includes('--supervise') || aliveSupervisor() !== null
    const code = await stop()
    if (code !== 0) return code
    return useSupervisor ? startSupervised() : startDirect()
  },
  status,
  logs,
  run,
  '--help': usage,
  help: usage,
}

const handler = handlers[command]
if (handler === undefined) {
  process.stdout.write(`unknown command: ${command}\n`)
  usage()
  process.exitCode = 1
} else {
  try {
    process.exitCode = await handler()
  } catch (error) {
    process.stdout.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
