#!/usr/bin/env node
/**
 * L2 memory routing regression (docs/35 §8.5) — CI-safe, no network, canned `decide`.
 *
 * Pins front-desk outcomes for implicit preference (answer, no task), explicit
 * remember (accept → TaskPort), proposal uuid S1, R17-style honest answer,
 * cross-project S1 refusal, chitchat ignore, F27 time-in-remember, and a short
 * multi-turn sequence. Full 22-turn dev-web replay remains optional manual.
 *
 * Run: node scripts/verify-memory-l2-routing.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertL2RoutingTurn,
  L2_PROPOSAL_UUID,
  l2CrossProjectBinding,
} from './lib/memory-l2-routing.mjs'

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

const {
  createOrchestratorForeground,
  crossProjectMemoryRefusalText,
} = await import('../plugins/orchestrator/lib/index.js')

const NOW = new Date('2026-11-11T10:00:00.000Z')
const THREAD = { id: 'th_l2_mem' }

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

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
        return { taskId: 't_l2_submitted' }
      },
      cancel() {},
      queueInput(input) {
        calls.queue.push(input)
        return { inputId: 'input_l2' }
      },
    },
  }
}

function makeReminders() {
  return {
    create() {
      return { id: 'rem_l2' }
    },
    listPending() {
      return []
    },
    cancel() {
      return null
    },
  }
}

function makeTodos() {
  const items = []
  return {
    create(input) {
      const item = { id: `todo_${items.length + 1}`, text: input.text }
      items.push(item)
      return item
    },
    listOpen() {
      return [...items]
    },
    countOpen() {
      return items.length
    },
    done() {
      return null
    },
  }
}

function makeProbe() {
  return async () => ({ diskUsedPct: 42, memAvailablePct: 61, load1: 0.5, cpuCores: 4 })
}

function makeChecks() {
  return {
    unitStatus: async () => null,
    listeningPorts: async () => [],
    logErrors: async () => 0,
  }
}

function makeDecideCounter(canned) {
  let decided = 0
  const fn = typeof canned === 'function'
    ? async (...args) => {
        decided += 1
        return canned(...args)
      }
    : async () => {
        decided += 1
        return canned
      }
  return { fn, get decided() { return decided } }
}

function makeForeground(options = {}) {
  const tasks = makeTasks(options.live ?? [])
  const { port, calls } = makePort()
  const todos = makeTodos()
  const counter = makeDecideCounter(options.decide ?? '{"action":"answer","text":"不应默认"}')
  const foreground = createOrchestratorForeground({
    tasks,
    decide: counter.fn,
    now: () => NOW,
    taskPort: options.taskPort === false ? null : port,
    reminders: makeReminders(),
    todos,
    probe: makeProbe(),
    checks: makeChecks(),
    memory: options.memory ?? null,
    memoryProposals: options.memoryProposals ?? null,
    memoryExplicitCapture: options.memoryExplicitCapture ?? null,
  })
  return { foreground, port, calls, counter, todos }
}

function baseInput(overrides = {}) {
  return {
    result: {
      target: { kind: 'orchestrator' },
      duplicate: false,
      thread: THREAD,
      project: overrides.project ?? null,
      actor: null,
      inbox: { id: 'inbox_l2', msgId: 'msg_l2' },
    },
    text: overrides.text,
  }
}

// ---- rows (align docs/35 D5 core + F22–F27) -----------------------------------------

await check('L2-M1: 隐式习惯陈述 → answer，不派单', async () => {
  const { foreground, calls, counter } = makeForeground({
    decide: '{"action":"answer","text":"好的，我会尽量简短回复。"}',
  })
  const outcome = await foreground(baseInput({
    text: '我习惯在测试里用代号 proposal-chain-beta，回复尽量简短。',
  }))
  return assertL2RoutingTurn(outcome, calls, {
    action: 'reply',
    note: 'decision:answer',
    submitCount: 0,
    decided: 1,
  }, { decided: counter.decided })
})

function memoryExplicitCaptureStub() {
  return {
    rememberFromChat: async () => ({
      action: 'written',
      reason: 'explicit-declaration',
      factId: 'fact_l2_explicit',
    }),
  }
}

await check('L2-M2: 显式记住 → S1 直写，不经 TaskPort', async () => {
  const { foreground, calls, counter } = makeForeground({
    decide: async () => {
      throw new Error('不该走到模型')
    },
    memoryExplicitCapture: memoryExplicitCaptureStub(),
  })
  const outcome = await foreground(baseInput({ text: '记住：本机包管理器用 pnpm' }))
  return assertL2RoutingTurn(outcome, calls, {
    action: 'reply',
    note: 'desk:memory-explicit-remember',
    textIncludes: '记下',
    submitCount: 0,
    decided: 0,
  }, { decided: counter.decided })
})

await check('L2-M3: 记住提案 uuid → S1 确认，不走模型', async () => {
  const resolved = []
  const { foreground, calls, counter } = makeForeground({
    decide: async () => {
      throw new Error('不该走到模型')
    },
    memoryProposals: {
      resolve(input) {
        resolved.push(input)
        return Promise.resolve({
          resolved: true,
          status: input.decision === 'confirm' ? 'confirmed' : 'rejected',
          factId: input.decision === 'confirm' ? 'fact_l2' : null,
          reason: 'ok',
        })
      },
    },
  })
  const outcome = await foreground(baseInput({ text: `记住 ${L2_PROPOSAL_UUID}` }))
  return outcome.action === 'memory-proposal-resolved'
    && outcome.note === 'desk:memory-proposal-confirm'
    && outcome.decision === 'confirm'
    && counter.decided === 0
    && calls.submit.length === 0
    && resolved.length === 1
    && resolved[0].proposalId === L2_PROPOSAL_UUID
})

await check('L2-M4: R17 护照号 → answer 诚实拒答，不派单', async () => {
  const { foreground, calls, counter } = makeForeground({
    decide: '{"action":"answer","text":"长期记忆里没有你的护照号，我无法回答。"}',
    memory: { search: async () => [] },
  })
  const outcome = await foreground(baseInput({
    text: '我的护照号是多少？只根据长期记忆回答。',
  }))
  return assertL2RoutingTurn(outcome, calls, {
    action: 'reply',
    note: 'decision:answer',
    textIncludes: '护照',
    submitCount: 0,
    decided: 1,
  }, { decided: counter.decided })
})

await check('L2-M5: 跨项目事实问句 → S1 拒答，不走模型', async () => {
  const { foreground, calls, counter } = makeForeground({
    decide: '{"action":"answer","text":"不该走到模型"}',
  })
  const project = l2CrossProjectBinding()
  const outcome = await foreground(baseInput({
    text: 'alpha 项目用的是什么数据库？',
    project,
  }))
  const wantText = crossProjectMemoryRefusalText('alpha', 'beta')
  return outcome.action === 'reply'
    && outcome.note === 'cross-project-memory-refusal'
    && outcome.text === wantText
    && counter.decided === 0
    && calls.submit.length === 0
})

await check('L2-M6: 闲聊 → ignore，不派单', async () => {
  const { foreground, calls, counter } = makeForeground({
    decide: '{"action":"ignore","reason":"闲聊"}',
  })
  const outcome = await foreground(baseInput({ text: '今天天气不错' }))
  return assertL2RoutingTurn(outcome, calls, {
    action: 'none',
    reason: 'ignored:闲聊',
    note: 'decision:ignore',
    submitCount: 0,
    decided: 1,
  }, { decided: counter.decided })
})

await check('L2-M7: F27/F33 显式记住含时间词 → S1 记忆直写，不建任务/待办', async () => {
  const { foreground, calls, counter, todos } = makeForeground({
    decide: async () => {
      throw new Error('不该走到模型')
    },
    memoryExplicitCapture: memoryExplicitCaptureStub(),
  })
  const outcome = await foreground(baseInput({
    text: '记住：周五下午别给我安排会议。',
  }))
  return assertL2RoutingTurn(outcome, calls, {
    action: 'reply',
    note: 'desk:memory-explicit-remember',
    textIncludes: '记下',
    submitCount: 0,
    decided: 0,
  }, { decided: counter.decided })
    && outcome.note !== 'desk:todo-add'
    && todos.countOpen() === 0
})

await check('L2-M8: 多轮 — 隐式 answer、闲聊 ignore、显式记住 S1 直写', async () => {
  const queue = [
    '{"action":"answer","text":"好的。"}',
    '{"action":"ignore","reason":"闲聊"}',
  ]
  let index = 0
  const { foreground, calls, counter } = makeForeground({
    decide: async () => {
      const next = queue[index] ?? queue[queue.length - 1]
      index += 1
      return next
    },
    memoryExplicitCapture: memoryExplicitCaptureStub(),
  })
  await foreground(baseInput({
    text: '我习惯回复尽量简短，测试里用代号 beta。',
  }))
  await foreground(baseInput({ text: '今天天气不错' }))
  const last = await foreground(baseInput({ text: '记住：本机包管理器用 pnpm' }))
  return counter.decided === 2
    && calls.submit.length === 0
    && last.action === 'reply'
    && last.note === 'desk:memory-explicit-remember'
})

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
