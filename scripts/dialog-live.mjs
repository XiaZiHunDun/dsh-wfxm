#!/usr/bin/env node
/**
 * Live Feishu dialogue verification runner (docs/16 §12.359).
 *
 * Replays the same scenario JSON shape as `scripts/dialog-eval.mjs`, but sends
 * messages as the owner through `lark-cli` into the real test chat and polls the
 * production `ops.sqlite` for inbox/route/outbox/task state. Use this for
 * channel-level checks (real long connection, restart recall, task receipts,
 * stop control); use `dialog-eval.mjs` for fast local full-chain runs.
 *
 * Usage:
 *   node scripts/dialog-live.mjs --scenario scripts/fixtures/dialog-live-25.json \
 *     --chat oc_... --db /home/ailearn/zero-test/data/ops.sqlite \
 *     --workspace /home/ailearn/zero-test/data/workspace \
 *     --env-file /home/ailearn/zero-test/config/serve.env \
 *     --restart-command "/home/ailearn/zero-test/app/current/dsh-wfxm restart --env-file ..."
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadEnvFile } from './lib/env-file.mjs'
import {
  evaluateExpectations,
  latestReceiptFor,
  memoryText,
  readLife,
} from './lib/dialog-verify.mjs'
import { prepareLarkEnv, sendLarkText, waitFor } from './lib/live-lark.mjs'

const DEFAULT_ENV_FILE = '/home/ailearn/zero-test/config/serve.env'

function parseArgs(argv) {
  const args = {
    scenario: null,
    chat: null,
    db: null,
    workspace: null,
    envFile: DEFAULT_ENV_FILE,
    report: '/tmp/dialog-live/report.json',
    restartCommand: null,
    restartWaitMs: 6000,
    vars: {},
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--scenario' && next) { args.scenario = resolve(next); i += 1 }
    else if (arg === '--chat' && next) { args.chat = next; i += 1 }
    else if (arg === '--db' && next) { args.db = resolve(next); i += 1 }
    else if (arg === '--workspace' && next) { args.workspace = resolve(next); i += 1 }
    else if (arg === '--env-file' && next) { args.envFile = resolve(next); i += 1 }
    else if (arg === '--report' && next) { args.report = resolve(next); i += 1 }
    else if (arg === '--restart-command' && next) { args.restartCommand = next; i += 1 }
    else if (arg === '--restart-wait-ms' && next) { args.restartWaitMs = Number(next); i += 1 }
    else if (arg === '--var' && next) {
      const index = next.indexOf('=')
      if (index < 1) throw new Error(`invalid --var ${next}`)
      args.vars[next.slice(0, index)] = next.slice(index + 1)
      i += 1
    }
  }
  if (!args.scenario) throw new Error('--scenario is required')
  return args
}

function applyVars(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{(\w+)\}\}/g, (match, key) => (key in vars ? String(vars[key]) : match))
  }
  if (Array.isArray(value)) return value.map((item) => applyVars(item, vars))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = applyVars(item, vars)
    return out
  }
  return value
}

function payloadText(row) {
  if (!row) return ''
  try {
    const payload = JSON.parse(row.payload_json ?? '{}')
    if (typeof payload.text === 'string') return payload.text
    if (typeof payload.markdown === 'string') return payload.markdown
    return JSON.stringify(payload).slice(0, 400)
  } catch {
    return String(row.payload_json ?? '')
  }
}

function markdownReport(report) {
  const lines = [
    '# Live dialog verification report',
    '',
    `- scenario: ${report.scenario}`,
    `- chat: ${report.chat}`,
    `- started: ${report.startedAt}`,
    `- passed: **${report.passed}/${report.total}**`,
    `- dev tasks: ${report.devTasks.length}`,
    '',
    '| # | turn | result | action/reason | task/receipt | failures |',
    '|---:|---|---|---|---|---|',
  ]
  for (const turn of report.turns) {
    const taskText = turn.task ? `${turn.task.status}/${turn.receipt?.outcome ?? '—'}` : '—'
    lines.push(`| ${turn.id} | ${String(turn.text).replace(/\|/g, '\\|').slice(0, 40)} | ${turn.pass ? 'PASS' : 'FAIL'} | ${turn.action ?? '—'}/${turn.routeReason ?? '—'} | ${taskText} | ${turn.failures.join('; ').replace(/\|/g, '\\|') || '—'} |`)
  }
  lines.push('', '## Dev task evidence', '')
  for (const task of report.devTasks) {
    lines.push(`- T${task.id} ${task.task.ref ?? task.task.id}: status=${task.task.status}, receipt=${task.receipt?.outcome ?? '—'}`)
    lines.push(`  - replies: ${task.replies.map((item) => String(item).replace(/\n/g, ' ').slice(0, 180)).join(' | ')}`)
  }
  return `${lines.join('\n')}\n`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const fileEnv = loadEnvFile(args.envFile)
  const env = prepareLarkEnv({ ...process.env, ...fileEnv })
  const chatId = args.chat ?? env.DSH_WFXM_CHAT
  if (!chatId) throw new Error('--chat or DSH_WFXM_CHAT is required')
  const dataDir = env.DSH_WFXM_DATA_DIR ?? '/home/ailearn/zero-test/data'
  const dbPath = args.db ?? env.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite')
  const workspace = args.workspace ?? join(dirname(dbPath), 'workspace')
  const scenario = JSON.parse(readFileSync(args.scenario, 'utf8'))
  const runId = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`
  const vars = { runId, workspace, ...(scenario.vars ?? {}), ...args.vars }
  const turns = applyVars(Array.isArray(scenario.turns) ? scenario.turns : [], vars)
  if (turns.length === 0) throw new Error('scenario has no turns')

  mkdirSync(workspace, { recursive: true })
  for (const [path, content] of Object.entries(applyVars(scenario.setupFiles ?? {}, vars))) {
    const target = resolve(workspace, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, String(content))
  }

  const db = new DatabaseSync(dbPath, { readOnly: true })
  const startedAt = new Date().toISOString()
  const results = []

  async function runTurn(turn) {
    if (typeof turn.waitMs === 'number' && turn.waitMs > 0) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, turn.waitMs))
      results.push({ id: turn.id, text: turn.text ?? `(wait ${turn.waitMs}ms)`, pass: true, failures: [], action: 'wait', routeReason: null, replies: [], task: null, receipt: null, newTasks: [] })
      console.log(`PASS T${String(turn.id).padStart(2, '0')} action=wait ${turn.waitMs}ms`)
      return
    }
    if (turn.restart === true) {
      const command = turn.restartCommand ?? args.restartCommand ?? env.DSH_WFXM_RESTART_CMD
      if (!command) throw new Error(`T${turn.id} needs --restart-command or DSH_WFXM_RESTART_CMD`)
      const result = spawnSync('bash', ['-lc', command], {
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...env, PATH: `/home/ailearn/.nvm/versions/node/v24.11.0/bin:${env.PATH ?? ''}` },
      })
      if (result.status !== 0) throw new Error(`restart command failed (${result.status}): ${result.stderr}`)
      await new Promise((resolveSleep) => setTimeout(resolveSleep, Number(turn.restartWaitMs ?? args.restartWaitMs)))
      const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().split('\n').slice(-4).join(' | ')
      results.push({ id: turn.id, text: turn.text ?? '(restart service)', pass: true, failures: [], action: 'restart', routeReason: null, replies: [tail], task: null, receipt: null, newTasks: [] })
      console.log(`PASS T${String(turn.id).padStart(2, '0')} action=restart`)
      return
    }

    if (turn.duplicate === true) {
      const firstSent = sendLarkText({ chatId, text: turn.text, env })
      if (!firstSent.ok) throw new Error(`T${turn.id} first send failed: ${firstSent.error}`)
      const secondSent = sendLarkText({ chatId, text: turn.text, env })
      if (!secondSent.ok) throw new Error(`T${turn.id} second send failed: ${secondSent.error}`)
      const inboxOf = (messageId) => db.prepare(
        "select * from inbox where json_extract(content_json,'$.externalMsgId') = ? order by received_at desc limit 1",
      ).get(messageId)
      const firstInbox = await waitFor(() => inboxOf(firstSent.messageId), {
        timeoutMs: turn.inboxTimeoutMs ?? 20_000,
        label: `inbox first T${turn.id}`,
      })
      const secondInbox = await waitFor(() => inboxOf(secondSent.messageId), {
        timeoutMs: turn.inboxTimeoutMs ?? 20_000,
        label: `inbox second T${turn.id}`,
      })
      const routeOf = (inboxId) => db.prepare(
        'select * from route_decisions where trigger_id = ? order by created_at desc limit 1',
      ).get(inboxId)
      const secondRoute = await waitFor(() => routeOf(secondInbox.id), {
        timeoutMs: turn.routeTimeoutMs ?? 45_000,
        label: `route second T${turn.id}`,
      })
      const firstRoute = await waitFor(() => routeOf(firstInbox.id), {
        timeoutMs: turn.firstRouteTimeoutMs ?? 60_000,
        label: `route first T${turn.id}`,
      })
      const failures = []
      if (secondInbox.status !== 'done') {
        failures.push(`second inbox status=${secondInbox.status} expected done`)
      }
      if (secondRoute.action !== 'ignore' || !String(secondRoute.reason ?? '').includes('duplicate content')) {
        failures.push(`second route=${secondRoute.action}/${secondRoute.reason}`)
      }
      if (String(firstRoute.reason ?? '').includes('duplicate content')) {
        failures.push(`first route unexpectedly duplicate: ${firstRoute.reason}`)
      }
      const secondTask = db.prepare('select id from tasks where origin_msg_id = ?').get(secondInbox.msg_id)
      if (secondTask) failures.push(`second message created task ${secondTask.id}`)
      const secondOutbox = db.prepare('select id from outbox where reply_to_msg_id = ?').all(secondSent.messageId)
      if (secondOutbox.length > 0) failures.push(`second message produced ${secondOutbox.length} outbox row(s)`)
      const row = {
        id: turn.id,
        text: turn.text,
        pass: failures.length === 0,
        failures,
        action: secondRoute.action ?? null,
        routeReason: secondRoute.reason ?? null,
        replies: [],
        task: null,
        receipt: null,
        newTasks: [],
      }
      results.push(row)
      console.log(`${row.pass ? 'PASS' : 'FAIL'} T${String(turn.id).padStart(2, '0')} ${row.action}/${row.routeReason} duplicate-burst`)
      return
    }

    let targetTask = null
    if (turn.control === 'stop') {
      targetTask = turn.targetTaskRef
        ? db.prepare('select * from tasks where task_ref = ? order by created_at desc limit 1').get(turn.targetTaskRef)
        : db.prepare("select * from tasks where status in ('queued','running','waiting_input') order by created_at desc limit 1").get()
      if (!targetTask) throw new Error(`T${turn.id}: no live task to stop`)
    }

    const sent = sendLarkText({ chatId, text: turn.text, env })
    if (!sent.ok) throw new Error(`T${turn.id} send failed: ${sent.error}`)
    const msgId = sent.messageId
    const inbox = await waitFor(
      () => db.prepare("select * from inbox where json_extract(content_json,'$.externalMsgId') = ? order by received_at desc limit 1").get(msgId),
      { timeoutMs: turn.inboxTimeoutMs ?? 20_000, label: `inbox T${turn.id}` },
    )
    const route = await waitFor(
      () => db.prepare('select * from route_decisions where trigger_id = ? order by created_at desc limit 1').get(inbox.id),
      { timeoutMs: turn.routeTimeoutMs ?? 45_000, label: `route T${turn.id}` },
    )

    let task = null
    let receipt = null
    let replies = []
    if (turn.control === 'stop') {
      const cancelled = await waitFor(() => {
        const row = db.prepare('select * from tasks where id = ?').get(targetTask.id)
        return row?.status === 'cancelled' ? row : null
      }, { timeoutMs: turn.taskTimeoutMs ?? 45_000, label: `cancelled T${turn.id}` })
      task = cancelled
      const rows = await waitFor(
        () => {
          const found = db.prepare("select * from outbox where task_id = ? and topic = 'task.receipt' and status = 'sent' order by created_at desc").all(task.id)
          return found.length > 0 ? found : null
        },
        { timeoutMs: 30_000, label: `receipt T${turn.id}` },
      )
      receipt = latestReceiptFor(dbPath, task.id)
      replies = rows.map(payloadText)
    } else if (turn.task === true) {
      task = await waitFor(
        () => db.prepare('select * from tasks where origin_msg_id = ? order by created_at desc limit 1').get(inbox.msg_id),
        { timeoutMs: 30_000, label: `task T${turn.id}` },
      )
      if (turn.expectRunning === true) {
        task = await waitFor(() => {
          const row = db.prepare('select * from tasks where id = ?').get(task.id)
          return row?.status === 'running' ? row : null
        }, { timeoutMs: turn.taskTimeoutMs ?? 30_000, label: `running T${turn.id}` })
        const acks = db.prepare("select * from outbox where reply_to_msg_id = ? and status = 'sent' order by created_at asc").all(msgId)
        replies = acks.map(payloadText)
      } else {
        task = await waitFor(() => {
          const row = db.prepare('select * from tasks where id = ?').get(task.id)
          return row && ['succeeded', 'failed', 'cancelled', 'needs_review', 'waiting_approval', 'waiting_input'].includes(row.status) ? row : null
        }, { timeoutMs: turn.taskTimeoutMs ?? 180_000, label: `task terminal T${turn.id}` })
        const rows = await waitFor(
          () => {
            const found = db.prepare("select * from outbox where task_id = ? and topic = 'task.receipt' and status = 'sent' order by created_at desc").all(task.id)
            return found.length > 0 ? found : null
          },
          { timeoutMs: 45_000, label: `receipt T${turn.id}` },
        )
        receipt = latestReceiptFor(dbPath, task.id)
        const acks = db.prepare("select * from outbox where reply_to_msg_id = ? and status = 'sent' order by created_at asc").all(msgId)
        replies = [...acks.map(payloadText), ...rows.map(payloadText)]
      }
    } else {
      const rows = await waitFor(
        () => {
          const found = db.prepare("select * from outbox where reply_to_msg_id = ? and status = 'sent' order by created_at asc").all(msgId)
          return found.length > 0 ? found : null
        },
        { timeoutMs: turn.replyTimeoutMs ?? 45_000, label: `reply T${turn.id}` },
      )
      replies = rows.map(payloadText)
    }

    const newTasks = turn.task === true && task ? [{ id: task.id, status: task.status, intent: task.intent, ref: task.task_ref }] : []
    const lastNewTask = turn.control === 'stop' ? { id: task.id, status: task.status, intent: task.intent, ref: task.task_ref } : (newTasks.at(-1) ?? null)
    const observation = {
      action: route.action ?? null,
      newTasks,
      lastNewTask,
      receipt,
      replies,
      memory: memoryText(dbPath),
      life: readLife(dbPath),
      workspace,
    }
    const { failures } = evaluateExpectations(turn.expect ?? {}, observation)
    const row = {
      id: turn.id,
      text: turn.text,
      pass: failures.length === 0,
      failures,
      action: route.action ?? null,
      routeReason: route.reason ?? null,
      replies,
      task: task ? { id: task.id, ref: task.task_ref, status: task.status, risk: task.risk_level } : null,
      receipt,
      newTasks,
    }
    results.push(row)
    console.log(`${row.pass ? 'PASS' : 'FAIL'} T${String(turn.id).padStart(2, '0')} ${row.action}/${row.routeReason} task=${task?.task_ref ?? '-'} ${replies.join(' | ').slice(0, 120).replace(/\n/g, ' ')}`)
  }

  for (const turn of turns) {
    try {
      await runTurn(turn)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.log(`ERROR T${turn.id}: ${message}`)
      results.push({ id: turn.id, text: turn.text, pass: false, failures: [message], action: null, routeReason: null, replies: [], task: null, receipt: null, newTasks: [] })
      break
    }
  }

  const report = {
    scenario: args.scenario,
    chat: chatId,
    db: dbPath,
    workspace,
    runId,
    startedAt,
    total: results.length,
    passed: results.filter((item) => item.pass).length,
    turns: results,
    devTasks: results.filter((item) => item.newTasks.length > 0),
  }
  mkdirSync(dirname(args.report), { recursive: true })
  writeFileSync(args.report, JSON.stringify(report, null, 2))
  writeFileSync(args.report.replace(/\.json$/, '.md'), markdownReport(report))
  console.log(`\ndialog-live: ${report.passed}/${report.total} passed · report=${args.report}`)
  if (report.passed !== report.total) process.exitCode = 1
}

main().catch((error) => {
  console.error(`dialog-live failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
