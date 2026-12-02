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
 * Paths default under `DSH_WFXM_DATA_DIR` (`.wfxm/serve` when unset), matching
 * `parseServeConfig`; `serve.lock` still guarantees one writer per data dir.
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const command = args[0] ?? 'status'
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

function defaultEnvFile() {
  const local = join(repoRoot, '.wfxm', 'serve.env')
  if (existsSync(local)) return local
  const user = join(homedir(), '.config', 'dsh-wfxm', 'serve.env')
  return existsSync(user) ? user : null
}

/** Minimal KEY=VALUE loader; quotes stripped, no expansion, process env wins. */
function loadEnvFile(path) {
  const values = {}
  if (path === null || !existsSync(path)) return values
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const index = text.indexOf('=')
    if (index < 1) continue
    const key = text.slice(0, index).trim()
    let value = text.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

const envFile = option('env-file', defaultEnvFile())
const env = { ...loadEnvFile(envFile), ...process.env }
const dataDir = resolve(env['DSH_WFXM_DATA_DIR'] ?? join(repoRoot, '.wfxm', 'serve'))
const lockPath = resolve(env['DSH_WFXM_LOCK'] ?? join(dataDir, 'serve.lock'))
const readinessPath = resolve(env['DSH_WFXM_READINESS'] ?? join(dataDir, 'readiness'))
const logPath = resolve(env['DSH_WFXM_SERVICE_LOG'] ?? join(dataDir, 'serve.log'))
const nodeBin = env['DSH_WFXM_NODE_BIN'] ?? process.execPath
const serveEntry = join(repoRoot, 'scripts', 'serve.mjs')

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

function status() {
  const holder = readLock()
  if (holder === null) {
    process.stdout.write(`not running (${dataDir})\n`)
    return 1
  }
  if (!isAlive(holder.pid)) {
    process.stdout.write(`not running (stale lock pid ${holder.pid})\n`)
    return 1
  }
  const ready = readReadiness()
  process.stdout.write(`running pid ${holder.pid}`)
  if (holder.startedAt) process.stdout.write(` since ${holder.startedAt}`)
  if (ready !== null) process.stdout.write(` ready at ${ready.at ?? 'unknown'}`)
  process.stdout.write(`\n`)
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

async function start() {
  const timeoutMs = Number(option('timeout', '60000'))
  if (!assertNode24()) return 1
  const holder = readLock()
  if (holder !== null && isAlive(holder.pid)) {
    process.stdout.write(`already running pid ${holder.pid}\n`)
    return 0
  }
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
  return 0
}

async function stop() {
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
      '  --env-file <path>  KEY=VALUE file (default: .wfxm/serve.env if present)',
      '  --timeout <ms>     start readiness timeout (default 60000)',
      '  --lines <n>        logs tail lines (default 100)',
      '',
      `  data dir   ${dataDir}`,
      `  log file   ${logPath}`,
      `  env file   ${envFile ?? '(none)'}`,
      `  node bin   ${nodeBin}`,
    ].join('\n') + '\n',
  )
  return 0
}

const handlers = {
  start,
  stop,
  restart: async () => {
    const code = await stop()
    return code === 0 ? start() : code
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
