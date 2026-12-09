#!/usr/bin/env node
/**
 * Container healthcheck: readiness alone is a stale file after SIGKILL, so
 * require a live PID and matching single-instance lock. No network port exists
 * for the default core service.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const dataDir = process.env.DSH_WFXM_DATA_DIR || '/data'
const readinessPath = process.env.DSH_WFXM_READINESS || join(dataDir, 'readiness')
const lockPath = process.env.DSH_WFXM_LOCK || join(dataDir, 'serve.lock')

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const readiness = readJson(readinessPath)
const lock = readJson(lockPath)
if (!alive(readiness?.pid) || !alive(lock?.pid) || readiness.pid !== lock.pid) {
  console.error(`unhealthy: readiness/lock PID mismatch or process not alive (${readiness?.pid ?? 'none'}/${lock?.pid ?? 'none'})`)
  process.exit(1)
}
console.log(`healthy: serve pid ${readiness.pid}, channel ${readiness.channel ?? 'unknown'}`)
