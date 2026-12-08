/**
 * docs/25 H-6: generated media lifecycle.
 *
 *   node scripts/media.mjs sweep [--days=30] [--max-bytes=2147483648] [--apply]
 *
 * `media/` holds images produced by `image_generate`. It is backed up, but it
 * is not unbounded: the same TTL + water-mark sweep as attachments applies, and
 * every removal appends one JSON line to `<dataDir>/media-cleanup.log`.
 * Default is a dry run; pass `--apply` to remove.
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  applySweep,
  planSweep,
  DEFAULT_RETENTION_DAYS,
} from './attachments.mjs'
import { defaultDataDir } from './lib/paths.mjs'

export const DEFAULT_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024

function dataDirOf(env = process.env) {
  return defaultDataDir({ env })
}

export function mediaDirOf(env = process.env) {
  return env.DSH_WFXM_MEDIA_DIR?.trim() || join(dataDirOf(env), 'media')
}

export function mediaCleanupLogOf(env = process.env) {
  return env.DSH_WFXM_MEDIA_CLEANUP_LOG?.trim() || join(dataDirOf(env), 'media-cleanup.log')
}

function parseBytes(raw, fallback) {
  if (raw === undefined || raw === '') return fallback
  const match = /^(\d+)([kmg]b?)?$/i.exec(raw.trim())
  if (match === null) return fallback
  const value = Number(match[1])
  const unit = (match[2] ?? '').toLowerCase()
  if (unit.startsWith('k')) return value * 1024
  if (unit.startsWith('m')) return value * 1024 * 1024
  if (unit.startsWith('g')) return value * 1024 * 1024 * 1024
  return value
}

export function sweepMedia(options = {}) {
  const dir = options.dir ?? mediaDirOf()
  const days = options.days ?? DEFAULT_RETENTION_DAYS
  const maxBytes = options.maxBytes ?? DEFAULT_MEDIA_MAX_BYTES
  const now = options.now ?? Date.now()
  const logPath = options.logPath ?? mediaCleanupLogOf()
  if (!existsSync(dir)) return { dir, remove: [], removed: [], dryRun: options.apply !== true }
  const plan = planSweep(dir, { days, maxBytes, now })
  if (options.apply !== true) {
    return { dir, remove: plan.remove, removed: [], dryRun: true }
  }
  const removed = applySweep(dir, plan.remove, { logPath, now })
  return { dir, remove: plan.remove, removed, dryRun: false }
}

function main(argv) {
  const args = argv.slice(2)
  if (args[0] !== 'sweep') {
    console.error('usage: node scripts/media.mjs sweep [--days=30] [--max-bytes=2GB] [--apply]')
    process.exit(2)
  }
  const option = (name, fallback) => {
    const prefix = `--${name}=`
    const found = args.find((item) => item.startsWith(prefix))
    return found === undefined ? fallback : found.slice(prefix.length)
  }
  const daysRaw = option('days', String(DEFAULT_RETENTION_DAYS))
  const days = Number(daysRaw)
  if (!Number.isInteger(days) || days < 0) {
    console.error(`media: invalid --days=${daysRaw}`)
    process.exit(2)
  }
  const maxBytes = parseBytes(option('max-bytes', ''), DEFAULT_MEDIA_MAX_BYTES)
  const dirRaw = option('dir', '')
  const result = sweepMedia({
    ...(dirRaw === '' ? {} : { dir: resolve(dirRaw) }),
    days,
    maxBytes,
    apply: args.includes('--apply'),
  })
  const lines = [
    `media: ${result.dir}`,
    `sweep: ${result.remove.length} selected${result.dryRun ? ' (dry run)' : `, ${result.removed.length} removed`}`,
    ...result.remove.map((entry) => `  ${entry.reason}  ${entry.path}`),
  ]
  console.log(lines.join('\n'))
}

const invoked = process.argv[1] === undefined ? '' : pathToFileURL(resolve(process.argv[1])).href
if (import.meta.url === invoked) main(process.argv)
