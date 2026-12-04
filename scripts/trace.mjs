#!/usr/bin/env node
/**
 * P6-3 trace query/export CLI (docs/15 §十五).
 *
 *   node scripts/trace.mjs query [--task <id|ref>] [--trace <id>] [--session <id>]
 *                                [--error <code>] [--level <debug|info|warn|error>]
 *                                [--since <iso|24h>] [--until <iso|1h>] [--limit N] [--json]
 *   node scripts/trace.mjs show <task|trace> [--limit N]
 *   node scripts/trace.mjs stats [--since <iso|24h>] [--until <iso|1h>] [--json]
 *   node scripts/trace.mjs export <task> [--out eval/trajectory] [--repo-root <dir>]
 *                                       [--label <name>] [--dry-run]
 *
 * `export` writes the agent-eval trajectory shape (session / tool_call /
 * tool_result / status / final) plus a draft task JSON. Everything is read
 * from the same store the service writes; the CLI is read-only.
 */

import { existsSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTrajectoryCandidate } from '@dsh-wfxm/eval'
import {
  buildIncidentBundle,
  createGatewayStore,
  incidentBundleFile,
  writeIncidentBundle,
} from '@dsh-wfxm/gateway'
import { createTaskStore } from '@dsh-wfxm/tasks'
import {
  computeTraceMetrics,
  createTelemetryStore,
  formatDurationMs,
  formatTokens,
  formatTraceWeekly,
} from '@dsh-wfxm/telemetry'
import { parseServeConfig } from './lib/startup.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }
const LEVELS = new Set(['debug', 'info', 'warn', 'error'])

function usage() {
  return [
    'usage:',
    '  trace.mjs query [--task <id|ref>] [--trace <id>] [--session <id>]',
    '                  [--error <code>] [--level <debug|info|warn|error>] [--since <iso|24h>]',
    '                  [--until <iso|1h>] [--limit N] [--json]',
    '  trace.mjs show <task|trace|inbox 前缀|出站消息 id> [--limit N]',
    '  trace.mjs incidents [--since <iso|24h>] [--until <iso|1h>] [--status <open|ack|resolved>]',
    '                        [--surface <name>] [--code <code>] [--limit N] [--summary] [--json]',
    '  trace.mjs last [--errors N] [--limit N] [--json]',
    '  trace.mjs bundle <ref> [--json]',
    '  trace.mjs cleanup [--days N] [--dry-run]',
    '  trace.mjs stats [--since <iso|24h>] [--until <iso|1h>] [--json]',
    '  trace.mjs export <task> [--out eval/trajectory] [--repo-root <dir>]',
    '                        [--label <name>] [--dry-run]',
  ].join('\n')
}

function iso(value) {
  return new Date(value).toISOString()
}

/** ISO timestamps pass through; `24h` / `7d` / `30m` are relative to now. */
function parseTime(raw, field) {
  if (raw === undefined) return undefined
  const relative = /^(\d+)([dhms])$/.exec(raw)
  if (relative !== null) {
    return iso(Date.now() - Number(relative[1]) * UNIT_MS[relative[2]])
  }
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) throw new Error(`${field} is not ISO time or a duration like 24h: ${raw}`)
  return iso(parsed)
}

function parseOptions(argv, known) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`)
    const name = token.slice(2)
    if (!known.has(name)) throw new Error(`unknown option --${name}`)
    if (name === 'json' || name === 'dry-run' || name === 'summary') {
      options[name] = true
      continue
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`--${name} needs a value`)
    options[name] = value
    index += 1
  }
  return options
}

function findTask(tasks, ref) {
  const direct = tasks.getTask(ref)
  if (direct !== null) return direct
  const listed = tasks.listTasks()
  return listed.find((task) => task.taskRef === ref)
    ?? listed.find((task) => task.id.startsWith(ref))
    ?? null
}

function formatRow(row) {
  const status = row.status ?? '-'
  const code = row.error?.code ?? ''
  const model = row.model === null
    ? ''
    : ` · tokens ${formatTokens(row.model.inputTokens ?? 0)}/${formatTokens(row.model.outputTokens ?? 0)}`
      + ` · 缓存 ${formatTokens(row.model.cacheReadTokens ?? 0)}`
  return [
    row.ts,
    row.level.padEnd(5),
    row.event.padEnd(22),
    row.phase.padEnd(9),
    status.padEnd(9),
    formatDurationMs(row.durationMs).padEnd(7),
    code,
  ].join(' ').trimEnd() + model
}

function printTimeline(rows, limit) {
  const ordered = [...rows].sort((a, b) => a.ts.localeCompare(b.ts))
  if (ordered.length === 0) {
    console.log('时间线：没有事件。')
    return
  }
  console.log(`时间线（${ordered.length} 条${ordered.length >= limit ? '，已达上限' : ''}）：`)
  for (const row of ordered) console.log(`  ${formatRow(row)}`)
}

function hitRate(prompt, cacheRead) {
  return prompt <= 0 ? '-' : `${Math.round((cacheRead / prompt) * 100)}%`
}

function usageLine(metrics) {
  return `用量：输入 ${formatTokens(metrics.inputTokens)} · 输出 ${formatTokens(metrics.outputTokens)}`
    + ` · 缓存读 ${formatTokens(metrics.cacheReadTokens)}`
    + `（命中 ${hitRate(metrics.promptTokens, metrics.cacheReadTokens)}）`
}

function printAttempts(attempts) {
  if (attempts.length === 0) return
  console.log('尝试：')
  for (const attempt of attempts) {
    const finished = attempt.finishedAt === null
      ? '-'
      : formatDurationMs(Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt))
    const cacheRead = attempt.cacheReadTokens ?? 0
    const prompt = (attempt.inputTokens ?? 0) + cacheRead + (attempt.cacheWriteTokens ?? 0)
    console.log(
      `  #${attempt.attempt} ${attempt.outcome.padEnd(9)} ${finished.padEnd(7)} `
        + `${attempt.errorCode ?? attempt.failureKind ?? '-'} · ${attempt.executor ?? '-'}`
        + `${attempt.model === null ? '' : ` / ${attempt.model}`}`
        + ` · tokens ${formatTokens(attempt.inputTokens ?? 0)}/${formatTokens(attempt.outputTokens ?? 0)}`
        + ` · 缓存 ${formatTokens(cacheRead)}（命中 ${hitRate(prompt, cacheRead)}）`,
    )
  }
}

function reportQuery(rows, count, limit) {
  console.log(`共 ${count} 条${count > rows.length ? `，显示最近 ${rows.length} 条（--limit ${limit}）` : ''}`)
  for (const row of rows) console.log(formatRow(row))
}

function queryRows(telemetry, input) {
  const result = telemetry.query(input)
  return { rows: result.rows, count: result.count }
}

function commandQuery(telemetry, tasks, argv) {
  const options = parseOptions(
    argv,
    new Set(['task', 'trace', 'session', 'error', 'level', 'since', 'until', 'limit', 'json']),
  )
  const limit = Math.min(5_000, Math.max(1, Number(options.limit ?? '100') || 100))
  let taskId = options.task
  if (taskId !== undefined) {
    const task = findTask(tasks, taskId)
    if (task === null) throw new Error(`task ${options.task} not found`)
    taskId = task.id
  }
  if (options.level !== undefined && !LEVELS.has(options.level)) {
    throw new Error(`--level must be one of ${[...LEVELS].join(', ')}`)
  }
  const from = parseTime(options.since, '--since')
  const to = parseTime(options.until, '--until')
  const input = {
    ...taskId === undefined ? {} : { taskId },
    ...options.trace === undefined ? {} : { traceId: options.trace },
    ...options.session === undefined ? {} : { sessionRef: options.session },
    ...options.error === undefined ? {} : { errorCode: options.error },
    ...options.level === undefined ? {} : { level: options.level },
    ...from === undefined ? {} : { from },
    ...to === undefined ? {} : { to },
    limit,
  }
  const { rows, count } = queryRows(telemetry, input)
  if (options.json === true) {
    console.log(JSON.stringify({ count, rows }, null, 2))
    return 0
  }
  reportQuery(rows, count, limit)
  return 0
}

function printTaskTrace(telemetry, task, limit) {
  const traceId = task.correlationId
  const attempts = telemetry.attempts(task.id)
  console.log(`任务 ${task.taskRef ?? task.id}（${task.id}）· ${task.status} · 第 ${task.attempt} 次尝试`)
  console.log(`追踪：${traceId ?? '-'}`)
  printAttempts(attempts)
  const { rows } = queryRows(telemetry, { taskId: task.id, limit })
  console.log(usageLine(computeTraceMetrics({ events: rows, attempts })))
  printTimeline(rows, limit)
  return 0
}

function commandShow(telemetry, tasks, gateway, argv) {
  const [ref, ...rest] = argv
  if (ref === undefined) throw new Error('show needs a task, trace id, inbox prefix or outbound message id')
  const options = parseOptions(rest, new Set(['limit']))
  const limit = Math.min(5_000, Math.max(1, Number(options.limit ?? '500') || 500))
  // docs/29 P2-4: receipts print `tr_<inbox prefix>`; accept it as an alias.
  const alias = /^tr_[0-9a-f]{8,}$/i.test(ref) ? ref.slice(3) : ref
  const task = findTask(tasks, ref)

  if (task !== null) return printTaskTrace(telemetry, task, limit)

  // docs/29 D5: an outbound message id resolves to the task it announced.
  const outbox = gateway.findOutboxByExternalMsgId(ref)
  if (outbox !== null) {
    const payloadTaskId = typeof outbox.payload?.taskId === 'string' ? outbox.payload.taskId : null
    const linkedTaskId = payloadTaskId ?? outbox.taskId
    const linked = linkedTaskId === null ? null : tasks.getTask(linkedTaskId)
    if (linked !== null) {
      console.log(`出站 ${ref} → 任务 ${linked.taskRef ?? linked.id}`)
      return printTaskTrace(telemetry, linked, limit)
    }
    const incidentRef = typeof outbox.payload?.incidentRef === 'string'
      ? outbox.payload.incidentRef
      : null
    console.log(`出站 ${ref}：${outbox.topic} · ${outbox.status}${incidentRef === null ? '' : ` · 参考号 ${incidentRef}`}`)
    if (outbox.threadId !== null) console.log(`会话线程：${outbox.threadId}`)
    return 0
  }

  // docs/29 D5: an inbox id prefix (the user-facing short handle) opens its
  // `message.received` trace timeline directly.
  const hex = alias.replace(/-/g, '')
  if (/^[0-9a-fA-F]{8,}$/.test(hex)) {
    const byCorrelation = tasks
      .listTasks()
      .filter((row) => row.correlationId.replace(/-/g, '').toLowerCase().startsWith(hex.toLowerCase()))
    if (byCorrelation.length === 1) {
      console.log(`追踪 ${ref} → 任务 ${byCorrelation[0].taskRef ?? byCorrelation[0].id}`)
      return printTaskTrace(telemetry, byCorrelation[0], limit)
    }
    if (byCorrelation.length > 1) {
      console.log(`追踪 ${ref} 命中 ${byCorrelation.length} 个任务，请补充位数：`)
      for (const row of byCorrelation.slice(0, 5)) {
        console.log(`  ${row.taskRef ?? row.id}  ${row.correlationId}  ${row.status}`)
      }
      return 0
    }
  }
  if (/^[0-9a-fA-F]{8,}$/.test(hex)) {
    const inboxes = gateway.findInboxByPrefix(hex, 5)
    if (inboxes.length > 1) {
      console.log(`短号 ${ref} 命中 ${inboxes.length} 条，请补充位数：`)
      for (const item of inboxes) console.log(`  ${item.id}  ${item.receivedAt}  ${item.status}`)
      return 0
    }
    if (inboxes.length === 1) {
      const inbox = inboxes[0]
      console.log(`入站 ${inbox.id} · ${inbox.status} · ${inbox.receivedAt}`)
      const { rows, count } = queryRows(telemetry, { traceId: inbox.id, limit })
      if (count === 0) {
        console.log('这条入站没有遥测事件。')
        return 0
      }
      printTimeline(rows, limit)
      return 0
    }
  }

  const { rows, count } = queryRows(telemetry, { traceId: alias, limit })
  if (count === 0) throw new Error(`no task or trace matches ${ref}`)
  console.log(`追踪：${ref}（没有关联任务记录）`)
  printTimeline(rows, limit)
  return 0
}

function commandStats(telemetry, argv) {
  const options = parseOptions(argv, new Set(['since', 'until', 'json']))
  const from = parseTime(options.since, '--since') ?? iso(Date.now() - 7 * 86_400_000)
  const to = parseTime(options.until, '--until')
  const events = telemetry.query({ from, ...to === undefined ? {} : { to }, limit: 5_000 }).rows
  const attempts = telemetry.attemptsSince({ from, ...to === undefined ? {} : { to }, limit: 5_000 })
  const metrics = computeTraceMetrics({ events, attempts })
  const stats = telemetry.stats()

  if (options.json === true) {
    console.log(JSON.stringify({ window: { from, to: to ?? null }, metrics, telemetry: stats }, null, 2))
    return 0
  }
  console.log(`窗口：${from} ~ ${to ?? 'now'}`)
  console.log(formatTraceWeekly(metrics) ?? '轨迹：窗口内没有事件。')
  console.log(usageLine(metrics))
  console.log(
    `遥测：${stats.mode}${stats.degraded ? '（降级）' : ''} · 丢弃 ${Object.values(stats.dropped).reduce((sum, n) => sum + n, 0)}`,
  )
  return 0
}

function commandExport(telemetry, tasks, argv) {
  const [ref, ...rest] = argv
  if (ref === undefined) throw new Error('export needs a task id or ref')
  const options = parseOptions(rest, new Set(['out', 'repo-root', 'label', 'dry-run']))
  const task = findTask(tasks, ref)
  if (task === null) throw new Error(`task ${ref} not found`)
  const knownRoot = resolve(options['repo-root'] ?? repoRoot)
  const outDir = resolve(options.out ?? join(knownRoot, 'eval', 'trajectory'))

  const { rows } = queryRows(telemetry, { taskId: task.id, limit: 5_000 })
  const result = createTrajectoryCandidate({
    task,
    events: rows,
    attempts: telemetry.attempts(task.id),
    outDir,
    root: knownRoot,
    label: options.label,
    onExists: 'overwrite',
    dryRun: options['dry-run'] === true,
  })
  if (!result.ok) {
    if (result.reason === 'no-events') throw new Error(`task ${task.taskRef ?? task.id} has no trace events`)
    if (result.reason === 'outside-root') {
      throw new Error(`output dir must stay inside --repo-root (${result.display ?? ''})`)
    }
    throw new Error(`candidate ${result.display ?? ''} already exists`)
  }
  console.log(
    `export ${options['dry-run'] === true ? '[dry-run] ' : ''}${task.taskRef ?? task.id} → `
      + `${result.lines} 行，${result.tools} 次工具调用，判据 ${JSON.stringify(result.draft.expect)}`,
  )
  if (options['dry-run'] !== true) {
    console.log(`  轨迹：${result.tracePath}`)
    console.log(`  草稿：${result.draftPath}`)
  }
  return 0
}

function formatIncident(row) {
  const code = row.errorCode === null ? '-' : row.errorCode
  return [
    row.createdAt,
    row.ref.padEnd(12),
    row.status.padEnd(8),
    row.surface.padEnd(8),
    row.severity.padEnd(5),
    code,
    row.summary,
  ].join(' ')
}

function commandIncidents(gateway, argv) {
  const options = parseOptions(
    argv,
    new Set(['since', 'until', 'status', 'surface', 'code', 'limit', 'summary', 'json']),
  )
  const since = parseTime(options.since, '--since')
  const until = parseTime(options.until, '--until')
  if (options.summary === true) {
    const stats = gateway.incidentStats({
      ...since === undefined ? {} : { since },
      ...until === undefined ? {} : { until },
    })
    if (options.json === true) {
      console.log(JSON.stringify(stats, null, 2))
      return 0
    }
    console.log(`事故：共 ${stats.total} 条，未解决 ${stats.open} 条`)
    console.log('按错误码：')
    for (const item of stats.byCode) console.log(`  ${(item.key ?? '(none)').padEnd(28)} ${item.count}`)
    console.log('按表面：')
    for (const item of stats.bySurface) console.log(`  ${item.key.padEnd(28)} ${item.count}`)
    return 0
  }
  const limit = Math.min(5_000, Math.max(1, Number(options.limit ?? '100') || 100))
  const rows = gateway.listIncidents({
    ...options.status === undefined ? {} : { status: options.status },
    ...options.surface === undefined ? {} : { surface: options.surface },
    ...options.code === undefined ? {} : { errorCode: options.code },
    ...since === undefined ? {} : { since },
    ...until === undefined ? {} : { until },
    limit,
  })
  if (options.json === true) {
    console.log(JSON.stringify({ count: rows.length, rows }, null, 2))
    return 0
  }
  if (rows.length === 0) {
    console.log('没有匹配的事故记录。')
    return 0
  }
  for (const row of rows) console.log(formatIncident(row))
  return 0
}

function commandLast(gateway, telemetry, argv) {
  const options = parseOptions(argv, new Set(['errors', 'limit', 'json']))
  const limit = Math.min(5_000, Math.max(1, Number(options.limit ?? '20') || 20))
  const errors = options.errors === undefined
    ? 0
    : Math.min(5_000, Math.max(0, Number(options.errors) || 0))
  const incidents = gateway.listIncidents({ limit })
  const errorRows = errors === 0
    ? []
    : telemetry.query({ level: 'error', limit: errors }).rows
  if (options.json === true) {
    console.log(JSON.stringify({ incidents, errors: errorRows }, null, 2))
    return 0
  }
  console.log(`最近事故（${incidents.length} 条）：`)
  for (const row of incidents) console.log(`  ${formatIncident(row)}`)
  if (errors > 0) {
    console.log(`最近错误事件（${errorRows.length} 条）：`)
    for (const row of errorRows) console.log(`  ${formatRow(row)}`)
  }
  return 0
}

function commandBundle(gateway, tasks, telemetry, config, argv) {
  const [ref, ...rest] = argv
  if (ref === undefined) throw new Error('bundle needs an incident ref')
  const options = parseOptions(rest, new Set(['json']))
  const incident = gateway.getIncident(ref)
  if (incident === null) throw new Error(`incident ${ref} not found`)

  const inbox = incident.inboxId === null ? null : gateway.getInbox(incident.inboxId)
  const task = incident.taskId === null ? null : tasks.getTask(incident.taskId)
  const traceEvents = incident.traceId === null
    ? []
    : telemetry.query({ traceId: incident.traceId, limit: 500 }).rows
  const lastError = [...traceEvents].reverse().find((row) => row.error !== undefined && row.error !== null)
  const bundle = buildIncidentBundle({
    incident,
    env: { version: process.env.DSH_WFXM_VERSION ?? null },
    inbox: inbox === null ? null : {
      id: inbox.id,
      kind: inbox.kind,
      content: inbox.content,
      chatId: inbox.chatId,
      threadId: inbox.threadId,
      msgId: inbox.msgId,
      replyToMsgId: inbox.replyToMsgId,
      receivedAt: inbox.receivedAt,
    },
    routeDecisions: inbox === null ? [] : gateway.listRouteDecisions({ triggerId: inbox.id }),
    task,
    taskEvents: task === null ? [] : tasks.listEvents(task.id, 200),
    traceEvents,
    outbox: gateway.listOutbox({ limit: 500 }).filter((row) =>
      (incident.taskId !== null && row.taskId === incident.taskId)
      || (incident.msgId !== null && row.replyToMsgId === incident.msgId)),
    error: lastError?.error ?? null,
  })
  const dir = join(config.dataDir, 'incidents')
  const path = writeIncidentBundle(dir, incident.ref, bundle)
  gateway.setIncidentBundle(incident.ref, path)
  if (options.json === true) {
    console.log(JSON.stringify(bundle, null, 2))
    return 0
  }
  const bytes = statSync(path).size
  console.log(`事故包 ${incident.ref} → ${path}（${bytes} 字节）`)
  console.log(`  表面 ${incident.surface} · 状态 ${incident.status} · 错误码 ${incident.errorCode ?? '-'}`)
  return 0
}

function commandCleanup(gateway, config, argv) {
  const options = parseOptions(argv, new Set(['days', 'dry-run']))
  const days = Math.max(1, Number(options.days ?? '30') || 30)
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString()
  const rows = gateway.listIncidents({ until: cutoff, limit: 5_000 })
  let removed = 0
  for (const row of rows) {
    const path = row.bundlePath ?? incidentBundleFile(join(config.dataDir, 'incidents'), row.ref)
    if (existsSync(path)) {
      if (options['dry-run'] !== true) rmSync(path, { force: true })
      removed += 1
    }
    if (options['dry-run'] !== true) {
      gateway.resolveIncident({ ref: row.ref, status: 'resolved', actor: 'cleanup' })
    }
  }
  console.log(
    `${options['dry-run'] === true ? '[dry-run] ' : ''}清理 ${rows.length} 条事故，删除 ${removed} 个事故包（截止 ${cutoff}）`,
  )
  return 0
}

async function main(argv) {
  const [command, ...rest] = argv
  if (command === undefined || command === '--help' || command === '-h') {
    console.log(usage())
    return 0
  }
  const config = parseServeConfig(process.env)
  const tasks = createTaskStore(config.dbPath)
  const gateway = createGatewayStore(config.dbPath)
  const telemetry = createTelemetryStore({
    dbPath: config.dbPath,
    traceDir: join(config.dataDir, 'traces'),
  })
  try {
    if (command === 'query') return commandQuery(telemetry, tasks, rest)
    if (command === 'show') return commandShow(telemetry, tasks, gateway, rest)
    if (command === 'stats') return commandStats(telemetry, rest)
    if (command === 'export') return commandExport(telemetry, tasks, rest)
    if (command === 'incidents') return commandIncidents(gateway, rest)
    if (command === 'last') return commandLast(gateway, telemetry, rest)
    if (command === 'bundle') return commandBundle(gateway, tasks, telemetry, config, rest)
    if (command === 'cleanup') return commandCleanup(gateway, config, rest)
    console.error(`unknown command ${command}`)
    console.error(usage())
    return 1
  } finally {
    telemetry.close()
    gateway.close()
    tasks.close()
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
