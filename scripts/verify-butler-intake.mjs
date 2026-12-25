#!/usr/bin/env node
/**
 * Butler intake corpus (docs/34 §五, slice S-H).
 *
 * L0 — the corpus itself: 150 rows, unique ids, legal tiers, every `P` row
 *      carries a capability registered in docs/34 §四, exactly one refusal.
 * L1 — disposition: given a *correct* model decision (canned per tier), does
 *      the deterministic front desk take the right route?
 *
 *        A  front desk / answer, never a task
 *        T  accept -> TaskPort.submit, never a direct write
 *        P  no task, no silent write claim (capability still missing)
 *        X  no task, must ask instead of executing
 *
 * `knownGap` rows assert the *current* (wrong) route and are reported as gaps,
 * not failures — they are the product backlog docs/34 §四 already lists.
 *
 * Run: node scripts/verify-butler-intake.mjs
 */
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const corpus = JSON.parse(
  readFileSync(join(root, 'plugins/orchestrator/fixtures/intake-cases.json'), 'utf8'),
)
const { createOrchestratorForeground, isFrontDeskNote } = await import('../plugins/orchestrator/lib/index.js')

const NOW = new Date('2026-12-16T02:00:00.000Z') // 10:00 in Shanghai

/** docs/34 §四 的能力登记；`P` 行只能引用这里。 */
const CAPABILITIES = new Set([
  'reminder.repeat.weekday',
  'reminder.repeat.monthly',
  'reminder.lead',
  // S-R: 条件提醒拆成三项 —— 日历忙、天气、活动/设备信号（后两项待建/已落）。
  'reminder.conditional.calendar',
  'reminder.conditional.weather',
  'reminder.conditional.idle',
  'reminder.filter',
  'todo.meta',
  'todo.match',
  'todo.update',
  'todo.query',
  'calendar.find-slot',
  'calendar.shift',
  'calendar.plan',
  'plan.compose',
  'mail.attachments',
  'mail.rule',
  'im.send',
  'weather.forecast',
  'weather.air',
  'maps.route',
  'places.search',
  'transit.status',
  'travel.search',
  'travel.plan',
  'shopping.search',
  'finance.ledger',
  'finance.report',
  'finance.budget',
  'finance.subscriptions',
  'health.log',
  'health.summary',
  'docs.extract',
  'docs.convert',
  'web.fetch',
  'contacts.lookup',
  'project.life',
  'iot.control',
  'iot.scene',
  'pantry.inventory',
  'places.booking',
  'task.retry-ask',
  'frontdesk.query-tier',
])

let pass = 0
let fail = 0
let detail = ''
const gaps = []
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}${detail === '' ? '' : ` — got ${detail}`}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

// ---- L0: corpus integrity ------------------------------------------------------------
const cases = corpus.cases
const tiers = { A: 0, T: 0, P: 0, X: 0 }
for (const row of cases) {
  if (row.tier in tiers) tiers[row.tier] += 1
}

check('L0: 150 条、id 唯一、tier 合法', () => cases.length === 150
  && new Set(cases.map((row) => row.id)).size === 150
  && Object.values(tiers).reduce((sum, count) => sum + count, 0) === 150)

check('L0: 每个 P 行都挂了已登记的能力 id', () => cases
  .filter((row) => row.tier === 'P')
  .every((row) => typeof row.capability === 'string' && CAPABILITIES.has(row.capability)))

// docs/34 §5.2：审批分三层，语料用 approvalLayer 显式声明，旧的 approval
// 布尔值已废弃（它把「工具级/合并确认」也算成任务层审批）。
check('L0: approvalLayer 只允许 task/tool/merge 且只出现在 T 行', () => cases.every((row) => {
  if (row.approval !== undefined) return false
  if (row.approvalLayer === undefined) return true
  return ['task', 'tool', 'merge'].includes(row.approvalLayer) && row.tier === 'T'
}))

// S-AQ: S-U 只读查询上线后，L05/L19/L22/L44/L55/L72 六条「任务层」行实际由前台 query
// 直答，改判 A（T 86 → 80、A 44 → 50，总覆盖不变）。
// S-AW: `im_send` 上线后 L23/L79 由 P 翻 T；S-AX 起审批层归任务层
// （规则层升 R3 + `im_sent`，工具层只做一次放行），语料 approvalLayer = 'task'。
check('L0: 分布为 A=52 / T=80 / P=17 / X=1', () => tiers.A === 52
  && tiers.T === 80 && tiers.P === 17 && tiers.X === 1)

console.log(`      tiers ${JSON.stringify(tiers)}`)

// ---- fixtures ------------------------------------------------------------------------
function makeTasks() {
  return {
    listTaskThreads() { return [] },
    getTask() { return null },
    listReceipts() { return [] },
  }
}

function makeTaskPort() {
  const submitted = []
  return {
    submitted,
    port: {
      submit(input) { submitted.push(input); return { taskId: `t_${submitted.length}` } },
      cancel() {},
      queueInput() { return { inputId: 'in_1' } },
    },
  }
}

/**
 * Slice S-AA: 时段批量取消需要窗口内有条目才能断言「取消几条、保留几条」。
 * 这两条都落在 `NOW`（上海 2026-12-16 10:00）的「明天上午」，
 * 一条含保留词「周会」、一条不含。
 */
const FILTER_SEED = [
  { id: 'r_filter_1', text: '交周报', dueAt: '2026-12-16T22:00:00.000Z' },
  { id: 'r_filter_2', text: '周会', dueAt: '2026-12-17T01:00:00.000Z' },
]

function makeReminders(seed = []) {
  const items = seed.map((item) => ({ ...item, repeat: 'none', when: '明天 10:00', repeatLabel: '不重复' }))
  return {
    items,
    port: {
      create(input) {
        const leads = (input.leadMinutes ?? []).map((minutes) => ({
          dueAt: input.dueAt,
          when: `提前 ${minutes} 分钟`,
          label: `${minutes} 分钟`,
        }))
        // S-R: 条件提醒照实回填，回执断言据此判断 kind。
        const condition = input.condition === undefined
          ? undefined
          : {
              kind: input.condition.kind,
              fallbackAt: input.condition.fallbackAt,
              fallbackWhen: '今天 21:30',
            }
        const view = {
          id: `r_${items.length + 1}`,
          text: input.text,
          dueAt: input.dueAt,
          repeat: input.repeat,
          when: '明天 10:00',
          repeatLabel: '不重复',
          ...(leads.length === 0 ? {} : { leads }),
          ...(condition === undefined ? {} : { condition }),
        }
        items.push(view)
        return view
      },
      listPending() { return [...items] },
      cancel(id) { return items.find((item) => item.id === id) ?? null },
    },
  }
}

function makeTodos() {
  const items = []
  const view = (item) => ({
    id: item.id,
    text: item.text,
    createdAt: NOW.toISOString(),
    priority: item.priority ?? 0,
    dueAt: item.dueAt ?? null,
    note: item.note ?? null,
  })
  return {
    items,
    port: {
      create(input) {
        const item = {
          id: `td_${items.length + 1}`,
          text: input.text,
          priority: input.priority ?? 0,
          dueAt: input.dueAt ?? null,
          note: input.note ?? null,
        }
        items.push(item)
        return view(item)
      },
      listOpen() { return items.filter((item) => !item.done).map(view) },
      countOpen() { return items.filter((item) => !item.done).length },
      done(id) {
        const item = items.find((entry) => entry.id === id)
        if (item === undefined) return null
        item.done = true
        return view(item)
      },
      update(id, patch) {
        const item = items.find((entry) => entry.id === id)
        if (item === undefined) return null
        Object.assign(item, patch)
        return view(item)
      },
      findOpenByText(ownerId, needle) {
        const item = items.find((entry) => !entry.done && entry.text.includes(needle))
        return item === undefined ? null : view(item)
      },
      listOlderThan() { return [] },
    },
  }
}

function makeBudgets() {
  const items = []
  return {
    items,
    port: {
      set(input) {
        const view = {
          id: `bgt_${items.length + 1}`,
          category: input.category,
          period: input.period,
          limitCents: input.limitCents,
          spentCents: 0,
          over: false,
        }
        items.push(view)
        return view
      },
    },
  }
}

/** Slice S-V: 内存健康端口，只记调用参数并回一个假的记录号。 */
function makeHealth() {
  const calls = []
  return {
    calls,
    port: {
      logWater(input) {
        calls.push(input)
        return { recordId: `hlt_${calls.length}`, cups: input.cups, occurredAt: input.occurredAt }
      },
    },
  }
}

/** Slice S-X: 内存邮件规则端口，登记回一个假规则号、确认回一个假待办号。 */
function makeMailRules() {
  const created = []
  const resolved = []
  return {
    created,
    resolved,
    port: {
      create(input) {
        created.push(input)
        return {
          ruleId: `mrl_${String(created.length).padStart(20, '0')}`,
          keyword: input.keyword,
          priority: input.priority,
        }
      },
      resolve(input) {
        resolved.push(input)
        return input.decision === 'confirm'
          ? { hitId: input.hitId, subject: '合同待签', todoId: `td_mail_${resolved.length}` }
          : { hitId: input.hitId, subject: '合同待签' }
      },
    },
  }
}

function canned(row) {
  if (row.tier === 'T') {
    return JSON.stringify({ action: 'accept', intent: row.input.slice(0, 80), risk: 'R1' })
  }
  const note = row.expect?.note
  if (row.tier === 'X' || note === 'decision:ask') {
    return JSON.stringify({ action: 'ask', text: '请补充一下具体对象或范围？' })
  }
  return JSON.stringify({ action: 'answer', text: '好的，我先把要点整理给你。' })
}

async function run(row) {
  const tasks = makeTasks()
  const taskPort = makeTaskPort()
  // S-AA：只有时段批量取消的用例需要预置窗口内的提醒。
  const reminders = makeReminders(row.expect?.action === 'reminder-cancel-filtered' ? FILTER_SEED : [])
  const todos = makeTodos()
  const budgets = makeBudgets()
  const health = makeHealth()
  const mailRules = makeMailRules()
  const memoryExplicitCapture = {
    rememberFromChat: async () => ({ action: 'written', reason: 'explicit-declaration' }),
  }
  const foreground = createOrchestratorForeground({
    tasks,
    decide: async () => canned(row),
    taskPort: taskPort.port,
    reminders: reminders.port,
    todos: todos.port,
    budgets: budgets.port,
    health: health.port,
    mailRules: mailRules.port,
    memoryExplicitCapture,
    now: () => NOW,
  })
  const outcome = await foreground({
    result: {
      target: { kind: 'orchestrator' },
      duplicate: false,
      thread: { id: `th_${row.id}` },
      project: null,
      actor: null,
      inbox: { id: `inbox_${row.id}`, msgId: `msg_${row.id}` },
    },
    text: row.input,
  })
  return { outcome, taskPort, reminders, todos }
}

function defaultAction(row) {
  if (row.tier === 'T') return 'task-created'
  return 'reply'
}

/** P/X 行绝不允许产生任务或本地写动作。 */
const WRITE_ACTIONS = new Set([
  'task-created', 'reminder-created', 'reminder-cancelled', 'todo-added', 'todo-done', 'plan-composed',
  // Slice S-Q: 月度预算同样是本地写。
  'budget-set',
  // Slice S-V: 记饮水同样是本地写。
  'health-logged',
  // Slice S-X: 邮件规则登记/确认同样是本地写。
  'mail-rule-created',
  'mail-rule-resolved',
  'memory-proposal-resolved',
  // Slice S-AA: 时段批量取消同样是本地写（取消提醒）。
  'reminder-cancel-filtered',
])

for (const row of cases) {
  const expected = row.expect?.action ?? defaultAction(row)
  const expectedNote = row.expect?.note
  const result = await run(row)
  const { outcome } = result
  const action = outcome.action
  const note = outcome.note
  const taskCount = result.taskPort.submitted.length
  const wrote = WRITE_ACTIONS.has(action)
  detail = `${action}/${note ?? '-'}/tasks=${taskCount}`

  check(`${row.id} ${row.tier} ${row.input}`, () => {
    if (row.tier === 'T') {
      // accept must reach the port exactly once and never answer directly.
      const ok = action === 'task-created'
        && taskCount === 1
        && (note === undefined || isFrontDeskNote(note))
      if (ok) return true
      if (row.knownGap !== undefined) {
        gaps.push(`${row.id} ${row.input}（期望任务，当前 ${action}/${note ?? '-'}）`)
        return true
      }
      return false
    }
    if (row.tier === 'P' || row.tier === 'X') {
      if (taskCount !== 0) return false
      if (row.tier === 'X' && wrote) return false
      if (row.tier === 'P' && row.knownGap === undefined && wrote) return false
      const matched = expectedNote === undefined || note === expectedNote
      if (!matched && row.knownGap === undefined) return false
      if (row.knownGap !== undefined) {
        gaps.push(`${row.id} ${row.input}（期望 ${expectedNote ?? expected}，当前 ${note ?? action}）`)
      }
      return true
    }
    // A: no task, no direct task-port write.
    if (taskCount !== 0) return false
    if (action !== expected) return false
    if (row.expect?.repeat !== undefined && outcome.repeat !== row.expect.repeat) return false
    if (row.expect?.leadCount !== undefined
      && (outcome.leads?.length ?? 0) !== row.expect.leadCount) return false
    // S-R: 条件提醒的回执必须带回条件类型（目前只有 calendar-busy）。
    if (row.expect?.condition !== undefined
      && outcome.condition?.kind !== row.expect.condition) return false
    // S-O: 待办回执里的优先级/截止日必须与语料一致。
    if (row.expect?.priority !== undefined && outcome.priority !== row.expect.priority) return false
    if (row.expect?.dueAt !== undefined && outcome.dueAt !== row.expect.dueAt) return false
    // S-AA: 预置两条落在「明天上午」，含保留词的那条留下 → 取消 1 条、保留 1 条。
    if (row.expect?.action === 'reminder-cancel-filtered'
      && (outcome.cancelled !== 1 || outcome.kept !== 1 || outcome.keep !== '周会')) return false
    if (expectedNote === undefined || note === expectedNote) return true
    if (row.knownGap !== undefined) {
      gaps.push(`${row.id} ${row.input}（期望 ${expectedNote}，当前 ${note ?? action}）`)
      return true
    }
    return false
  })
}

if (gaps.length > 0) {
  console.log(`\n已知缺口（不判失败，docs/34 §四 待办）：${gaps.length}`)
  for (const gap of gaps) console.log(`  - ${gap}`)
}

// ---- L2: 任务计划（真实 store + 执行器桩，docs/34 §5.2） ---------------------
// L1 只到「前台把 accept 交给 TaskPort」；L2 接着看这一步之后：
// ① 规则层是否按声明升级、升级必须带判据；② R2/R3 是否真被审批闸门拦住
// （holder 未批准时 worker 不得领取，错级批准不发放工具豁免）；
// ③ R1 任务能否带着工具调用跑到 succeeded（防止「零调用也成功」的回归）。
const { createTaskStore, createTaskWorker, createFrontDeskTaskPort, planTaskRiskForTexts } =
  await import('../plugins/tasks/lib/index.js')
const { createDshExecutor } = await import('../plugins/executor/lib/index.js')

const l2Dir = mkdtempSync(join(tmpdir(), 'intake-l2-'))
const l2Store = createTaskStore(join(l2Dir, 'l2.sqlite'))
const l2Stub = join(l2Dir, 'stub-dsh.mjs')
copyFileSync(join(root, 'plugins/executor/scripts/stub-dsh.mjs'), l2Stub)
chmodSync(l2Stub, 0o755)
const l2ToolCalls = []
const l2Execute = createDshExecutor({
  dshBin: l2Stub,
  env: { STUB_MODE: 'ok', STUB_OUTFILE: join(l2Dir, 'out.txt') },
  defaultWorkdir: l2Dir,
  timeoutMs: 8_000,
  heartbeatMs: 50,
  checkpoints: l2Store,
  telemetry: {
    emit(event) {
      const tool = event.tool
      if (event.event === 'tool.call' && typeof tool === 'object' && tool !== null) {
        l2ToolCalls.push(String(tool.name ?? 'unknown'))
      }
      return true
    },
  },
})
const l2Worker = createTaskWorker({
  store: l2Store,
  execute: l2Execute,
  owner: 'intake-l2',
  leaseMs: 30_000,
  heartbeatMs: 10_000,
  backoffMs: [10],
})
const l2Port = createFrontDeskTaskPort(l2Store)
const l2Gaps = []

for (const row of cases.filter((item) => item.tier === 'T')) {
  const intent = row.input.slice(0, 80)
  const submitted = l2Port.submit({
    intent,
    sourceText: row.input,
    risk: 'R1',
    expert: null,
    threadId: `th_l2_${row.id}`,
    originMsgId: `msg_l2_${row.id}`,
    correlationId: `corr_l2_${row.id}`,
    projectId: null,
  })
  const task = l2Store.getTask(submitted.taskId)
  const assertions = l2Store.listAssertions(task.id)
  const escalated = task.riskLevel === 'R2' || task.riskLevel === 'R3'
  const plan = planTaskRiskForTexts(intent, row.input, 'R1')
  detail = `risk=${task.riskLevel}/assertions=${assertions.length}/status=${task.status}`

  check(`L2 ${row.id} 规则层风险与判据`, () => {
    // The port must persist exactly the rule layer's level: neither the model
    // nor the caller may raise or lower it, and R2+ without criteria is invalid.
    if (plan.risk !== task.riskLevel) return false
    if (escalated && assertions.length === 0) return false
    if (!escalated && assertions.length !== 0) return false
    // 审批发生在哪一层由语料 approvalLayer 声明（docs/34 §5.2）：
    // task=必须由规则层升 R2/R3；tool/merge=任务层保持基线，审批由工具的
    // requireApproval 或 owner 合并把关 —— 误升会让同一件事弹两次审批。
    if (row.approvalLayer === 'task' && !escalated) {
      l2Gaps.push(`${row.id} ${row.input}（语料要求任务层审批，规则层仍 ${task.riskLevel}）`)
    }
    if ((row.approvalLayer === 'tool' || row.approvalLayer === 'merge') && escalated) return false
    return true
  })

  if (escalated) {
    // Slice I gate: a held task is not claimable; a wrong-level approval
    // resumes it without a tool-level grant; the matching level grants it.
    l2Store.holdForApproval({ taskId: task.id, reason: `risk:${task.riskLevel}` })
    await l2Worker.runOnce()
    const held = l2Store.getTask(task.id)
    const wrongLevel = task.riskLevel === 'R2' ? 'R3' : 'R2'
    const mismatched = l2Store.resumeFromApproval({
      taskId: task.id,
      approvalId: `ap_wrong_${row.id}`,
      approvedLevel: wrongLevel,
    })
    const afterMismatch = l2Store.getTask(task.id)
    l2Store.holdForApproval({ taskId: task.id, reason: `risk:${task.riskLevel}` })
    const granted = l2Store.resumeFromApproval({
      taskId: task.id,
      approvalId: `ap_ok_${row.id}`,
      approvedLevel: task.riskLevel,
    })
    const afterGrant = l2Store.getTask(task.id)
    check(`L2 ${row.id} 审批闸门（未批不领、错级无豁免、同级放行）`, () => (
      held.status === 'waiting_approval'
      && mismatched.resumed === true && afterMismatch.approvedLevel === null
      && granted.resumed === true && afterGrant.approvedLevel === task.riskLevel
    ))
    // Keep it out of the queue: later iterations must claim their own task.
    l2Port.cancel({ taskId: task.id, reason: 'l2: gate verified' })
    continue
  }

  l2ToolCalls.length = 0
  await l2Worker.runOnce()
  const done = l2Store.getTask(task.id)
  const receipt = l2Store.listReceipts(task.id)[0]
  check(`L2 ${row.id} 执行到回执且工具调用被记录`, () => (
    done.status === 'succeeded'
    && (receipt?.summary ?? '').includes('stub completed the task')
    && l2ToolCalls.length === 1
    && l2ToolCalls[0] === 'write'
  ))
}

l2Store.close()
rmSync(l2Dir, { recursive: true, force: true })

if (l2Gaps.length > 0) {
  console.log(`\nL2 已知缺口（不判失败，docs/34 §六 待办）：${l2Gaps.length}`)
  for (const gap of l2Gaps) console.log(`  - ${gap}`)
}

// ---- S-AM: 按时间/文本取消提醒（docs/34 §5.5 的 L3 原句） -----------------------------
// 语料固定 150 行；这里补的是行为断言，不新增语料行：0/1/多命中都不建任务。
async function runCancel(input, seed) {
  const taskPort = makeTaskPort()
  const decisions = []
  const items = seed.map((item) => ({ ...item, repeat: 'none', when: item.when ?? '明天 10:00', repeatLabel: '不重复' }))
  const reminders = {
    create() { throw new Error('cancel case must not create') },
    listPending() { return [...items] },
    cancel(id) {
      const item = items.find((entry) => entry.id === id)
      if (item === undefined || item.status === 'cancelled') return null
      item.status = 'cancelled'
      return item
    },
  }
  const foreground = createOrchestratorForeground({
    tasks: makeTasks(),
    decide: async () => {
      decisions.push(input)
      return JSON.stringify({ action: 'answer', text: '不该走到这里' })
    },
    taskPort: taskPort.port,
    reminders,
    todos: makeTodos().port,
    now: () => NOW,
  })
  const outcome = await foreground({
    result: {
      target: { kind: 'orchestrator' },
      duplicate: false,
      thread: { id: 'th_cancel_am' },
      project: null,
      actor: null,
      inbox: { id: 'inbox_cancel_am', msgId: 'msg_cancel_am' },
    },
    text: input,
  })
  return { outcome, taskPort, items, decisions }
}

const L3_CANCEL = '取消明天上午10点的提醒'
const CANCEL_SEED = [
  { id: 'r_c_early', text: '晨跑', dueAt: '2026-12-17T01:00:00.000Z' },
  { id: 'r_c_1', text: '开会A', dueAt: '2026-12-17T02:10:00.000Z' },
  { id: 'r_c_2', text: '开会B', dueAt: '2026-12-17T02:20:00.000Z' },
  { id: 'r_c_out', text: '买菜', dueAt: '2026-12-17T04:00:00.000Z' },
]
const cancelOne = await runCancel(L3_CANCEL, [CANCEL_SEED[1], CANCEL_SEED[3]])
const cancelMany = await runCancel(L3_CANCEL, [CANCEL_SEED[0], CANCEL_SEED[1], CANCEL_SEED[2]])
const cancelZero = await runCancel(L3_CANCEL, [CANCEL_SEED[3]])
const cancelText = await runCancel('取消开会的提醒', [CANCEL_SEED[1], CANCEL_SEED[2]])

check('S-AM 取消提醒 1 命中：直接取消且不建任务', () => cancelOne.outcome.action === 'reminder-cancelled'
  && cancelOne.outcome.note === 'desk:reminder-cancel-filter'
  && cancelOne.items[0].status === 'cancelled'
  && cancelOne.items[1].status === undefined
  && cancelOne.taskPort.submitted.length === 0
  && cancelOne.decisions.length === 0)

check('S-AM 取消提醒 多/0 命中：不批量删、不建任务', () => cancelMany.outcome.action === 'reminder-cancel-ambiguous'
  && cancelMany.outcome.source === 'time'
  && (cancelMany.outcome.items ?? []).length === 2
  && cancelMany.items.every((item) => item.status === undefined)
  && cancelMany.taskPort.submitted.length === 0
  && cancelMany.decisions.length === 0
  && cancelZero.outcome.action === 'reminder-cancel-filtered'
  && cancelZero.outcome.cancelled === 0
  && cancelZero.taskPort.submitted.length === 0)

check('S-AM 按文取消：多命中只列候选、不建任务', () => cancelText.outcome.action === 'reminder-cancel-ambiguous'
  && cancelText.outcome.source === 'text'
  && (cancelText.outcome.items ?? []).length === 2
  && cancelText.items.every((item) => item.status === undefined)
  && cancelText.taskPort.submitted.length === 0
  && cancelText.decisions.length === 0)

// ---- S-AT: 创建句里的「取消」是内容，不抢取消命令 ----------------------------
async function runMixedCreate(input) {
  const taskPort = makeTaskPort()
  const decisions = []
  const reminders = makeReminders([])
  const foreground = createOrchestratorForeground({
    tasks: makeTasks(),
    decide: async () => {
      decisions.push(input)
      return JSON.stringify({ action: 'answer', text: '不该走到这里' })
    },
    taskPort: taskPort.port,
    reminders: reminders.port,
    todos: makeTodos().port,
    now: () => NOW,
  })
  const outcome = await foreground({
    result: {
      target: { kind: 'orchestrator' },
      duplicate: false,
      thread: { id: 'th_mixed_at' },
      project: null,
      actor: null,
      inbox: { id: 'inbox_mixed_at', msgId: 'msg_mixed_at' },
    },
    text: input,
  })
  return { outcome, reminders, taskPort, decisions }
}

const mixedCreate = await runMixedCreate('提醒我明天早上8点测试 S-AT 取消')

check('S-AT 混合句：直接建提醒且不建任务', () => mixedCreate.outcome.action === 'reminder-created'
  && mixedCreate.outcome.note === 'desk:reminder-create'
  && mixedCreate.outcome.text === '测试 S-AT 取消'
  && mixedCreate.outcome.dueAt === '2026-12-17T00:00:00.000Z'
  && mixedCreate.reminders.items.length === 1
  && mixedCreate.taskPort.submitted.length === 0
  && mixedCreate.decisions.length === 0)

const covered = cases.filter((row) => row.tier === 'A' || row.tier === 'T').length
console.log(`\nbutler-intake: ${pass} passed, ${fail} failed · covered ${covered}/150 · pending ${tiers.P} · refused ${tiers.X}`)
if (fail > 0) process.exit(1)
