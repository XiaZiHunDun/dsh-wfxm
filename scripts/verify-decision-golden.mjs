#!/usr/bin/env node
/**
 * Decision golden set for the front desk (docs/33 §4.7 / §五 S-F).
 *
 * 30 table-driven rows, five destinations, no network and no model process:
 *
 *   desk        — S1 rule atoms (reminders / todos) answer before the model
 *   quick       — read-only probes answer locally
 *   bypass      — ① resolved the turn elsewhere (target / duplicate / no thread)
 *   model       — each of the seven actions parsed from canned JSON
 *   degradation — never a task, always `DEGRADED_REPLY` (P5-A)
 *
 * Metrics this suite can see deterministically: degradation rate and
 * `unknown-action` rate. Latency (P95) needs a real model and stays out.
 *
 * Run: node scripts/verify-decision-golden.mjs [--json <path>]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')

const tsc = join(repoRoot, 'plugins', 'executor', 'node_modules', 'typescript', 'bin', 'tsc')
function buildIfStale(pkg) {
  const lib = join(repoRoot, 'plugins', pkg, 'lib', 'index.js')
  const srcDir = join(repoRoot, 'plugins', pkg, 'src')
  const libTime = existsSync(lib) ? statSync(lib).mtimeMs : 0
  const newestSrc = readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .reduce((max, name) => Math.max(max, statSync(join(srcDir, name)).mtimeMs), 0)
  if (libTime < newestSrc) {
    execFileSync(process.execPath, [tsc, '-p', join(repoRoot, 'plugins', pkg, 'tsconfig.json')], { stdio: 'inherit' })
  }
}
buildIfStale('orchestrator')

const { createOrchestratorForeground, DEGRADED_REPLY, NON_TEXT_REPLY, isFrontDeskNote } =
  await import('../plugins/orchestrator/lib/index.js')

/** 2026-11-11T10:00Z = 18:00 in Shanghai; every relative time below is in the future. */
const NOW = new Date('2026-11-11T10:00:00.000Z')
const THREAD = { id: 'th_golden' }

let pass = 0
let fail = 0
const rows = []
const jsonFlag = process.argv.indexOf('--json')
const jsonPath = jsonFlag === -1 ? null : process.argv[jsonFlag + 1]
async function check(name, fn) {
  try {
    const ok = await fn()
    rows.push({ name, ok })
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    rows.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

// ---- fixtures: in-memory stores/ports, one set per row -------------------------------

function makeTasks(live = []) {
  return {
    listTaskThreads({ threadId } = {}) {
      return live.map((task) => ({ taskId: task.id, threadId }))
    },
    getTask(id) {
      return live.find((task) => task.id === id) ?? null
    },
    listReceipts() {
      return []
    },
  }
}

function makePort() {
  const calls = { submit: [], cancel: [], queue: [] }
  return {
    calls,
    port: {
      submit(input) {
        calls.submit.push(input)
        return { taskId: 't_submitted' }
      },
      cancel(input) {
        calls.cancel.push(input)
      },
      queueInput(input) {
        calls.queue.push(input)
        return { inputId: 'input_queued' }
      },
    },
  }
}

function makeReminders() {
  const items = [{
    id: 'rem_1',
    text: '开会',
    dueAt: NOW.toISOString(),
    repeat: 'none',
    when: '明天 09:00',
    repeatLabel: '不重复',
  }]
  return {
    create(input) {
      const item = {
        id: `rem_${items.length + 1}`,
        text: input.text,
        dueAt: input.dueAt,
        repeat: input.repeat,
        when: '明天 09:00',
        repeatLabel: input.repeat === 'none' ? '不重复' : input.repeat,
      }
      items.push(item)
      return item
    },
    listPending() {
      return [...items]
    },
    cancel(id) {
      const index = items.findIndex((item) => item.id === id)
      return index < 0 ? null : items.splice(index, 1)[0]
    },
  }
}

function makeTodos() {
  const items = [{ id: 'todo_1', text: '交房租', createdAt: NOW.toISOString() }]
  return {
    create(input) {
      const item = { id: `todo_${items.length + 1}`, text: input.text, createdAt: NOW.toISOString() }
      items.push(item)
      return item
    },
    listOpen() {
      return [...items]
    },
    countOpen() {
      return items.length
    },
    done(id) {
      const index = items.findIndex((item) => item.id === id)
      return index < 0 ? null : items.splice(index, 1)[0]
    },
  }
}

function makeChecks() {
  return {
    unitStatus: async (unit) => (unit.includes('nginx') ? 'active' : null),
    listeningPorts: async () => [8080],
    logErrors: async () => 3,
  }
}

function makeProbe() {
  return async () => ({ diskUsedPct: 42, memAvailablePct: 61, load1: 0.5, cpuCores: 4 })
}

function makeInput(row, { tasks, port, reminders, todos }) {
  return {
    foreground: createOrchestratorForeground({
      tasks,
      decide: row.decide,
      now: () => NOW,
      taskPort: row.missingPort === true ? null : port,
      reminders,
      todos,
      probe: makeProbe(),
      checks: makeChecks(),
      memory: row.memory ?? null,
      logger: row.logger ?? null,
    }),
    input: {
      result: {
        target: row.target ?? { kind: 'orchestrator' },
        duplicate: row.duplicate === true,
        thread: row.noThread === true ? null : THREAD,
        project: row.project ?? null,
        actor: null,
        inbox: { id: 'inbox_golden', msgId: 'msg_golden' },
      },
      text: row.text,
    },
  }
}

/** One row per check: fixture in, outcome assertions out. */
async function runRow(row) {
  const prompts = []
  const tasks = makeTasks(row.live ?? [])
  const { port, calls } = makePort()
  const prepared = {
    ...row,
    decide: captureDecide(row, prompts),
    logger: row.warnings === undefined ? null : { warn: (message) => row.warnings.push(message) },
  }
  const { foreground, input } = makeInput(prepared, {
    tasks,
    port,
    reminders: makeReminders(),
    todos: makeTodos(),
  })
  const outcome = await foreground(input)
  return { outcome, calls, prompts }
}

/** Capture the prompt every model turn sees (canned rows still prove injection). */
function captureDecide(row, prompts) {
  if (row.decide === undefined) {
    return async (prompt) => {
      prompts.push(prompt)
      return '{"action":"answer","text":"好的"}'
    }
  }
  if (typeof row.decide === 'function') {
    return async (prompt) => {
      prompts.push(prompt)
      return row.decide(prompt)
    }
  }
  return async (prompt) => {
    prompts.push(prompt)
    return row.decide
  }
}

function outcomeMatches(outcome, expect) {
  if (outcome === null || typeof outcome !== 'object') return false
  if (outcome.action !== expect.action) return false
  if (expect.note === undefined) {
    if (outcome.note !== undefined) return false
  } else if (outcome.note !== expect.note) {
    return false
  }
  if (expect.reason !== undefined && outcome.reason !== expect.reason) return false
  if (expect.text !== undefined && outcome.text !== expect.text) return false
  if (expect.textIncludes !== undefined && typeof outcome.text !== 'string') return false
  if (expect.textIncludes !== undefined && !outcome.text.includes(expect.textIncludes)) return false
  return outcome.note === undefined || isFrontDeskNote(outcome.note)
}

// ---- the 30 rows ---------------------------------------------------------------------

const ROWS = [
  // desk: reminders / todos are S1 atoms, never a model turn (7)
  {
    name: 'desk: 新建提醒',
    text: '提醒我明天 9 点开会',
    decide: '{"action":"accept","intent":"不该走到模型"}',
    expect: { action: 'reminder-created', note: 'desk:reminder-create' },
  },
  {
    name: 'desk: 提醒列表',
    text: '看看我的提醒',
    expect: { action: 'reminder-list', note: 'desk:reminder-list' },
  },
  {
    name: 'desk: 取消提醒',
    text: '取消第 1 条提醒',
    expect: { action: 'reminder-cancelled', note: 'desk:reminder-cancel' },
  },
  {
    name: 'desk: 提醒缺时间',
    text: '提醒我一下',
    expect: { action: 'reply', note: 'desk:reminder-need-time', textIncludes: '什么时候' },
  },
  {
    name: 'desk: 新建待办',
    text: '待办：交房租',
    expect: { action: 'todo-added', note: 'desk:todo-add' },
  },
  {
    name: 'desk: 待办列表',
    text: '我的待办',
    expect: { action: 'todo-list', note: 'desk:todo-list' },
  },
  {
    name: 'desk: 完成待办',
    text: '完成第 1 条待办',
    expect: { action: 'todo-done', note: 'desk:todo-done' },
  },

  // quick: read-only probes (5)
  {
    name: 'quick: 资源占用',
    text: '磁盘占用多少',
    expect: { action: 'reply', note: 'quick-answer:resources', textIncludes: '磁盘已用 42%' },
  },
  {
    name: 'quick: 任务进度（无活任务）',
    text: '任务进度怎么样',
    expect: { action: 'reply', note: 'quick-answer:tasks', text: '当前没有进行中的任务。' },
  },
  {
    name: 'quick: 服务状态',
    text: 'nginx 服务状态',
    expect: {
      action: 'reply',
      note: 'quick-answer:units',
      textIncludes: 'dsh-wfxm-managed-nginx.service：运行中',
    },
  },
  {
    name: 'quick: 端口监听',
    text: '8080 端口通吗',
    expect: { action: 'reply', note: 'quick-answer:ports', textIncludes: '正在监听' },
  },
  {
    name: 'quick: 错误日志条数',
    text: '最近 30 分钟错误日志有几条',
    expect: { action: 'reply', note: 'quick-answer:logs', textIncludes: '3 条' },
  },

  // bypass: ① already resolved the turn (5)
  {
    name: 'bypass: /expert 缺任务内容',
    text: '/expert',
    expect: { action: 'reply', text: '用法：/expert <专家> <任务内容>' },
  },
  {
    name: 'bypass: 控制帧不经过前台',
    text: '停止任务',
    target: { kind: 'control' },
    expect: { action: 'none', reason: 'target:control' },
  },
  {
    name: 'bypass: 重复消息',
    text: '帮我整理一下最近的构建记录',
    duplicate: true,
    expect: { action: 'none', reason: 'duplicate' },
  },
  {
    name: 'bypass: 没有线程',
    text: '帮我整理一下最近的构建记录',
    noThread: true,
    expect: { action: 'none', reason: 'no-thread' },
  },
  {
    name: 'bypass: 非文本消息',
    text: null,
    expect: { action: 'reply', text: NON_TEXT_REPLY },
  },

  // model: the seven actions (8)
  {
    name: 'model: answer（带记忆事实）',
    text: '这个项目的构建脚本在哪',
    decide: '{"action":"answer","text":"在 scripts/build.mjs。"}',
    memory: {
      search: () => [{
        text: '构建脚本是 scripts/build.mjs',
        source: 'environment:fact0001',
        at: '2026-12-01',
      }],
    },
    expect: { action: 'reply', note: 'decision:answer', text: '在 scripts/build.mjs。' },
    promptIncludes: '- 构建脚本是 scripts/build.mjs（来源：environment:fact0001，2026-12-01）',
  },
  {
    name: 'model: ack',
    text: '我准备把日志按天拆分',
    decide: '{"action":"ack","text":"收到，我准备把日志按天拆分。"}',
    expect: { action: 'reply', note: 'decision:ack', textIncludes: '按天拆分' },
  },
  {
    name: 'model: ask',
    text: '你说的那个方案是哪个',
    decide: '{"action":"ask","text":"你指的是日志轮转方案吗？"}',
    expect: { action: 'reply', note: 'decision:ask', textIncludes: '日志轮转' },
  },
  {
    name: 'model: accept',
    text: '把 /var/log 下 7 天前的日志清理掉',
    decide: '{"action":"accept","intent":"清理 /var/log 下 7 天前的日志"}',
    expect: { action: 'task-created', note: undefined },
    submit: { intent: '清理 /var/log 下 7 天前的日志', risk: 'R1' },
  },
  {
    name: 'model: accept + explore + scope',
    text: '做一个能自动整理邮件的小工具',
    decide: JSON.stringify({
      action: 'accept',
      intent: '做一个自动整理邮件的小工具',
      risk: 'R1',
      mode: 'explore',
      scope: ['读取最近 7 天邮件', '按发件人归类', '输出待办清单'],
    }),
    expect: { action: 'task-created', note: undefined },
    submit: {
      intent: '做一个自动整理邮件的小工具',
      mode: 'explore',
      scope: ['读取最近 7 天邮件', '按发件人归类', '输出待办清单'],
    },
  },
  {
    name: 'model: attach 并进活任务',
    text: '再补一条：日志保留 7 天',
    decide: '{"action":"attach","text":"日志保留 7 天"}',
    live: [{ id: 't_live0001', status: 'running', intent: '清理旧日志', projectId: null, taskRef: 'T-1' }],
    expect: { action: 'input-queued' },
    queue: { taskId: 't_live0001' },
  },
  {
    name: 'model: stop 只经端口',
    text: '先停掉这个任务',
    decide: '{"action":"stop","text":"已停止"}',
    live: [{ id: 't_live0001', status: 'running', intent: '清理旧日志', projectId: null, taskRef: 'T-1' }],
    expect: { action: 'reply', note: 'decision:stop', textIncludes: '已停止任务' },
    cancel: { taskId: 't_live0001' },
  },
  {
    name: 'model: ignore',
    text: '今天天气不错',
    decide: '{"action":"ignore","reason":"闲聊"}',
    expect: { action: 'none', reason: 'ignored:闲聊', note: 'decision:ignore' },
  },

  // degradation: P5-A — never a task, always one visible sentence (5)
  {
    name: 'degrade: 非 JSON',
    text: '帮我整理一下最近的构建记录',
    decide: 'sure, I will look into it',
    expect: { action: 'reply', note: 'orchestrator-fallback: not-json', text: DEGRADED_REPLY },
  },
  {
    name: 'degrade: R2 提权被拒',
    text: '重启一下网关服务',
    decide: '{"action":"accept","intent":"重启网关","risk":"R2"}',
    expect: { action: 'reply', note: 'orchestrator-fallback: risk-not-allowed', text: DEGRADED_REPLY },
  },
  {
    name: 'degrade: attach 无活任务',
    text: '顺便把保留期也改成 7 天',
    decide: '{"action":"attach","text":"保留期改成 7 天"}',
    expect: { action: 'reply', note: 'orchestrator-fallback: attach-without-task', text: DEGRADED_REPLY },
  },
  {
    name: 'degrade: 决策进程抛错',
    text: '帮我整理一下最近的构建记录',
    decide: () => {
      throw new Error('runner crashed')
    },
    expect: {
      action: 'reply',
      note: 'orchestrator-fallback: decision-failed: runner crashed',
      text: DEGRADED_REPLY,
    },
  },
  {
    name: 'degrade: 任务端口缺失',
    text: '把 /var/log 下 7 天前的日志清理掉',
    decide: '{"action":"accept","intent":"清理 /var/log 下 7 天前的日志"}',
    missingPort: true,
    expect: {
      action: 'reply',
      note: 'orchestrator-fallback: task-submit-unavailable',
      text: DEGRADED_REPLY,
    },
  },
]

// ---- run ------------------------------------------------------------------------------

for (const row of ROWS) {
  await check(`golden: ${row.name}`, async () => {
    const { outcome, calls, prompts } = await runRow(row)
    if (!outcomeMatches(outcome, row.expect)) {
      console.log(`      got ${JSON.stringify(outcome)}; want ${JSON.stringify(row.expect)}`)
      return false
    }
    if (row.submit !== undefined) {
      const submitted = calls.submit[0]
      if (submitted === undefined) return false
      if (submitted.intent !== row.submit.intent) return false
      if (row.submit.risk !== undefined && submitted.risk !== row.submit.risk) return false
      if (row.submit.mode !== undefined && submitted.mode !== row.submit.mode) return false
      if (row.submit.scope !== undefined
        && JSON.stringify(submitted.scope) !== JSON.stringify(row.submit.scope)) return false
    } else if (calls.submit.length !== 0) {
      console.log('      unexpected submit')
      return false
    }
    if (row.queue !== undefined) {
      const queued = calls.queue[0]
      if (queued === undefined || queued.taskId !== row.queue.taskId) return false
    } else if (calls.queue.length !== 0) {
      return false
    }
    if (row.cancel !== undefined) {
      const cancelled = calls.cancel[0]
      if (cancelled === undefined || cancelled.taskId !== row.cancel.taskId) return false
    } else if (calls.cancel.length !== 0) {
      return false
    }
    if (row.promptIncludes !== undefined) {
      if (prompts.length !== 1 || !prompts[0].includes(row.promptIncludes)) {
        console.log('      prompt did not carry the expected context')
        return false
      }
    }
    return true
  })
}

// A golden table that silently loses rows is worse than one that fails: the
// suite pins its own size and the five destinations are all represented.
await check('golden: the table has 30 rows across five destinations', () => {
  const buckets = { desk: 0, quick: 0, bypass: 0, model: 0, degrade: 0 }
  for (const row of ROWS) {
    const bucket = row.name.split(':')[0]
    if (!(bucket in buckets)) return false
    buckets[bucket] += 1
  }
  return ROWS.length === 30
    && buckets.desk === 7
    && buckets.quick === 5
    && buckets.bypass === 5
    && buckets.model === 8
    && buckets.degrade === 5
})

console.log(`\ndecision-golden: ${pass} passed, ${fail} failed`)
if (jsonPath !== null) {
  const target = resolve(jsonPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify({
    suite: 'decision-golden',
    commit: process.env.GITHUB_SHA ?? null,
    generatedAt: new Date().toISOString(),
    passed: pass,
    failed: fail,
    rows,
  }, null, 2)}\n`)
}
if (fail > 0) process.exit(1)
