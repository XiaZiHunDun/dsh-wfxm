#!/usr/bin/env node
/**
 * Local full-chain scripted dialogue verification (docs/16 §12.355 / §12.359).
 *
 * Runs the real chain through `scripts/dev-web.mjs`: inbound → orchestrator
 * (real model) → task worker → real dsh executor → receipts → outbox, only the
 * transport is loopback. Scenarios are JSON lists of turns with the shared
 * `expect` vocabulary in `scripts/lib/dialog-verify.mjs` — the same vocabulary
 * `scripts/dialog-live.mjs` uses on the real Feishu channel.
 *
 * Usage:
 *   node scripts/dialog-eval.mjs --scenario scripts/fixtures/dialog-pilot-20.json \
 *     --root /tmp/dialog-pilot --port 8799
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnvFile } from './lib/env-file.mjs'
import {
  evaluateExpectations,
  latestReceiptFor,
  latestRoute,
  memoryText,
  readLife,
} from './lib/dialog-verify.mjs'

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
  const fileEnv = loadEnvFile(args.envFile)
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

function evaluateTurn(turn, context) {
  const { response, before, dbPath, workspace } = context
  const expect = turn.expect ?? {}
  const action = latestRoute(dbPath)?.action ?? null
  const tasksAfter = Array.isArray(response.tasks) ? response.tasks : []
  const beforeIds = new Set(before.taskIds)
  const newTasks = tasksAfter.filter((task) => !beforeIds.has(task.id))
  const lastNewTask = newTasks.at(-1) ?? null
  const receipt = lastNewTask === null ? null : latestReceiptFor(dbPath, lastNewTask.id)
  const life = readLife(dbPath)
  const { failures, test, replyText } = evaluateExpectations(expect, {
    action,
    newTasks,
    lastNewTask,
    receipt,
    replies: response.replies ?? [],
    memory: memoryText(dbPath),
    life,
    workspace,
  })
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
      ? expect.memoryIncludesAny.filter((token) => memoryText(dbPath).includes(String(token).toLowerCase()))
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
    replyText,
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
