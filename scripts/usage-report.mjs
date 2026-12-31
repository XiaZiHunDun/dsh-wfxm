#!/usr/bin/env node
/**
 * Usage reconciliation report (docs/25 E-2, P2).
 *
 * Reads `task_attempts` (the per-attempt rows that already carry cache
 * counters) and prints what the owner actually paid for: input / output /
 * cache read / cache write / cost, the provider cache hit rate, and the tasks
 * that burned the most tokens in the window.
 *
 * What it cannot show yet: how many tokens the always-on context (memory,
 * trace, receipts) put back in. Those blocks are assembled per turn and not
 * persisted as sizes, so E-2 stays half-closed — this report is the half that
 * can be answered from data we already store.
 *
 * Slice S-BQ closes the other half: `frontdesk_context` holds one row per model
 * turn with the characters injected per block, so "saved vs injected" is
 * reconciled from data instead of guessed.
 *
 * Usage:
 *   node scripts/usage-report.mjs [--db <ops.sqlite>] [--since 7d|24h|<ISO date>] [--json]
 *
 * Defaults: db `$DSH_WFXM_DATA_DIR/ops.sqlite`, window 7 days.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Turn `--since` into an epoch-ms lower bound. Bare numbers are days, `Nd` /
 * `Nh` are relative, anything else goes through `Date.parse` (ISO dates).
 */
export function windowStart(since, now = Date.now()) {
  if (typeof since !== 'string' || since.trim() === '') return now - 7 * DAY_MS
  const value = since.trim()
  const relative = /^(\d+)([dh])$/.exec(value)
  if (relative !== null) {
    const amount = Number(relative[1])
    return now - amount * (relative[2] === 'd' ? DAY_MS : 60 * 60_000)
  }
  if (/^\d+$/.test(value)) return now - Number(value) * DAY_MS
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) throw new Error(`无法识别的 --since：${value}（用 7d / 24h / 2026-12-01）`)
  return parsed
}

/**
 * Aggregate attempt rows. Rows without usage (`input_tokens` null/0) are
 * counted as `missingUsage` so a silent telemetry outage is visible instead of
 * being averaged away.
 */
export function summarizeUsage(rows) {
  const perTask = new Map()
  const totals = {
    attempts: 0,
    tasks: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    toolCalls: 0,
    spills: 0,
    missingUsage: 0,
    noModel: 0,
  }
  for (const row of rows) {
    const input = Number(row.input_tokens ?? 0) || 0
    const output = Number(row.output_tokens ?? 0) || 0
    const cacheRead = Number(row.cache_read_tokens ?? 0) || 0
    const cacheWrite = Number(row.cache_write_tokens ?? 0) || 0
    const toolCalls = Number(row.tool_calls ?? 0) || 0
    const spills = Number(row.spill_count ?? 0) || 0
    totals.attempts += 1
    totals.input += input
    totals.output += output
    totals.cacheRead += cacheRead
    totals.cacheWrite += cacheWrite
    totals.toolCalls += toolCalls
    totals.spills += spills
    // A cancelled / pre-spawn failure never reached a model: that is not a
    // telemetry hole. Only a *succeeded* attempt with zero tokens is.
    if (input + output === 0) {
      if (String(row.outcome ?? '') === 'succeeded') totals.missingUsage += 1
      else totals.noModel += 1
    }
    const key = String(row.task_id ?? '')
    const entry = perTask.get(key) ?? {
      taskId: key,
      attempts: 0,
      input: 0,
      output: 0,
      toolCalls: 0,
      spills: 0,
    }
    entry.attempts += 1
    entry.input += input
    entry.output += output
    entry.toolCalls += toolCalls
    entry.spills += spills
    perTask.set(key, entry)
  }
  totals.tasks = perTask.size
  // Cache hit rate over prompt tokens: reads are served at cache price.
  const promptTokens = totals.input + totals.cacheRead
  const hitRate = promptTokens === 0 ? 0 : totals.cacheRead / promptTokens
  const top = [...perTask.values()]
    .sort((left, right) => (right.input + right.output) - (left.input + left.output))
    .slice(0, 5)
  const topToolCalls = [...perTask.values()]
    .filter((item) => item.toolCalls > 0 || item.spills > 0)
    .sort((left, right) => (
      (right.toolCalls + right.spills) - (left.toolCalls + left.spills) ||
      right.toolCalls - left.toolCalls
    ))
    .slice(0, 5)
  return { ...totals, hitRate, top, topToolCalls }
}

/**
 * Aggregate `frontdesk_context` rows (Slice S-BQ): per-block average characters
 * per model turn, the worst turn, and how often each block was trimmed. Block
 * names stay in the report as-is so a new block shows up without a code change.
 */
export function summarizeInjection(rows) {
  const blockSums = new Map()
  const trimmedCounts = new Map()
  let turns = 0
  let totalChars = 0
  let maxChars = 0
  for (const row of rows) {
    let chars = {}
    try {
      chars = JSON.parse(String(row.chars_json ?? '{}'))
    } catch {
      chars = {}
    }
    const total = Number(row.total_chars ?? 0) || 0
    turns += 1
    totalChars += total
    if (total > maxChars) maxChars = total
    for (const [block, value] of Object.entries(chars)) {
      const number = Number(value) || 0
      blockSums.set(block, (blockSums.get(block) ?? 0) + number)
    }
    for (const block of String(row.trimmed ?? '').split('+')) {
      if (block === '') continue
      trimmedCounts.set(block, (trimmedCounts.get(block) ?? 0) + 1)
    }
  }
  const blocks = [...blockSums.entries()]
    .map(([block, sum]) => ({ block, avg: turns === 0 ? 0 : Math.round(sum / turns) }))
    .sort((left, right) => right.avg - left.avg)
  const trimmed = [...trimmedCounts.entries()]
    .map(([block, count]) => ({ block, count }))
    .sort((left, right) => right.count - left.count)
  return {
    turns,
    totalChars,
    avgChars: turns === 0 ? 0 : Math.round(totalChars / turns),
    maxChars,
    blocks,
    trimmed,
  }
}

/**
 * Parse `task:memory` lines written by serve.mjs (docs/36 §4.3):
 * `[<ISO time>] task:memory {"taskId":"…","desk":N,"injected":N,"overlap":N}`.
 */
export function parseTaskMemoryLog(text) {
  const entries = []
  for (const line of String(text ?? '').split('\n')) {
    const marker = '] task:memory '
    const at = line.indexOf(marker)
    if (at < 0) continue
    const stamp = line.startsWith('[') ? line.slice(1, at) : ''
    const time = Date.parse(stamp)
    if (Number.isNaN(time)) continue
    let payload = null
    try {
      payload = JSON.parse(line.slice(at + marker.length))
    } catch {
      continue
    }
    if (payload === null || typeof payload !== 'object') continue
    entries.push({
      at: time,
      taskId: typeof payload.taskId === 'string' ? payload.taskId : '',
      desk: Number(payload.desk ?? 0) || 0,
      injected: Number(payload.injected ?? 0) || 0,
      overlap: Number(payload.overlap ?? 0) || 0,
    })
  }
  return entries
}

/**
 * Same-turn full-text duplicate injection rate (docs/36 §十三, record level):
 * duplicates / (desk ledger records + task injected records).
 */
export function summarizeMemoryDedup(turns, logEntries, options = {}) {
  const threshold = options.threshold ?? 0.05
  let deskRecords = 0
  for (const turn of turns ?? []) {
    let ids = []
    try {
      ids = JSON.parse(String(turn.record_ids_json ?? '[]'))
    } catch {
      ids = []
    }
    if (Array.isArray(ids)) deskRecords += ids.length
  }
  let injectedRecords = 0
  let duplicateRecords = 0
  for (const entry of logEntries ?? []) {
    injectedRecords += Number(entry.injected ?? 0) || 0
    duplicateRecords += Number(entry.overlap ?? 0) || 0
  }
  const total = deskRecords + injectedRecords
  const rate = total === 0 ? 0 : duplicateRecords / total
  return {
    deskTurns: (turns ?? []).length,
    taskInjections: (logEntries ?? []).length,
    deskRecords,
    injectedRecords,
    duplicateRecords,
    rate,
    threshold,
    pass: total === 0 ? null : rate < threshold,
  }
}

function option(name, fallback) {  const args = process.argv.slice(2)
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

function defaultDbPath() {
  const dataDir = process.env.DSH_WFXM_DATA_DIR
  if (typeof dataDir === 'string' && dataDir !== '') return join(dataDir, 'ops.sqlite')
  return join(homedir(), 'zero-test', 'data', 'ops.sqlite')
}

function main() {
  const dbPath = option('db', defaultDbPath())
  const since = option('since', '7d')
  const json = process.argv.includes('--json')
  if (!existsSync(dbPath)) {
    console.error(`usage-report: 找不到数据库 ${dbPath}（用 --db 指定）`)
    process.exit(2)
  }
  const start = windowStart(since)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let rows
  try {
    rows = db.prepare(`
      SELECT task_id, outcome, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, tool_calls, spill_count, started_at
      FROM task_attempts
      WHERE COALESCE(started_at, created_at) >= ?
    `).all(new Date(start).toISOString())
  } catch {
    // Older libraries predate telemetry migration 003; keep the report usable.
    rows = db.prepare(`
      SELECT task_id, outcome, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, started_at
      FROM task_attempts
      WHERE COALESCE(started_at, created_at) >= ?
    `).all(new Date(start).toISOString())
  }
  let injectionRows = []
  try {
    injectionRows = db.prepare(`
      SELECT trigger_id, prompt_version, total_chars, chars_json, trimmed, created_at
      FROM frontdesk_context
      WHERE created_at >= ?
    `).all(new Date(start).toISOString())
  } catch {
    // Table arrives with gateway migration 012; an older library must not fail.
    injectionRows = []
  }
  let ledgerRows = []
  try {
    ledgerRows = db.prepare(`
      SELECT turn_key, record_ids_json, created_at
      FROM memory_turn_ledger
      WHERE created_at >= ?
    `).all(new Date(start).toISOString())
  } catch {
    ledgerRows = []
  }
  db.close()
  const logPath = option('log', join(dirname(dbPath), 'serve.log'))
  let logText = ''
  try {
    if (existsSync(logPath)) logText = readFileSync(logPath, 'utf8')
  } catch {
    logText = ''
  }
  const memoryEntries = parseTaskMemoryLog(logText).filter((entry) => entry.at >= start)
  const dedup = summarizeMemoryDedup(ledgerRows, memoryEntries)
  const summary = summarizeUsage(rows)
  const injection = summarizeInjection(injectionRows)
  if (json) {
    console.log(JSON.stringify({
      dbPath,
      since,
      start: new Date(start).toISOString(),
      ...summary,
      injection,
      dedup,
    }, null, 2))
    return
  }
  const fmt = (value) => value.toLocaleString('en-US')
  console.log(`usage-report · ${dbPath}`)
  console.log(`窗口：${new Date(start).toISOString()} 起（--since ${since}）`)
  console.log(`尝试 ${fmt(summary.attempts)} 次 · 任务 ${fmt(summary.tasks)} 个 · 成功但缺用量 ${fmt(summary.missingUsage)} 次 · 未调用模型 ${fmt(summary.noModel)} 次（取消/启动前失败）`)
  console.log(`输入 ${fmt(summary.input)} · 输出 ${fmt(summary.output)} · cache 读 ${fmt(summary.cacheRead)} · cache 写 ${fmt(summary.cacheWrite)}`)
  console.log(`工具调用 ${fmt(summary.toolCalls)} 次 · 大输出落盘 ${fmt(summary.spills)} 次`)
  console.log(`缓存命中率 ${(summary.hitRate * 100).toFixed(1)}%`)
  const models = [...new Set(rows.map((row) => String(row.model ?? '（未上报模型）')))]
  if (models.length > 0) console.log(`模型：${models.join('、')}`)
  if (summary.top.length > 0) {
    console.log('最耗 token 的任务：')
    for (const item of summary.top) {
      const extra = item.toolCalls > 0 || item.spills > 0
        ? `  · 工具 ${fmt(item.toolCalls)} 次 · 落盘 ${fmt(item.spills)} 次`
        : ''
      console.log(`  ${item.taskId.slice(0, 8)}  ${fmt(item.input + item.output)}  token  ${item.attempts} 次${extra}`)
    }
  }
  if (summary.topToolCalls.length > 0) {
    console.log('工具调用最多的任务：')
    for (const item of summary.topToolCalls) {
      console.log(`  ${item.taskId.slice(0, 8)}  工具 ${fmt(item.toolCalls)} 次 · 大输出落盘 ${fmt(item.spills)} 次 · ${item.attempts} 次尝试`)
    }
  }
  if (injection.turns === 0) {
    console.log('前台注入：本窗口内没有记录（S-BQ 部署后第一轮对话开始记录）。')
  } else {
    console.log(`前台注入：${fmt(injection.turns)} 轮 · 平均 ${fmt(injection.avgChars)} 字/轮 · 最大 ${fmt(injection.maxChars)} 字`)
    if (injection.blocks.length > 0) {
      console.log(`  分块均值：${injection.blocks.map((item) => `${item.block} ${fmt(item.avg)}`).join(' · ')}`)
    }
    console.log(`  被裁剪：${injection.trimmed.length === 0
      ? '无'
      : injection.trimmed.map((item) => `${item.block} ${fmt(item.count)} 次`).join(' · ')}`)
  }
  if (dedup.deskTurns === 0 && dedup.taskInjections === 0) {
    console.log('记忆去重：本窗口内没有样本（需管家轮账本或任务注入日志）。')
  } else {
    const ratePct = (dedup.rate * 100).toFixed(1)
    const verdict = dedup.pass === null ? '无样本' : dedup.pass ? '通过' : '未通过'
    console.log(`记忆去重：管家 ${fmt(dedup.deskTurns)} 轮 / 任务 ${fmt(dedup.taskInjections)} 次 · 记录级重复 ${dedup.duplicateRecords}/${dedup.deskRecords + dedup.injectedRecords} = ${ratePct}%（判据 < ${(dedup.threshold * 100).toFixed(0)}%，${verdict}）`)
  }
  console.log('不做单价（2026-12-18 决定）：只报 token 用量；注入体积按字计（中文约 1 字 ≈ 0.6–0.7 token）。')
}

if (import.meta.url === `file://${process.argv[1]}`) main()
