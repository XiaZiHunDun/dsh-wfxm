#!/usr/bin/env node
/**
 * Local full-chain scripted dialogue verification (docs/16 §12.355).
 *
 * Runs the real chain through `scripts/dev-web.mjs`: inbound → orchestrator
 * (real model) → task worker → real dsh executor → receipts → outbox, only the
 * transport is loopback. The scenario is a JSON list of turns with invariants
 * (no exact wording assertions), plus a disposable git fixture repo for dev
 * tasks and a restart turn to verify persistence.
 *
 * Usage:
 *   node scripts/dialog-eval.mjs --scenario scripts/fixtures/dialog-pilot-20.json \
 *     --root /tmp/dialog-pilot --port 8799
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const DEFAULT_ENV_FILE = '/home/ailearn/zero-test/config/serve.env'
const DEFAULT_DSH_HOME = '/home/ailearn/zero-test/dsh'

function parseArgs(argv) {
  const args = {
    scenario: join(REPO_ROOT, 'scripts/fixtures/dialog-pilot-20.json'),
    root: '/tmp/dialog-pilot',
    port: 8799,
    envFile: DEFAULT_ENV_FILE,
    report: null,
    keepServer: false,
    fresh: true,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--scenario' && next) { args.scenario = resolve(next); i += 1 }
    else if (arg === '--root' && next) { args.root = resolve(next); i += 1 }
    else if (arg === '--port' && next) { args.port = Number(next); i += 1 }
    else if (arg === '--env-file' && next) { args.envFile = resolve(next); i += 1 }
    else if (arg === '--report' && next) { args.report = resolve(next); i += 1 }
    else if (arg === '--keep-server') args.keepServer = true
    else if (arg === '--no-fresh') args.fresh = false
  }
  if (!Number.isInteger(args.port) || args.port <= 0) throw new Error('invalid --port')
  return args
}

function readEnvFile(path) {
  const out = {}
  if (!existsSync(path)) return out
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function setupFixture(workspace) {
  mkdirSync(workspace, { recursive: true })
  writeFile(join(workspace, 'package.json'), `${JSON.stringify({
    name: 'dialog-fixture',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2)}\n`)
  writeFile(join(workspace, 'README.md'), '# Dialog Fixture\n\nSmall repo used by local dialogue verification.\n')
  writeFile(join(workspace, 'src/math.js'), [
    'export function add(a, b) {',
    '  return a + b',
    '}',
    '',
    'export function subtract(a, b) {',
    '  // Intentional bug for the dialogue fixture: should subtract b.',
    '  return a + b',
    '}',
    '',
  ].join('\n'))
  writeFile(join(workspace, 'test/math.test.js'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { add, subtract } from '../src/math.js'",
    '',
    "test('add', () => {",
    '  assert.equal(add(2, 3), 5)',
    '})',
    '',
    "test('subtract', () => {",
    '  assert.equal(subtract(5, 2), 3)',
    '})',
    '',
  ].join('\n'))
  writeFile(join(workspace, '.gitignore'), 'node_modules\n*.log\n')
  const git = (args) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
  git(['init', '-q'])
  git(['config', 'user.email', 'dialog@example.invalid'])
  git(['config', 'user.name', 'dialog-pilot'])
  git(['add', '.'])
  git(['commit', '-q', '-m', 'fixture: initial broken subtract'])
}

function serverEnv(args, reset) {
  const fileEnv = readEnvFile(args.envFile)
  const env = {
    ...process.env,
    ...fileEnv,
    PATH: `/home/ailearn/.local/bin:/home/ailearn/.nvm/versions/node/v24.11.0/bin:${process.env.PATH ?? ''}`,
    DSH_HOME: process.env.DSH_HOME ?? DEFAULT_DSH_HOME,
    DSH_WFXM_MEMORY_PROVIDER: 'local',
    DSH_WFXM_FOREGROUND: 'orchestrator',
    DSH_WFXM_DEV_EXECUTOR: 'dsh',
    DSH_WFXM_DEV_ROOT: args.root,
    DSH_WFXM_DEV_PORT: String(args.port),
    // Synchronous harness: `/api/send` drains the task itself; a concurrent idle
    // drain races with the send and can leave a steered task queued (F32).
    DSH_WFXM_DEV_IDLE_MS: '0',
    DSH_WFXM_AUDIT_DB: join(args.root, 'ops.sqlite'),
    DSH_WFXM_SESSION_INDEX: '1',
    DSH_WFXM_EXECUTOR_TIMEOUT_MS: '600000',
    DSH_WFXM_DECIDE_TIMEOUT_MS: '60000',
  }
  delete env.LD_LIBRARY_PATH
  if (reset) env.DSH_WFXM_DEV_RESET = '1'
  else delete env.DSH_WFXM_DEV_RESET
  return env
}

function startServer(args, reset, logPath) {
  const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts/dev-web.mjs')], {
    cwd: REPO_ROOT,
    env: serverEnv(args, reset),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk.toString()
    writeFile(logPath, output)
  })
  child.stderr.on('data', (chunk) => {
    output += chunk.toString()
    writeFile(logPath, output)
  })
  return { child, getOutput: () => output }
}

async function waitReady(server, timeoutMs = 90_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const output = server.getOutput()
    if (output.includes('dev-web ready:') && output.includes('[front] decision runtime warm')) return true
    if (server.child.exitCode !== null) {
      throw new Error(`dev-web exited early (${server.child.exitCode}):\n${output.slice(-2000)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`dev-web not ready in ${timeoutMs}ms:\n${server.getOutput().slice(-2000)}`)
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.child.kill('SIGKILL')
      resolve()
    }, 10_000)
    server.child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function postSend(baseUrl, text, timeoutMs = 600_000) {
  const response = await fetch(`${baseUrl}/api/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`POST /api/send ${response.status}: ${JSON.stringify(body)}`)
  return body
}

function queryDb(dbPath, fn) {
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

function latestRoute(dbPath) {
  return queryDb(dbPath, (db) => {
    const rows = db.prepare(
      'SELECT action, target_task_id, reason FROM route_decisions ORDER BY rowid DESC LIMIT 1',
    ).all()
    return rows[0] ?? null
  })
}

function latestReceiptFor(dbPath, taskId) {
  return queryDb(dbPath, (db) => {
    const rows = db.prepare(
      'SELECT outcome, summary, seq, delivered_at FROM receipts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1',
    ).all(taskId)
    return rows[0] ?? null
  })
}

function memoryText(dbPath) {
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

function lifeRows(dbPath, table, columns) {
  return queryDb(dbPath, (db) => {
    try {
      return db.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid DESC`).all()
    } catch {
      return []
    }
  }) ?? []
}

function rowsMatching(rows, criteria) {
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

function runWorkspaceTest(workspace) {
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

function evaluateTurn(turn, context) {
  const { response, before, dbPath, workspace } = context
  const expect = turn.expect ?? {}
  const failures = []
  const action = latestRoute(dbPath)?.action ?? null
  const tasksAfter = Array.isArray(response.tasks) ? response.tasks : []
  const beforeIds = new Set(before.taskIds)
  const newTasks = tasksAfter.filter((task) => !beforeIds.has(task.id))
  const replyText = (response.replies ?? []).map((item) => String(item.text ?? '')).join('\n')
  const replyLower = replyText.toLowerCase()
  const lastNewTask = newTasks.at(-1) ?? null
  const receipt = lastNewTask === null ? null : latestReceiptFor(dbPath, lastNewTask.id)
  const memory = memoryText(dbPath)
  const life = {
    reminders: lifeRows(dbPath, 'reminders', 'text,status,due_at,repeat'),
    todos: lifeRows(dbPath, 'todos', 'text,status,priority,due_at,note'),
    expiry: lifeRows(dbPath, 'expiry_items', 'name,kind,due_date,repeat,lead_days,status'),
    watch: lifeRows(dbPath, 'watch_subscriptions', 'name,url,interval_minutes'),
    calendar: lifeRows(dbPath, 'calendar_events', 'summary,start_at,end_at'),
  }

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
    if (missing.length > 0) {
      failures.push(`reply missing ${JSON.stringify(missing)}`)
    }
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
  if (expect.workspaceFileContains) {
    const target = join(workspace, expect.workspaceFileContains.path)
    const content = existsSync(target) ? readFileSync(target, 'utf8') : null
    if (content === null || !content.toLowerCase().includes(String(expect.workspaceFileContains.text).toLowerCase())) {
      failures.push(`workspace file ${expect.workspaceFileContains.path} missing ${expect.workspaceFileContains.text}`)
    }
  }
  if (Array.isArray(expect.workspaceFileAbsent)) {
    for (const path of expect.workspaceFileAbsent) {
      if (existsSync(join(workspace, path))) {
        failures.push(`workspace file ${path} still exists`)
      }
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
      const matched = rowsMatching(life[table], criteria)
      if (matched.length === 0) {
        failures.push(`${label} not found matching ${JSON.stringify(criteria)}`)
      }
    }
    const absent = expect[`${key}Absent`]
    if (absent !== undefined) {
      const matched = rowsMatching(life[table], absent)
      if (matched.length > 0) {
        failures.push(`${label} unexpectedly found matching ${JSON.stringify(absent)}`)
      }
    }
  }
  let test = null
  if (expect.testPass === true) {
    test = runWorkspaceTest(workspace)
    if (!test.ok) failures.push(`workspace test failed: ${test.output.slice(-300)}`)
  }

  return {
    id: turn.id,
    text: turn.text,
    pass: failures.length === 0,
    failures,
    action,
    routeReason: latestRoute(dbPath)?.reason ?? null,
    newTasks: newTasks.map((task) => ({ id: task.id, status: task.status, intent: task.intent })),
    receipt,
    replies: response.replies ?? [],
    memoryMatched: expect.memoryIncludesAny
      ? expect.memoryIncludesAny.filter((token) => memory.includes(String(token).toLowerCase()))
      : undefined,
    life: {
      reminders: life.reminders.length,
      todos: life.todos.length,
      expiry: life.expiry.length,
      watch: life.watch.length,
      calendar: life.calendar.length,
    },
    test,
    responseError: response.error ?? null,
  }
}

function markdownReport(report) {
  const lines = [
    `# Dialog verification report`,
    '',
    `- scenario: ${report.scenario}`,
    `- root: ${report.root}`,
    `- started: ${report.startedAt}`,
    `- passed: **${report.passed}/${report.total}**`,
    `- dev tasks: ${report.devTasks.length}`,
    '',
    '| # | turn | result | action | task/receipt | failures |',
    '|---:|---|---|---|---|---|',
  ]
  for (const turn of report.turns) {
    const taskText = turn.newTasks.length === 0
      ? '—'
      : `${turn.newTasks.at(-1)?.status ?? '?'}/${turn.receipt?.outcome ?? '—'}`
    lines.push(`| ${turn.id} | ${turn.text.replace(/\|/g, '\\|').slice(0, 40)} | ${turn.pass ? 'PASS' : 'FAIL'} | ${turn.action ?? '—'} | ${taskText} | ${turn.failures.join('; ').replace(/\|/g, '\\|') || '—'} |`)
  }
  lines.push('', '## Dev task evidence', '')
  for (const task of report.devTasks) {
    lines.push(`- ${task.id}: status=${task.status}, receipt=${task.receipt?.outcome ?? '—'}, test=${task.test?.ok ?? '—'}`)
    lines.push(`  - replies: ${task.replies.map((item) => String(item.text ?? '').replace(/\n/g, ' ').slice(0, 180)).join(' | ')}`)
  }
  lines.push('', '## Memory after run', '', '```', report.memory.slice(0, 4000), '```')
  return `${lines.join('\n')}\n`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const scenario = JSON.parse(readFileSync(args.scenario, 'utf8'))
  const turns = Array.isArray(scenario.turns) ? scenario.turns : []
  if (turns.length === 0) throw new Error('scenario has no turns')

  if (args.fresh && existsSync(args.root)) rmSync(args.root, { recursive: true, force: true })
  mkdirSync(args.root, { recursive: true })
  const workspace = join(args.root, 'workspace')
  setupFixture(workspace)

  const dbPath = join(args.root, 'ops.sqlite')
  const serverLog = join(args.root, 'dev-web.log')
  let server = startServer(args, true, serverLog)
  await waitReady(server)

  const baseUrl = `http://127.0.0.1:${args.port}`
  const results = []
  let state = await (await fetch(`${baseUrl}/api/state`)).json()
  let taskIds = (state.tasks ?? []).map((task) => task.id)
  const startedAt = new Date().toISOString()
  let stopped = false
  try {
    for (const turn of turns) {
      if (typeof turn.waitMs === 'number' && turn.waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, turn.waitMs))
        results.push({
          id: turn.id,
          text: turn.text ?? `(wait ${turn.waitMs}ms)`,
          pass: true,
          failures: [],
          action: 'wait',
          newTasks: [],
          receipt: null,
          replies: [],
        })
        console.log(`PASS T${String(turn.id).padStart(2, '0')} action=wait ${turn.waitMs}ms`)
        continue
      }
      if (turn.restart === true) {
        await stopServer(server)
        server = startServer(args, false, serverLog)
        await waitReady(server)
        const restartedState = await (await fetch(`${baseUrl}/api/state`)).json()
        taskIds = (restartedState.tasks ?? []).map((task) => task.id)
        results.push({
          id: turn.id,
          text: turn.text ?? '(restart dev-web, keep DB)',
          pass: true,
          failures: [],
          action: 'restart',
          newTasks: [],
          receipt: null,
          replies: [],
        })
        continue
      }
      const before = { taskIds: [...taskIds] }
      const response = await postSend(baseUrl, turn.text)
      const evaluated = evaluateTurn(turn, { response, before, dbPath, workspace })
      results.push(evaluated)
      taskIds = (response.tasks ?? []).map((task) => task.id)
      const marker = evaluated.pass ? 'PASS' : 'FAIL'
      console.log(`${marker} T${String(turn.id).padStart(2, '0')} action=${evaluated.action ?? '—'} ${evaluated.failures.join('; ')}`)
    }
  } finally {
    if (!args.keepServer) {
      await stopServer(server)
      stopped = true
    }
  }

  const memory = memoryText(dbPath)
  const report = {
    scenario: args.scenario,
    root: args.root,
    startedAt,
    total: results.length,
    passed: results.filter((item) => item.pass).length,
    turns: results,
    devTasks: results.filter((item) => item.newTasks.length > 0),
    memory,
  }
  const reportPath = args.report ?? join(args.root, 'report.json')
  writeFile(reportPath, JSON.stringify(report, null, 2))
  writeFile(reportPath.replace(/\.json$/, '.md'), markdownReport(report))
  console.log(`\ndialog-eval: ${report.passed}/${report.total} passed · report=${reportPath}`)
  if (!stopped && args.keepServer) console.log(`server still running at ${baseUrl}`)
  if (report.passed !== report.total) process.exitCode = 1
}

main().catch((error) => {
  console.error(`dialog-eval failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
