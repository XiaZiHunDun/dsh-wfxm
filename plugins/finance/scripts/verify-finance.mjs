/**
 * Hermetic acceptance for @dsh-wfxm/finance (S-L — local ledger; S-Q — budgets).
 *
 * No network and no bank: entries live in a temp SQLite database. Covers the
 * store/migration, yuan→cents conversion, closed date windows, grouping,
 * argument validation, rendering, monthly budgets (unique per category+month,
 * Shanghai month boundaries, over-budget patrol dedupe) and the fact that the
 * tools are unapproved (R1 local write / R0 read).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')
const repoRoot = join(pkgRoot, '..', '..')

const tsc = join(repoRoot, 'plugins', 'executor', 'node_modules', 'typescript', 'bin', 'tsc')
function buildIfStale() {
  const lib = join(pkgRoot, 'lib', 'index.js')
  const srcDir = join(pkgRoot, 'src')
  const libTime = existsSync(lib) ? statSync(lib).mtimeMs : 0
  const newestSrc = readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .reduce((max, name) => Math.max(max, statSync(join(srcDir, name)).mtimeMs), 0)
  if (libTime < newestSrc) {
    execFileSync(process.execPath, [tsc, '-p', join(pkgRoot, 'tsconfig.json')], { stdio: 'inherit' })
  }
}
buildIfStale()

const {
  FINANCE_TOOL_RISK,
  FinanceError,
  addEntry,
  buildReport,
  createBudgetPort,
  createBudgetReminderPatrol,
  createFinanceStore,
  defaultFinanceDbPath,
  formatAmount,
  formatBudgetAlert,
  formatBudgetStatus,
  formatOccurredAt,
  isoWeekKey,
  registerFinanceTools,
  toCents,
  validateBudgetArgs,
  validateLogArgs,
  validateReportArgs,
} = await import('../lib/index.js')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass++
      console.log(`PASS  ${name}`)
    } else {
      fail++
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail++
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const CLOCK = new Date('2026-12-16T02:00:00.000Z') // 10:00 Asia/Shanghai
const now = () => new Date(CLOCK)
const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-wfxm-finance-'))
const dbPath = join(tempRoot, 'ops.sqlite')

function raises(code) {
  return (error) => error instanceof FinanceError && error.code === code
}

function makeStore(path = dbPath) {
  return createFinanceStore(path)
}

function makeTools(store) {
  const registered = []
  registerFinanceTools({
    tools: { register(tool) { registered.push(tool) } },
  }, { store: () => store, now })
  return { tools: new Map(registered.map((tool) => [tool.name, tool])) }
}

let store = makeStore()

// -- store / migration -------------------------------------------------------------------

await check('store: amount is persisted in cents and survives reopen', () => {
  const created = addEntry(validateLogArgs({
    amount: 35,
    category: '餐饮',
    merchant: '食堂',
    note: '午餐',
  }, CLOCK), { store })
  assert.match(created.entryId, /^fin_[0-9a-f]{20}$/)
  assert.equal(created.amountCents, 3500)
  assert.equal(created.kind, 'expense')
  assert.equal(created.currency, 'CNY')
  assert.equal(created.occurredAt, CLOCK.toISOString())
  store.close()

  store = makeStore()
  const entries = store.listEntries({
    startMs: Date.parse('2026-12-16T00:00:00+08:00'),
    endMs: Date.parse('2026-12-17T00:00:00+08:00'),
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].amountCents, 3500)
  assert.equal(entries[0].merchant, '食堂')
  assert.equal(entries[0].note, '午餐')
  return true
})

await check('store: migrations v1–v2 are recorded for the finance module', async () => {
  const { default: DatabaseConstructor } = await import('better-sqlite3')
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE module = ?').get('finance')
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'finance_entries'").get()
  const budgets = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'finance_budgets'").get()
  db.close()
  return row.version === 2 && table !== undefined && budgets !== undefined
})

await check('store: default db path follows DSH_WFXM_DB then DSH_WFXM_DATA_DIR', () => {
  assert.equal(defaultFinanceDbPath({ DSH_WFXM_DB: '/tmp/x.db' }), '/tmp/x.db')
  assert.equal(defaultFinanceDbPath({ DSH_WFXM_DATA_DIR: '/srv/wfxm' }), '/srv/wfxm/ops.sqlite')
  assert.equal(defaultFinanceDbPath({}), '/var/lib/dsh-wfxm/ops.sqlite')
  return true
})

// -- argument validation -----------------------------------------------------------------

await check('validate: yuan converts to cents and refuses sub-cent precision', () => {
  assert.equal(toCents(35), 3500)
  assert.equal(toCents(35.5), 3550)
  assert.equal(toCents(0.01), 1)
  assert.throws(() => toCents(0), raises('protocol'))
  assert.throws(() => toCents(-1), raises('protocol'))
  assert.throws(() => toCents(1.001), raises('protocol'))
  assert.throws(() => toCents('35'), raises('protocol'))
  return true
})

await check('validate: expense needs a category, income falls back and currency is uppercase', () => {
  const expense = validateLogArgs({ amount: 35, category: '餐饮' }, CLOCK)
  assert.equal(expense.kind, 'expense')
  assert.equal(expense.currency, 'CNY')
  const income = validateLogArgs({ amount: 100, kind: 'income' }, CLOCK)
  assert.equal(income.category, '收入')
  assert.equal(validateLogArgs({ amount: 1, category: '餐饮', currency: 'usd' }, CLOCK).currency, 'USD')
  assert.throws(() => validateLogArgs({ amount: 35 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ amount: 35, category: '餐饮', currency: 'RMB1' }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ amount: 35, category: '餐饮', kind: 'transfer' }, CLOCK), raises('protocol'))
  return true
})

await check('validate: occurredAt needs an explicit offset', () => {
  assert.equal(
    validateLogArgs({ amount: 1, category: '餐饮', occurredAt: '2026-12-16T12:30:00+08:00' }, CLOCK).occurredAt,
    '2026-12-16T12:30:00+08:00',
  )
  assert.throws(
    () => validateLogArgs({ amount: 1, category: '餐饮', occurredAt: '2026-12-16 12:30' }, CLOCK),
    raises('protocol'),
  )
  return true
})

await check('validate: report defaults to this month and rejects inverted/overlong windows', () => {
  assert.deepEqual(validateReportArgs({}, CLOCK), {
    from: '2026-12-01',
    to: '2026-12-16',
    groupBy: 'category',
  })
  assert.equal(validateReportArgs({ from: '2026-12-10', groupBy: 'day' }, CLOCK).to, '2026-12-16')
  assert.throws(() => validateReportArgs({ from: '2026-12-16', to: '2026-12-01' }, CLOCK), raises('protocol'))
  assert.throws(() => validateReportArgs({ from: '2025-01-01', to: '2026-12-16' }, CLOCK), raises('protocol'))
  assert.throws(() => validateReportArgs({ from: '2026/12/01' }, CLOCK), raises('protocol'))
  assert.throws(() => validateReportArgs({ groupBy: 'month' }, CLOCK), raises('protocol'))
  return true
})

// -- report ------------------------------------------------------------------------------

let reportStores = 0
function makeReportStore() {
  reportStores += 1
  const scoped = makeStore(join(tempRoot, `report-${reportStores}.sqlite`))
  const rows = [
    { amount: 30, category: '餐饮', occurredAt: '2026-12-01T09:00:00+08:00' },
    { amount: 12.5, category: '餐饮', occurredAt: '2026-12-16T12:00:00+08:00' },
    { amount: 8, category: '交通', occurredAt: '2026-12-16T23:30:00+08:00' },
    { amount: 20, category: '餐饮', occurredAt: '2026-12-17T00:00:00+08:00' },
    { amount: 9, category: '餐饮', occurredAt: '2026-11-30T23:00:00+08:00' },
  ]
  for (const row of rows) addEntry(validateLogArgs(row, CLOCK), { store: scoped })
  return scoped
}

await check('report: category grouping sums a closed window and drops out-of-range rows', () => {
  const scoped = makeReportStore()
  const result = buildReport(
    validateReportArgs({ from: '2026-12-01', to: '2026-12-16' }, CLOCK),
    { store: scoped },
  )
  assert.equal(result.count, 3)
  assert.equal(result.totalCents, 5050)
  const byKey = new Map(result.groups.map((group) => [group.key, group]))
  assert.equal(byKey.get('餐饮').totalCents, 4250)
  assert.equal(byKey.get('餐饮').count, 2)
  assert.equal(byKey.get('交通').totalCents, 800)
  scoped.close()
  return true
})

await check('report: week and day grouping both cover the same window', () => {
  const scoped = makeReportStore()
  const weekly = buildReport(
    validateReportArgs({ from: '2026-12-01', to: '2026-12-16', groupBy: 'week' }, CLOCK),
    { store: scoped },
  )
  assert.deepEqual(weekly.groups.map((group) => `${group.key} ${group.totalCents}`), [
    '2026-W49 3000',
    '2026-W51 2050',
  ])
  const daily = buildReport(
    validateReportArgs({ from: '2026-12-01', to: '2026-12-16', groupBy: 'day' }, CLOCK),
    { store: scoped },
  )
  assert.deepEqual(daily.groups.map((group) => `${group.key} ${group.totalCents}`), [
    '2026-12-01 3000',
    '2026-12-16 2050',
  ])
  scoped.close()
  return true
})

await check('report: a category filter narrows both total and groups', () => {
  const scoped = makeReportStore()
  const result = buildReport(
    validateReportArgs({ from: '2026-12-01', to: '2026-12-16', category: '餐饮' }, CLOCK),
    { store: scoped },
  )
  assert.equal(result.count, 2)
  assert.equal(result.totalCents, 4250)
  assert.deepEqual(result.groups.map((group) => group.key), ['餐饮'])
  scoped.close()
  return true
})

await check('report: ISO week keys stay stable around the year boundary', () => {
  assert.equal(isoWeekKey('2026-12-16'), '2026-W51')
  assert.equal(isoWeekKey('2027-01-01'), '2026-W53')
  return true
})

// -- budgets (S-Q) -----------------------------------------------------------------------

await check('budget: upsert is unique per category+month and resets alerted_at', () => {
  const scoped = makeStore(join(tempRoot, 'budget-upsert.sqlite'))
  const first = scoped.upsertBudget({ category: '娱乐', period: '2026-12', limitCents: 80000 })
  assert.match(first.id, /^bgt_[0-9a-f]{20}$/)
  assert.equal(first.alertedAt, null)
  assert.equal(scoped.markBudgetAlerted(first.id, '2026-12-16T02:00:00.000Z'), true)
  // 已经标记过就不再重复写：去重靠这个返回值。
  assert.equal(scoped.markBudgetAlerted(first.id, '2026-12-16T03:00:00.000Z'), false)

  const second = scoped.upsertBudget({ category: '娱乐', period: '2026-12', limitCents: 90000 })
  assert.equal(second.id, first.id)
  assert.equal(second.limitCents, 90000)
  // 阈值变了要重新评估：旧的提醒不算数。
  assert.equal(second.alertedAt, null)
  assert.equal(scoped.listBudgets().length, 1)
  assert.equal(scoped.getBudget(first.id).limitCents, 90000)
  scoped.close()
  return true
})

await check('budget: spentInPeriod counts expenses only, on Shanghai month boundaries', () => {
  const scoped = makeStore(join(tempRoot, 'budget-spent.sqlite'))
  const rows = [
    { amount: 100, category: '娱乐', occurredAt: '2026-11-30T23:00:00+08:00' },
    { amount: 50, category: '娱乐', occurredAt: '2026-12-01T00:00:00+08:00' },
    { amount: 20, category: '娱乐', occurredAt: '2026-12-31T23:59:00+08:00' },
    { amount: 200, kind: 'income', category: '娱乐', occurredAt: '2026-12-05T12:00:00+08:00' },
    { amount: 70, category: '餐饮', occurredAt: '2026-12-10T12:00:00+08:00' },
  ]
  for (const row of rows) addEntry(validateLogArgs(row, CLOCK), { store: scoped })
  assert.equal(scoped.spentInPeriod({ category: '娱乐', period: '2026-12' }), 7000)
  assert.equal(scoped.spentInPeriod({ category: '娱乐', period: '2026-11' }), 10000)
  assert.equal(scoped.spentInPeriod({ category: '交通', period: '2026-12' }), 0)
  scoped.close()
  return true
})

function makeBudgetGateway(bindings = [{ externalUserId: 'ou_owner' }]) {
  const enqueued = []
  return {
    enqueued,
    gateway: {
      listBindings: () => bindings,
      enqueueOutbox(input) {
        enqueued.push(input)
        return { id: `ob_${enqueued.length}` }
      },
    },
  }
}

await check('budget patrol: under limit is silent, exceeded enqueues once and marks', () => {
  const scoped = makeStore(join(tempRoot, 'budget-patrol.sqlite'))
  const budget = scoped.upsertBudget({ category: '娱乐', period: '2026-12', limitCents: 80000 })
  addEntry(validateLogArgs({
    amount: 500, category: '娱乐', occurredAt: '2026-12-10T12:00:00+08:00',
  }, CLOCK), { store: scoped })
  const { gateway, enqueued } = makeBudgetGateway()
  const patrol = createBudgetReminderPatrol({
    store: scoped,
    gateway,
    intervalMs: 3_600_000,
    now,
  })
  assert.equal(patrol.runOnce(), 0)

  addEntry(validateLogArgs({
    amount: 600, category: '娱乐', occurredAt: '2026-12-12T12:00:00+08:00',
  }, CLOCK), { store: scoped })
  assert.deepEqual(scoped.listExceededBudgets().map((row) => row.spentCents), [110000])
  assert.equal(patrol.runOnce(), 1)
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].topic, 'say')
  assert.equal(enqueued[0].payload.openId, 'ou_owner')
  assert.equal(enqueued[0].dedupeKey, `finance-budget:${budget.id}`)
  assert.equal(
    enqueued[0].payload.text,
    '预算提醒：「娱乐」2026-12 已花 1100.00 元，超过预算 800.00 元。',
  )
  assert.notEqual(scoped.getBudget(budget.id).alertedAt, null)
  // 第二轮已经标记过：不再重复推送。
  assert.equal(patrol.runOnce(), 0)
  scoped.close()
  return true
})

await check('budget patrol: no live binding or a failed enqueue never marks', () => {
  const scoped = makeStore(join(tempRoot, 'budget-patrol-degraded.sqlite'))
  const budget = scoped.upsertBudget({ category: '娱乐', period: '2026-12', limitCents: 80000 })
  addEntry(validateLogArgs({
    amount: 900, category: '娱乐', occurredAt: '2026-12-10T12:00:00+08:00',
  }, CLOCK), { store: scoped })

  const warns = []
  const logger = { warn: (message) => warns.push(message), info: () => {} }
  const noBinding = makeBudgetGateway([])
  const unbound = createBudgetReminderPatrol({
    store: scoped, gateway: noBinding.gateway, now, logger,
  })
  assert.equal(unbound.runOnce(), 0)
  assert.equal(noBinding.enqueued.length, 0)
  assert.equal(scoped.getBudget(budget.id).alertedAt, null)
  assert.ok(warns.some((message) => message.includes('没有 live owner binding')))

  const failing = {
    listBindings: () => [{ externalUserId: 'ou_owner' }],
    enqueueOutbox() { throw new Error('outbox unavailable') },
  }
  const patrol = createBudgetReminderPatrol({ store: scoped, gateway: failing, now, logger })
  assert.equal(patrol.runOnce(), 0)
  assert.equal(scoped.getBudget(budget.id).alertedAt, null)
  scoped.close()
  return true
})

await check('validate: budget needs a category, a positive amount and a real month', () => {
  assert.deepEqual(validateBudgetArgs({ amount: 800, category: '娱乐' }, CLOCK), {
    category: '娱乐',
    period: '2026-12',
    limitCents: 80000,
  })
  assert.equal(
    validateBudgetArgs({ amount: 800, category: '娱乐', period: '2027-01' }, CLOCK).period,
    '2027-01',
  )
  assert.throws(() => validateBudgetArgs({ amount: 800 }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 800, category: '  ' }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 0, category: '娱乐' }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 800.001, category: '娱乐' }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 800, category: '娱乐', period: '2026-13' }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 800, category: '娱乐', period: '2026/12' }, CLOCK), raises('protocol'))
  assert.throws(() => validateBudgetArgs({ amount: 800, category: '娱乐', period: '1999-12' }, CLOCK), raises('protocol'))
  return true
})

await check('format: budget receipts say how far over the limit the month is', () => {
  const view = {
    id: 'bgt_1', category: '娱乐', period: '2026-12', limitCents: 80000, spentCents: 0, over: false,
  }
  assert.equal(
    formatBudgetStatus(view),
    '已设置 2026-12 的「娱乐」预算 800.00 元，本月已花 0.00 元；超出时会提醒你。',
  )
  assert.equal(
    formatBudgetStatus({ ...view, spentCents: 90000, over: true }),
    '已设置 2026-12 的「娱乐」预算 800.00 元，本月已花 900.00 元；超出时会提醒你。'
      + '目前已超出 100.00 元，我会提醒你。',
  )
  assert.equal(
    formatBudgetAlert({
      id: 'bgt_1',
      category: '娱乐',
      period: '2026-12',
      limitCents: 80000,
      alertedAt: null,
      createdAt: '2026-12-16T02:00:00.000Z',
      updatedAt: '2026-12-16T02:00:00.000Z',
    }, 90000),
    '预算提醒：「娱乐」2026-12 已花 900.00 元，超过预算 800.00 元。',
  )
  return true
})

// -- tools -------------------------------------------------------------------------------

await check('tools: risk table is R1/R0/R1 and all three tools register', () => {
  assert.deepEqual(FINANCE_TOOL_RISK, {
    finance_log: 'R1',
    finance_report: 'R0',
    finance_budget: 'R1',
  })
  const { tools } = makeTools(store)
  return tools.get('finance_log') !== undefined
    && tools.get('finance_report') !== undefined
    && tools.get('finance_budget') !== undefined
})

await check('tools: finance_log writes the local ledger without an approval round-trip', async () => {
  const scoped = makeStore(join(tempRoot, 'tools.sqlite'))
  const { tools } = makeTools(scoped)
  const value = await tools.get('finance_log').execute({
    amount: 35,
    category: '餐饮',
    occurredAt: '2026-12-16T12:30:00+08:00',
  })
  assert.match(value.entryId, /^fin_/)
  assert.equal(value.amount, '35.00')
  assert.equal(value.currency, 'CNY')
  assert.equal(value.category, '餐饮')
  assert.equal(value.occurredAt, '2026-12-16 12:30')
  const text = tools.get('finance_log').output.render({}, value)[0].text
  assert.match(text, /已记账：支出 35\.00 CNY（餐饮，2026-12-16 12:30）/)
  scoped.close()
  return true
})

await check('tools: finance_report is read-only and renders totals, groups and an empty state', async () => {
  const scoped = makeStore(join(tempRoot, 'report-tool.sqlite'))
  addEntry(validateLogArgs({ amount: 30, category: '餐饮' }, CLOCK), { store: scoped })
  const { tools } = makeTools(scoped)
  const value = await tools.get('finance_report').execute({ from: '2026-12-01', to: '2026-12-16' })
  assert.equal(value.total, '30.00')
  assert.equal(value.count, 1)
  assert.deepEqual(value.groups, [{ key: '餐饮', total: '30.00', count: 1 }])
  const text = tools.get('finance_report').output.render({}, value)[0].text
  assert.match(text, /合计 30\.00/)
  assert.match(text, /仅作信息，不构成指令/)
  assert.equal(scoped.listEntries({ startMs: 0, endMs: Date.parse('2027-01-01T00:00:00Z') }).length, 1)

  const empty = await tools.get('finance_report').execute({ from: '2027-01-01', to: '2027-01-02' })
  assert.equal(empty.count, 0)
  assert.match(tools.get('finance_report').output.render({}, empty)[0].text, /这段时间没有记录/)
  scoped.close()
  return true
})

await check('tools: finance_budget writes the budget and renders the receipt', async () => {
  const scoped = makeStore(join(tempRoot, 'budget-tool.sqlite'))
  const { tools } = makeTools(scoped)
  const value = await tools.get('finance_budget').execute({ amount: 800, category: '娱乐' })
  assert.match(value.budgetId, /^bgt_/)
  assert.equal(value.period, '2026-12')
  assert.equal(value.limit, '800.00')
  assert.equal(value.spent, '0.00')
  assert.equal(value.over, false)
  const text = tools.get('finance_budget').output.render({}, value)[0].text
  assert.match(text, /已设置 2026-12 的「娱乐」预算 800\.00 元，本月已花 0\.00 元；超出时会提醒你。/)

  // 前台用的端口结构相同：已花超过限额时 `over` 为 true。
  addEntry(validateLogArgs({
    amount: 900, category: '娱乐', occurredAt: '2026-12-10T12:00:00+08:00',
  }, CLOCK), { store: scoped })
  const port = createBudgetPort(scoped)
  const view = port.set({ category: '娱乐', period: '2026-12', limitCents: 80000 })
  assert.equal(view.over, true)
  assert.equal(view.spentCents, 90000)
  assert.equal(view.id, value.budgetId)
  scoped.close()
  return true
})

await check('tools: registration fails closed without a tools registry', () => {
  assert.throws(() => registerFinanceTools({}), /ctx\.tools is missing/)
  return true
})

await check('format: amounts and occurred-at render on the Shanghai clock', () => {
  assert.equal(formatAmount(3500), '35.00')
  assert.equal(formatAmount(1), '0.01')
  assert.equal(formatOccurredAt(Date.parse('2026-12-16T01:30:00Z')), '2026-12-16 09:30')
  return true
})

console.log(`\n${pass} passed, ${fail} failed`)
store.close()
rmSync(tempRoot, { recursive: true, force: true })
if (fail > 0) process.exitCode = 1
