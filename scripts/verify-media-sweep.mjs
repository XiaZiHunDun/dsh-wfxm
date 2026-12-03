#!/usr/bin/env node
/**
 * docs/25 H-6: generated media TTL + water-mark sweep.
 *
 * Run: node scripts/verify-media-sweep.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mediaCleanupLogOf, mediaDirOf, sweepMedia } from './media.mjs'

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

const root = mkdtempSync(join(tmpdir(), 'media-sweep-'))
const now = new Date('2026-12-03T00:00:00.000Z').getTime()

function dayDir(name, bytes, mtime) {
  const dir = join(root, 'media', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'image.png'), 'x'.repeat(bytes))
  utimesSync(dir, mtime / 1000, mtime / 1000)
  utimesSync(join(dir, 'image.png'), mtime / 1000, mtime / 1000)
  return dir
}

const oldDir = dayDir('2026-10-01', 10, now - 40 * 86_400_000)
const freshDir = dayDir('2026-12-02', 10, now - 1 * 86_400_000)

check('mediaDirOf honors DSH_WFXM_MEDIA_DIR', () => (
  mediaDirOf({ DSH_WFXM_MEDIA_DIR: '/tmp/custom-media' }) === '/tmp/custom-media'
  && mediaDirOf({ DSH_WFXM_DATA_DIR: '/tmp/data' }) === '/tmp/data/media'
))

check('cleanup log defaults to <dataDir>/media-cleanup.log', () => (
  mediaCleanupLogOf({ DSH_WFXM_DATA_DIR: '/tmp/data' }) === '/tmp/data/media-cleanup.log'
))

check('dry run selects expired media and removes nothing', () => {
  const result = sweepMedia({ dir: join(root, 'media'), now, days: 30, maxBytes: 1_000_000 })
  return result.dryRun
    && result.remove.length === 1
    && result.remove[0].path === oldDir
    && existsSync(oldDir)
    && existsSync(freshDir)
})

check('--apply removes the expired day and writes an audit line', () => {
  const logPath = join(root, 'media-cleanup.log')
  const result = sweepMedia({ dir: join(root, 'media'), now, days: 30, maxBytes: 1_000_000, apply: true, logPath })
  const line = JSON.parse(readFileSync(logPath, 'utf8').trim())
  return !result.dryRun
    && result.removed.length === 1
    && !existsSync(oldDir)
    && existsSync(freshDir)
    && line.reason === 'expired'
    && line.path === oldDir
})

check('water mark sweeps the oldest day even when fresh', () => {
  const dir = join(root, 'quota')
  mkdirSync(join(dir, 'a'), { recursive: true })
  mkdirSync(join(dir, 'b'), { recursive: true })
  writeFileSync(join(dir, 'a', 'image.png'), 'x'.repeat(600))
  writeFileSync(join(dir, 'b', 'image.png'), 'x'.repeat(600))
  const plan = sweepMedia({ dir, now, days: 30, maxBytes: 700 })
  return plan.remove.length === 1 && plan.remove[0].path === join(dir, 'a')
})

check('a missing media directory is a no-op', () => {
  const result = sweepMedia({ dir: join(root, 'absent'), now })
  return result.remove.length === 0 && result.removed.length === 0
})

console.log(`\n${pass} passed, ${fail} failed`)
assert.equal(fail, 0)
