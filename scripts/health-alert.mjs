#!/usr/bin/env node
/**
 * Out-of-process health alert (docs/16 §12.29).
 *
 * The service itself cannot report its own death, so a systemd timer runs this
 * script: if `dsh-wfxm` is not active it sends one Feishu message to the owner's
 * chat, then stays quiet for a cooldown so a crash loop does not spam.
 *
 * P7-5: the same timer drains `<release root>/notify/` — release-gate failures
 * may be queued by maintenance jobs (which run without Feishu credentials) and sent
 * here on the next tick.
 *
 * Exported pieces are dependency-injected so the unit test never touches
 * systemd, Feishu, or the production DB.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { drainNotifications } from './lib/notify-spool.mjs'
import { defaultDataDir } from './lib/paths.mjs'

export const DEFAULT_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_MODEL_WINDOW_MS = 10 * 60_000
export const DEFAULT_MODEL_THRESHOLD = 3
/** 前台模型失败在 `route_decisions.reason` 里的稳定前缀（切片 S-AY）。 */
export const MODEL_REASON_PREFIX = 'orchestrator-fallback: model-'
const UNIT = 'dsh-wfxm'

export function buildText(state, target = hostname(), now = new Date(), hint = `journalctl -u ${UNIT} -n 50 --no-pager`) {
  return [
    `[服务告警] ${UNIT} 当前状态：${state}（${target}）`,
    `时间：${now.toISOString()}`,
    `请检查：${hint}`,
  ].join('\n')
}

/**
 * Slice S-BJ: the remediation hint must match how the service is deployed.
 * A rootless supervisor has no journald unit (`serve.lock` marks it), so
 * `journalctl -u dsh-wfxm` would send the owner to an empty journal.
 */
export function serviceHint(dataDir, env = process.env) {
  const lockPath = env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock')
  if (!existsSync(lockPath)) return `journalctl -u ${UNIT} -n 50 --no-pager`
  const release = env.DSH_WFXM_RELEASE ?? '/opt/dsh-wfxm/current'
  return `node ${release}/scripts/service.mjs logs`
}

/**
 * Slice S-AY: the model-quota incident left the owner with no signal — the
 * service stayed active while every decision turn failed. The message names
 * the window, the count, the stable codes and how to see the raw rows.
 */
export function buildModelText(
  summary,
  target = hostname(),
  now = new Date(),
  windowMs = DEFAULT_MODEL_WINDOW_MS,
  threshold = DEFAULT_MODEL_THRESHOLD,
) {
  const minutes = Math.max(1, Math.round(windowMs / 60_000))
  const kinds = Object.entries(summary.kinds ?? {})
    .sort((left, right) => right[1] - left[1])
    .slice(0, 4)
    .map(([kind, count]) => `${kind} ×${count}`)
  return [
    `[模型告警] 最近 ${minutes} 分钟前台模型失败 ${summary.total} 次（阈值 ${threshold}，${target}）`,
    `分布：${kinds.length === 0 ? '未分类' : kinds.join('、')}`,
    `时间：${now.toISOString()}`,
    '请检查：模型配额 / 凭据 / 上游状态；明细见 route_decisions.reason 以 `orchestrator-fallback: model-` 开头',
  ].join('\n')
}

/**
 * Send only when the service is unhealthy, and at most once per cooldown for
 * the same state. A different failure state (e.g. failed → inactive) notifies
 * immediately: it is new information.
 */
export function shouldSend(previous, nowMs, cooldownMs = DEFAULT_COOLDOWN_MS) {
  if (previous === null) return true
  const last = typeof previous.sentAtMs === 'number' ? previous.sentAtMs : 0
  return nowMs - last >= cooldownMs
}

export function readState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function writeState(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

/** Last chat the service talked to; `threads` is the most stable source. */
export function readChatId(dbPath) {
  if (!existsSync(dbPath)) return null
  try {
    // Imported lazily: the unit test does not need node:sqlite.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare('SELECT chat_id FROM threads ORDER BY rowid DESC LIMIT 1').get()
      return typeof row?.chat_id === 'string' && row.chat_id !== '' ? row.chat_id : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export async function runHealthAlert(deps) {
  const nowMs = deps.nowMs ?? Date.now()
  const state = deps.checkService()
  if (state === 'active') return { status: 'healthy', sent: false }

  const previous = readState(deps.statePath)
  const sameState = previous !== null && previous.state === state
  if (sameState && !shouldSend(previous, nowMs, deps.cooldownMs)) {
    return { status: 'cooldown', sent: false }
  }

  const chatId = deps.loadChatId()
  if (chatId === null) return { status: 'no-chat', sent: false }

  await deps.send(buildText(state, deps.target, new Date(nowMs), deps.hint?.()), chatId)
  writeState(deps.statePath, { state, sentAtMs: nowMs })
  return { status: 'sent', sent: true }
}

/** `orchestrator-fallback: model-quota` → `model-quota`; suffix after `;` is extra audit. */
export function modelFailureKind(reason) {
  const head = String(reason).split(';')[0].trim()
  const match = head.match(/^orchestrator-fallback:\s*(model-[a-z-]+)$/)
  return match === null ? 'model-error' : match[1]
}

/**
 * Read-only count over `route_decisions` in `[sinceIso, untilIso]`.
 * Returns `null` when the DB is missing/unreadable so the caller can say so
 * instead of treating "cannot read" as "no failures".
 */
export function countModelFailures(dbPath, { sinceIso, untilIso }) {
  if (!existsSync(dbPath)) return null
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db.prepare(
        `SELECT reason, COUNT(*) AS n FROM route_decisions
          WHERE reason LIKE ?
            AND created_at >= ? AND created_at <= ?
          GROUP BY reason`,
      ).all(`${MODEL_REASON_PREFIX}%`, sinceIso, untilIso)
      const kinds = {}
      let total = 0
      for (const row of rows) {
        const kind = modelFailureKind(row.reason)
        const count = Number(row.n) || 0
        total += count
        kinds[kind] = (kinds[kind] ?? 0) + count
      }
      return { total, kinds }
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/**
 * Slice S-AY: one message when the model keeps failing while the service is
 * alive. Same cooldown contract as the service alert, but its own state file so
 * a crash alert cannot silence a quota alert.
 */
export async function runModelAlert(deps) {
  const nowMs = deps.nowMs ?? Date.now()
  const windowMs = deps.windowMs ?? DEFAULT_MODEL_WINDOW_MS
  const threshold = deps.threshold ?? DEFAULT_MODEL_THRESHOLD
  const summary = deps.countFailures({
    sinceIso: new Date(nowMs - windowMs).toISOString(),
    untilIso: new Date(nowMs).toISOString(),
  })
  if (summary === null) return { status: 'no-db', sent: false, count: 0 }
  if (summary.total < threshold) {
    return { status: 'below-threshold', sent: false, count: summary.total }
  }

  const previous = readState(deps.statePath)
  if (previous !== null && !shouldSend(previous, nowMs, deps.cooldownMs)) {
    return { status: 'cooldown', sent: false, count: summary.total }
  }

  const chatId = deps.loadChatId()
  if (chatId === null) return { status: 'no-chat', sent: false, count: summary.total }

  await deps.send(
    buildModelText(summary, deps.target, new Date(nowMs), windowMs, threshold),
    chatId,
  )
  writeState(deps.statePath, {
    state: 'model-failures',
    sentAtMs: nowMs,
    count: summary.total,
  })
  return { status: 'sent', sent: true, count: summary.total }
}

function systemctlIsActive() {
  const run = spawnSync('systemctl', ['is-active', UNIT], { encoding: 'utf8' })
  const value = (run.stdout ?? '').trim()
  return value === '' ? 'unknown' : value
}

/** Rootless supervisor writes `serve.lock`; treat a live pid as active. */
export function isRootlessServiceRunning(dataDir) {
  const lockPath = process.env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock')
  try {
    const value = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (typeof value?.pid !== 'number') return false
    try {
      process.kill(value.pid, 0)
      return true
    } catch (error) {
      return error?.code === 'EPERM'
    }
  } catch {
    return false
  }
}

function serviceIsActive(dataDir) {
  const unit = systemctlIsActive()
  if (unit === 'active') return 'active'
  return isRootlessServiceRunning(dataDir) ? 'active' : unit
}

async function sendFeishu(text, chatId, env = process.env) {
  const release = env.DSH_WFXM_RELEASE ?? '/opt/dsh-wfxm/current'
  const { loadFeishuCredentials } = await import(join(release, 'plugins/feishu/lib/credentials.js'))
  // Production keeps credentials outside $HOME (ProtectHome=yes); the main
  // service gets the same two paths via /etc/dsh-wfxm/env.
  const credentials = loadFeishuCredentials({
    ...env.DSH_WFXM_FEISHU_CONFIG === undefined ? {} : { configPath: env.DSH_WFXM_FEISHU_CONFIG },
    ...env.DSH_WFXM_CREDENTIALS === undefined ? {} : { credentialsPath: env.DSH_WFXM_CREDENTIALS },
  })
  const base = env.DSH_WFXM_FEISHU_BASE
    ?? (credentials.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')

  const tokenResponse = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret }),
  })
  const tokenBody = await tokenResponse.json()
  if (!tokenResponse.ok || typeof tokenBody?.tenant_access_token !== 'string') {
    throw new Error(`tenant_access_token failed: ${tokenResponse.status}`)
  }

  const messageResponse = await fetch(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokenBody.tenant_access_token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }),
  })
  if (!messageResponse.ok) throw new Error(`send failed: ${messageResponse.status}`)
}

async function main() {
  const dataDir = defaultDataDir({ env: process.env })
  const cooldownMinutes = Number(process.env.DSH_WFXM_HEALTH_ALERT_MINUTES ?? '30')
  const cooldownMs = Number.isFinite(cooldownMinutes) ? cooldownMinutes * 60_000 : DEFAULT_COOLDOWN_MS
  const modelWindowMinutes = Number(process.env.DSH_WFXM_MODEL_ALERT_MINUTES ?? '10')
  const modelThreshold = Number(process.env.DSH_WFXM_MODEL_ALERT_THRESHOLD ?? '3')
  const loadChatId = () => process.env.DSH_WFXM_HEALTH_CHAT_ID ?? readChatId(join(dataDir, 'ops.sqlite'))
  const send = (text, chatId) => sendFeishu(text, chatId)

  // P7-5：发布用户没有飞书凭据，门禁失败通知在这里代发；发送失败不记状态，下一轮重试。
  const notify = await drainNotifications({
    dir: process.env.DSH_WFXM_NOTIFY_DIR ?? '/opt/dsh-wfxm/notify',
    statePath: process.env.DSH_WFXM_NOTIFY_STATE ?? join(dataDir, 'notify.state'),
    loadChatId,
    send,
  })
  if (notify.status === 'sent' || notify.status === 'send-failed' || notify.status === 'no-chat') {
    console.log(`health-alert: notify ${notify.status}（${notify.sent} 条）${notify.error === undefined ? '' : `：${notify.error}`}`)
  }

  const result = await runHealthAlert({
    checkService: () => serviceIsActive(dataDir),
    statePath: process.env.DSH_WFXM_HEALTH_STATE ?? join(dataDir, 'health-alert.state'),
    cooldownMs,
    target: hostname(),
    hint: () => serviceHint(dataDir),
    loadChatId,
    send,
  })
  console.log(`health-alert: ${result.status}`)

  // Slice S-AY：服务活着但模型一直失败时，上面那条不会响；这里按失败条数补一次。
  if (result.status === 'healthy') {
    const model = await runModelAlert({
      countFailures: ({ sinceIso, untilIso }) =>
        countModelFailures(join(dataDir, 'ops.sqlite'), { sinceIso, untilIso }),
      statePath: process.env.DSH_WFXM_MODEL_ALERT_STATE ?? join(dataDir, 'model-alert.state'),
      windowMs: Number.isFinite(modelWindowMinutes)
        ? modelWindowMinutes * 60_000
        : DEFAULT_MODEL_WINDOW_MS,
      threshold: Number.isFinite(modelThreshold) ? modelThreshold : DEFAULT_MODEL_THRESHOLD,
      cooldownMs,
      target: hostname(),
      loadChatId,
      send,
    })
    console.log(`health-alert: model ${model.status}（${model.count} 次）`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`health-alert failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
