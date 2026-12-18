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
 * Usage:
 *   node scripts/usage-report.mjs [--db <ops.sqlite>] [--since 7d|24h|<ISO date>] [--json]
 *
 * Defaults: db `$DSH_WFXM_DATA_DIR/ops.sqlite`, window 7 days.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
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
    costUsd: 0,
    missingUsage: 0,
    noModel: 0,
    unpriced: 0,
  }
  for (const row of rows) {
    const input = Number(row.input_tokens ?? 0) || 0
    const output = Number(row.output_tokens ?? 0) || 0
    const cacheRead = Number(row.cache_read_tokens ?? 0) || 0
    const cacheWrite = Number(row.cache_write_tokens ?? 0) || 0
    const cost = Number(row.cost_usd ?? 0) || 0
    totals.attempts += 1
    totals.input += input
    totals.output += output
    totals.cacheRead += cacheRead
    totals.cacheWrite += cacheWrite
    totals.costUsd += cost
    // A cancelled / pre-spawn failure never reached a model: that is not a
    // telemetry hole. Only a *succeeded* attempt with zero tokens is.
    // Slice S-BM: NULL cost with real usage = the model is not in the catalog.
    if ((input + output) > 0 && (row.cost_usd === null || row.cost_usd === undefined)) totals.unpriced += 1
    if (input + output === 0) {
      if (String(row.outcome ?? '') === 'succeeded') totals.missingUsage += 1
      else totals.noModel += 1
    }
    const key = String(row.task_id ?? '')
    const entry = perTask.get(key) ?? { taskId: key, attempts: 0, input: 0, output: 0, costUsd: 0 }
    entry.attempts += 1
    entry.input += input
    entry.output += output
    entry.costUsd += cost
    perTask.set(key, entry)
  }
  totals.tasks = perTask.size
  // Cache hit rate over prompt tokens: reads are served at cache price.
  const promptTokens = totals.input + totals.cacheRead
  const hitRate = promptTokens === 0 ? 0 : totals.cacheRead / promptTokens
  const top = [...perTask.values()]
    .sort((left, right) => (right.input + right.output) - (left.input + left.output))
    .slice(0, 5)
  return { ...totals, hitRate, top }
}

function option(name, fallback) {
  const args = process.argv.slice(2)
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
  const rows = db.prepare(`
    SELECT task_id, outcome, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, started_at
    FROM task_attempts
    WHERE COALESCE(started_at, created_at) >= ?
  `).all(new Date(start).toISOString())
  db.close()
  const summary = summarizeUsage(rows)
  if (json) {
    console.log(JSON.stringify({ dbPath, since, start: new Date(start).toISOString(), ...summary }, null, 2))
    return
  }
  const fmt = (value) => value.toLocaleString('en-US')
  console.log(`usage-report · ${dbPath}`)
  console.log(`窗口：${new Date(start).toISOString()} 起（--since ${since}）`)
  console.log(`尝试 ${fmt(summary.attempts)} 次 · 任务 ${fmt(summary.tasks)} 个 · 成功但缺用量 ${fmt(summary.missingUsage)} 次 · 未调用模型 ${fmt(summary.noModel)} 次（取消/启动前失败）`)
  console.log(`输入 ${fmt(summary.input)} · 输出 ${fmt(summary.output)} · cache 读 ${fmt(summary.cacheRead)} · cache 写 ${fmt(summary.cacheWrite)}`)
  console.log(`缓存命中率 ${(summary.hitRate * 100).toFixed(1)}% · 成本 $${summary.costUsd.toFixed(4)}`)
  if (summary.unpriced > 0) {
    const models = [...new Set(rows.filter((row) => (row.cost_usd === null || row.cost_usd === undefined)
      && (Number(row.input_tokens ?? 0) + Number(row.output_tokens ?? 0)) > 0)
      .map((row) => String(row.model ?? '（未上报模型）')))].slice(0, 5)
    console.log(`未定价 ${fmt(summary.unpriced)} 次：${models.join('、')}（补 plugins/executor/src/pricing.ts 的目录即可）`)
  }
  if (summary.top.length > 0) {
    console.log('最耗 token 的任务：')
    for (const item of summary.top) {
      console.log(`  ${item.taskId.slice(0, 8)}  ${fmt(item.input + item.output)}  token  ${item.attempts} 次  $${item.costUsd.toFixed(4)}`)
    }
  }
  console.log('未记录：常驻上下文的注入体积（记忆/轨迹/回执），E-2 的剩余部分仍无数据源。')
}

if (import.meta.url === `file://${process.argv[1]}`) main()
