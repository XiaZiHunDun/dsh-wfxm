#!/usr/bin/env node
/**
 * Test stub for `verify-service.mjs` (docs/16 §1.1).
 *
 * It mimics only the contract `service.mjs` relies on: write `serve.lock` and
 * `readiness`, stay alive until SIGTERM, and optionally exit with a scripted
 * code per launch via `STUB_EXIT_SEQUENCE` (`1,1,0` = fail twice, then serve).
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const dataDir = resolve(process.env.DSH_WFXM_DATA_DIR ?? '.')
const lockPath = resolve(process.env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock'))
const readinessPath = resolve(process.env.DSH_WFXM_READINESS ?? join(dataDir, 'readiness'))
const counterPath = join(dataDir, 'stub-runs')

mkdirSync(dataDir, { recursive: true })
mkdirSync(dirname(lockPath), { recursive: true })

if (process.env.STUB_ENV_FILE !== undefined) {
  writeFileSync(process.env.STUB_ENV_FILE, JSON.stringify(process.env))
}

let runs = 0
try {
  runs = Number(readFileSync(counterPath, 'utf8')) || 0
} catch {
  // First launch.
}
runs += 1
writeFileSync(counterPath, String(runs))

const sequence = (process.env.STUB_EXIT_SEQUENCE ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item !== '')
  .map(Number)
const code = sequence[runs - 1] ?? 0
if (code !== 0) process.exit(code)

// `wx` matches acquireInstanceLock: a stale lock must be an explicit failure.
writeFileSync(
  lockPath,
  `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
  { flag: 'wx' },
)
mkdirSync(dirname(readinessPath), { recursive: true })
writeFileSync(
  readinessPath,
  `${JSON.stringify({
    stub: true,
    at: new Date().toISOString(),
    ...(process.env.STUB_PAIRING_REQUIRED === '1' ? { pairingRequired: true } : {}),
  })}\n`,
)

const stop = () => {
  rmSync(lockPath, { force: true })
  rmSync(readinessPath, { force: true })
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

setInterval(() => {}, 60_000)
