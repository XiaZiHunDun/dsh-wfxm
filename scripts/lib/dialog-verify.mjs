/**
 * Shared verification primitives for simulated dialogue runs.
 *
 * Both `scripts/dialog-eval.mjs` (local dev-web loopback) and
 * `scripts/dialog-live.mjs` (real Feishu channel) use the same scenario JSON
 * `expect` vocabulary and the same `ops.sqlite` tables. Keeping the readers and
 * assertions here means a scenario written for one runner can be replayed by
 * the other without a second implementation.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function queryDb(dbPath, fn) {
  let db
  try {
    db = new DatabaseSync(dbPath)
    return fn(db)
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

export function latestRoute(dbPath) {
  return queryDb(dbPath, (db) => {
    const rows = db.prepare(
      'SELECT action, target_task_id, reason FROM route_decisions ORDER BY rowid DESC LIMIT 1',
    ).all()
    return rows[0] ?? null
  })
}

export function latestReceiptFor(dbPath, taskId) {
  return queryDb(dbPath, (db) => {
    const rows = db.prepare(
      'SELECT outcome, summary, seq, delivered_at FROM receipts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1',
    ).all(taskId)
    return rows[0] ?? null
  })
}

export function memoryText(dbPath) {
  return queryDb(dbPath, (db) => {
    const parts = []
    for (const table of ['memory_facts', 'memory_proposals']) {
      try {
        const rows = db.prepare(`SELECT subject, predicate, value_json FROM ${table}`).all()
        for (const row of rows) {
          parts.push(`${row.subject ?? ''} ${row.predicate ?? ''} ${row.value_json ?? ''}`)
        }
      } catch {}
    }
    return parts.join('\n').toLowerCase()
  }) ?? ''
}

export function lifeRows(dbPath, table, columns) {
  return queryDb(dbPath, (db) => {
    try {
      return db.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid DESC`).all()
    } catch {
      return []
    }
  }) ?? []
}

export function readLife(dbPath) {
  return {
    reminders: lifeRows(dbPath, 'reminders', 'text,status,due_at,repeat'),
    todos: lifeRows(dbPath, 'todos', 'text,status,priority,due_at,note'),
    expiry: lifeRows(dbPath, 'expiry_items', 'name,kind,due_date,repeat,lead_days,status'),
    watch: lifeRows(dbPath, 'watch_subscriptions', 'name,url,interval_minutes'),
    calendar: lifeRows(dbPath, 'calendar_events', 'summary,start_at,end_at'),
  }
}

export function rowsMatching(rows, criteria) {
  if (!criteria) return rows
  const keys = Object.keys(criteria)
  return rows.filter((row) => keys.every((key) => {
    const want = criteria[key]
    if (want === undefined) return true
    const value = row[key]
    if (typeof want === 'string' && (key.endsWith('Includes') || key.endsWith('Contains'))) {
      const column = key.replace(/(Includes|Contains)$/, '')
      return String(row[column] ?? '').toLowerCase().includes(want.toLowerCase())
    }
    return String(value ?? '').toLowerCase() === String(want).toLowerCase()
  }))
}

export function runWorkspaceTest(workspace) {
  const result = spawnSync('node', ['--test'], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `/home/ailearn/.nvm/versions/node/v24.11.0/bin:${process.env.PATH ?? ''}`,
    },
  })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-1200) }
}

function replyString(replies) {
  return (replies ?? []).map((item) => {
    if (typeof item === 'string') return item
    return String(item?.text ?? '')
  }).join('\n')
}

/**
 * Evaluate one turn's `expect` block against an observation.
 * Returns a list of human-readable failure strings (empty = pass).
 */
export function evaluateExpectations(expect = {}, observation = {}) {
  const failures = []
  const {
    action = null,
    newTasks = [],
    lastNewTask = null,
    receipt = null,
    replies = [],
    memory = '',
    life = {},
    workspace = null,
    test = null,
  } = observation
  const replyText = replyString(replies)
  const replyLower = replyText.toLowerCase()

  if (Array.isArray(expect.action) && !expect.action.includes(action)) {
    failures.push(`action=${action} not in ${JSON.stringify(expect.action)}`)
  }
  if (expect.noNewTask === true && newTasks.length !== 0) {
    failures.push(`expected no new task, got ${newTasks.map((t) => t.id).join(',')}`)
  }
  if (expect.newTask === true && newTasks.length !== 1) {
    failures.push(`expected 1 new task, got ${newTasks.length}`)
  }
  if (expect.taskStatus && lastNewTask?.status !== expect.taskStatus) {
    failures.push(`task status=${lastNewTask?.status} expected ${expect.taskStatus}`)
  }
  if (expect.receiptOutcome && receipt?.outcome !== expect.receiptOutcome) {
    failures.push(`receipt outcome=${receipt?.outcome} expected ${expect.receiptOutcome}`)
  }
  if (Array.isArray(expect.replyIncludesAny) && expect.replyIncludesAny.length > 0) {
    const tokens = expect.replyIncludesAny.map((item) => String(item).toLowerCase())
    if (!tokens.some((token) => replyLower.includes(token))) {
      failures.push(`reply missing any of ${JSON.stringify(expect.replyIncludesAny)}`)
    }
  }
  if (Array.isArray(expect.replyIncludesAll) && expect.replyIncludesAll.length > 0) {
    const tokens = expect.replyIncludesAll.map((item) => String(item).toLowerCase())
    const missing = tokens.filter((token) => !replyLower.includes(token))
    if (missing.length > 0) failures.push(`reply missing ${JSON.stringify(missing)}`)
  }
  if (typeof expect.replyNotMatch === 'string' && new RegExp(expect.replyNotMatch, 'i').test(replyText)) {
    failures.push(`reply matched forbidden pattern ${expect.replyNotMatch}`)
  }
  if (Array.isArray(expect.memoryIncludesAny) && expect.memoryIncludesAny.length > 0) {
    const tokens = expect.memoryIncludesAny.map((item) => String(item).toLowerCase())
    if (!tokens.some((token) => memory.includes(token))) {
      failures.push(`memory missing any of ${JSON.stringify(expect.memoryIncludesAny)}`)
    }
  }
  if (expect.workspaceFileContains && workspace !== null) {
    const target = join(workspace, expect.workspaceFileContains.path)
    const content = existsSync(target) ? readFileSync(target, 'utf8') : null
    if (content === null || !content.toLowerCase().includes(String(expect.workspaceFileContains.text).toLowerCase())) {
      failures.push(`workspace file ${expect.workspaceFileContains.path} missing ${expect.workspaceFileContains.text}`)
    }
  }
  if (Array.isArray(expect.workspaceFileAbsent) && workspace !== null) {
    for (const path of expect.workspaceFileAbsent) {
      if (existsSync(join(workspace, path))) failures.push(`workspace file ${path} still exists`)
    }
  }
  const lifeExpectations = [
    ['reminder', 'reminders', 'reminder'],
    ['todo', 'todos', 'todo'],
    ['expiry', 'expiry', 'expiry'],
    ['watch', 'watch', 'watch'],
    ['calendar', 'calendar', 'calendar'],
  ]
  for (const [key, table, label] of lifeExpectations) {
    const criteria = expect[`${key}Exists`]
    if (criteria !== undefined) {
      const matched = rowsMatching(life[table] ?? [], criteria)
      if (matched.length === 0) failures.push(`${label} not found matching ${JSON.stringify(criteria)}`)
    }
    const absent = expect[`${key}Absent`]
    if (absent !== undefined) {
      const matched = rowsMatching(life[table] ?? [], absent)
      if (matched.length > 0) failures.push(`${label} unexpectedly found matching ${JSON.stringify(absent)}`)
    }
  }
  let testResult = test
  if (expect.testPass === true && workspace !== null) {
    testResult = testResult ?? runWorkspaceTest(workspace)
    if (!testResult.ok) failures.push(`workspace test failed: ${testResult.output.slice(-300)}`)
  }
  return { failures, test: testResult, replyText }
}
