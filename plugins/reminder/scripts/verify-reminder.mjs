/**
 * `@dsh-wfxm/reminder`（J5）：表、API 与时间计算。
 *
 * 运行：node plugins/reminder/scripts/verify-reminder.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DatabaseConstructor from 'better-sqlite3'
import {
  MAX_TODO_TEXT,
  ReminderError,
  assertPublicHttpUrl,
  createExpiryPort,
  createExpiryReminderPatrol,
  createReminderPort,
  createReminderStore,
  createTodoStore,
  createWatchPatrol,
  createWatchPort,
  extractTextFromHtml,
  formatExpiryReminder,
  watchContentHash,
  nextExpiryDate,
  deferFallback,
  formatReminderDue,
  leadLabel,
  nextDueAt,
  repeatSuffix,
  weatherConditionHolds,
  weatherMatches,
} from '../lib/index.js'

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
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function throwsReminder(fn) {
  try {
    fn()
    return false
  } catch (error) {
    return error instanceof ReminderError
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-reminder-'))
const dbPath = join(dir, 'reminders.sqlite')
const base = new Date('2026-11-18T03:00:00.000Z') // 上海 11:00
const at = (iso) => new Date(iso)

const store = createReminderStore(dbPath)

await check('create returns a pending reminder', async () => {
  const item = store.create({
    threadId: 'thread-1',
    text: '交水电费',
    dueAt: '2026-11-19T01:00:00.000Z',
    sourceMsgId: 'om_1',
    now: base,
  })
  return item.status === 'pending'
    && item.repeat === 'none'
    && item.threadId === 'thread-1'
    && store.get(item.id)?.text === '交水电费'
})

await check('reopening the same database is idempotent', async () => {
  const again = createReminderStore(dbPath)
  const rows = again.listPending('thread-1')
  again.close()
  return rows.length === 1
})

await check('listPending sorts by due time', async () => {
  store.create({ threadId: 'thread-1', text: '晚一点', dueAt: '2026-11-20T01:00:00.000Z', now: base })
  store.create({ threadId: 'thread-1', text: '早一点', dueAt: '2026-11-18T04:00:00.000Z', now: base })
  const texts = store.listPending('thread-1').map((item) => item.text)
  return texts[0] === '早一点' && texts[1] === '交水电费' && texts[2] === '晚一点'
})

await check('listPending is scoped to one thread', () => {
  store.create({ threadId: 'thread-2', text: '别的线程', dueAt: '2026-11-22T04:00:00.000Z', now: base })
  return store.listPending('thread-2').length === 1 && store.listPending('thread-1').length === 3
})

await check('listDue only returns due pending rows', () => {
  const due = store.listDue(at('2026-11-18T04:30:00.000Z'))
  return due.length === 1 && due[0].text === '早一点'
})

await check('invalid inputs are rejected', () => {
  return throwsReminder(() => store.create({ threadId: 't', text: '  ', dueAt: base }))
    && throwsReminder(() => store.create({ threadId: '', text: 'x', dueAt: base }))
    && throwsReminder(() => store.create({ threadId: 't', text: 'x', dueAt: 'not-a-date' }))
    && throwsReminder(() => store.create({ threadId: 't', text: 'x', dueAt: base, repeat: 'yearly' }))
    && throwsReminder(() => store.create({ threadId: 't', text: 'x'.repeat(201), dueAt: base }))
})

await check('one-off reminder is done after firing and cannot fire twice', () => {
  const item = store.listDue(at('2026-11-18T04:30:00.000Z'))[0]
  const fired = store.markFired(item.id, { now: at('2026-11-18T04:30:00.000Z') })
  return fired?.status === 'done'
    && fired.firedAt === '2026-11-18T04:30:00.000Z'
    && store.markFired(item.id, { now: at('2026-11-18T04:31:00.000Z') }) === null
    && store.listDue(at('2026-11-19T00:00:00.000Z')).every((row) => row.id !== item.id)
})

await check('daily reminder advances to the next future slot', () => {
  const item = store.create({
    threadId: 'thread-1',
    text: '吃药',
    dueAt: '2026-11-18T01:00:00.000Z',
    repeat: 'daily',
    now: base,
  })
  const next = nextDueAt(item.dueAt, 'daily', at('2026-11-18T03:00:00.000Z'))
  const fired = store.markFired(item.id, { nextDueAt: next, now: base })
  return fired?.status === 'pending' && fired.dueAt === '2026-11-19T01:00:00.000Z'
})

await check('missed cycles jump once instead of replaying', () => {
  const due = '2026-11-10T01:00:00.000Z'
  const next = nextDueAt(due, 'daily', at('2026-11-18T03:00:00.000Z'))
  return next === '2026-11-19T01:00:00.000Z'
})

await check('weekly reminder advances by seven days', () => {
  const next = nextDueAt('2026-11-16T01:00:00.000Z', 'weekly', at('2026-11-18T03:00:00.000Z'))
  return next === '2026-11-23T01:00:00.000Z'
})

await check('weekday reminder skips the weekend', () => {
  // 周五 09:00 触发后下一次是周一 09:00。
  const next = nextDueAt('2026-11-20T01:00:00.000Z', 'weekday', at('2026-11-20T02:00:00.000Z'))
  return next === '2026-11-23T01:00:00.000Z'
})

await check('monthly reminder clamps to the end of a short month', () => {
  const next = nextDueAt('2027-01-31T01:00:00.000Z', 'monthly', at('2027-02-01T00:00:00.000Z'))
  return next === '2027-02-28T01:00:00.000Z'
})

await check('monthly reminder rolls over the year and jumps missed cycles', () => {
  const next = nextDueAt('2026-12-05T01:00:00.000Z', 'monthly', at('2026-12-06T00:00:00.000Z'))
  const missed = nextDueAt('2026-11-05T01:00:00.000Z', 'monthly', at('2027-02-06T00:00:00.000Z'))
  return next === '2027-01-05T01:00:00.000Z' && missed === '2027-03-05T01:00:00.000Z'
})

await check('weekday / monthly rows are stored and survive a reopen', () => {
  const weekday = store.create({
    threadId: 'thread-1',
    text: '看日报',
    dueAt: '2026-11-23T01:00:00.000Z',
    repeat: 'weekday',
    now: base,
  })
  const monthly = store.create({
    threadId: 'thread-1',
    text: '还信用卡',
    dueAt: '2026-12-05T01:00:00.000Z',
    repeat: 'monthly',
    now: base,
  })
  const again = createReminderStore(dbPath)
  const texts = again.listPending('thread-1', 50).map((item) => item.text)
  again.close()
  return weekday.repeat === 'weekday'
    && monthly.repeat === 'monthly'
    && texts.includes('看日报')
    && texts.includes('还信用卡')
})

await check('one-off has no next due time', () => {
  return nextDueAt('2026-11-18T01:00:00.000Z', 'none', base) === null
})

await check('cancel only affects pending rows', () => {
  const item = store.create({ threadId: 'thread-1', text: '可以取消', dueAt: '2026-11-21T01:00:00.000Z', now: base })
  const cancelled = store.cancel(item.id)
  return cancelled?.status === 'cancelled'
    && store.cancel(item.id) === null
    && store.listPending('thread-1').every((row) => row.id !== item.id)
})

await check('formatReminderDue uses Asia/Shanghai', () => {
  return formatReminderDue('2026-11-18T01:00:00.000Z', base) === '今天 09:00'
    && formatReminderDue('2026-11-19T01:00:00.000Z', base) === '明天 09:00'
    && formatReminderDue('2026-11-25T01:00:00.000Z', base) === '11-25 09:00'
    && formatReminderDue('2027-01-02T01:00:00.000Z', base) === '2027-01-02 09:00'
    && formatReminderDue('not-a-date', base) === 'not-a-date'
})

await check('repeat suffix is explicit', () => {
  return repeatSuffix('none') === ''
    && repeatSuffix('daily') === '（每天）'
    && repeatSuffix('weekly') === '（每周）'
    && repeatSuffix('weekday') === '（工作日）'
    && repeatSuffix('monthly') === '（每月）'
})

await check('lead labels are explicit', () => {
  return leadLabel(1440) === '1 天'
    && leadLabel(120) === '2 小时'
    && leadLabel(30) === '30 分钟'
})

// ---- J5 个人待办清单（Slice BY） ---------------------------------------------------

const todoPath = join(dir, 'todos.sqlite')
const todos = createTodoStore(todoPath)

await check('todo create returns an open item with its owner', () => {
  const item = todos.create({
    ownerId: 'actor-1',
    threadId: 'thread-1',
    text: '  买猫粮  ',
    sourceMsgId: 'om_t1',
    now: base,
  })
  return item.status === 'open'
    && item.ownerId === 'actor-1'
    && item.text === '买猫粮'
    && item.createdAt === base.toISOString()
    && item.doneAt === null
    && todos.get(item.id)?.text === '买猫粮'
})

await check('todo list is owner-scoped, oldest first, and keeps NULL separate', () => {
  todos.create({ ownerId: 'actor-1', threadId: 'thread-2', text: '交物业费', now: at('2026-11-18T04:00:00.000Z') })
  todos.create({ ownerId: 'actor-2', threadId: 'thread-1', text: '别人的', now: base })
  todos.create({ ownerId: null, threadId: 'thread-1', text: '未配对', now: base })
  const mine = todos.listOpen('actor-1').map((item) => item.text)
  const other = todos.listOpen('actor-2').map((item) => item.text)
  const unpaired = todos.listOpen(null).map((item) => item.text)
  return mine.length === 2
    && mine[0] === '买猫粮'
    && mine[1] === '交物业费'
    && other.length === 1
    && other[0] === '别人的'
    && unpaired.length === 1
    && unpaired[0] === '未配对'
    && todos.countOpen('actor-1') === 2
    && todos.countOpen('actor-2') === 1
    && todos.countOpen(null) === 1
})

await check('todo markDone only affects open rows and leaves the list', () => {
  const first = todos.listOpen('actor-1')[0]
  const done = todos.markDone(first.id, at('2026-11-18T05:00:00.000Z'))
  return done?.status === 'done'
    && done.doneAt === '2026-11-18T05:00:00.000Z'
    && todos.markDone(first.id, base) === null
    && todos.listOpen('actor-1').every((item) => item.id !== first.id)
    && todos.countOpen('actor-1') === 1
})

await check('todo invalid inputs are rejected', () => {
  return throwsReminder(() => todos.create({ ownerId: 'a', threadId: 't', text: '  ' }))
    && throwsReminder(() => todos.create({ ownerId: 'a', threadId: '', text: 'x' }))
    && throwsReminder(() => todos.create({ ownerId: 'a', threadId: 't', text: 'x'.repeat(MAX_TODO_TEXT + 1) }))
    && throwsReminder(() => todos.create({ ownerId: 42, threadId: 't', text: 'x' }))
})

await check('todo database reopens without losing state', () => {
  const again = createTodoStore(todoPath)
  try {
    return again.listOpen('actor-1').length === 1
      && again.listOpen('actor-2').length === 1
      && again.countOpen('actor-1') === 1
  } finally {
    again.close()
  }
})

await check('lead minutes create earlier one-off rows and are skipped for repeats', () => {
  const port = createReminderPort(store, () => base)
  const view = port.create({
    threadId: 'thread-1',
    text: '约牙医',
    dueAt: '2026-11-23T01:00:00.000Z',
    repeat: 'none',
    sourceMsgId: 'om_lead',
    leadMinutes: [1440, 4320],
  })
  const pending = port.listPending('thread-1', 50).filter((item) => item.text === '约牙医')
  const repeated = port.create({
    threadId: 'thread-1',
    text: '每天提醒',
    dueAt: '2026-11-19T01:00:00.000Z',
    repeat: 'daily',
    sourceMsgId: 'om_lead2',
    leadMinutes: [30],
  })
  const repeatedRows = port.listPending('thread-1', 50).filter((item) => item.text === '每天提醒')
  return view.leads?.length === 2
    && view.leads[0].when === '11-22 09:00'
    && view.leads[0].label === '1 天'
    && view.leads[1].when === '11-20 09:00'
    && pending.length === 3
    && repeated.leads === undefined
    && repeatedRows.length === 1
})

// ---- S-R 条件提醒（docs/34 §四 `reminder.conditional.calendar`）----------------------

await check('reminder migration v6 adds condition kind / fallback / weather columns', () => {
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  try {
    const columns = db.prepare('PRAGMA table_info(reminders)').all().map((row) => row.name)
    const version = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'reminder'")
      .get().version
    return version === 8
      && ['condition_kind', 'fallback_at', 'fallback_used', 'condition_location', 'condition_precip', 'condition_date']
        .every((name) => columns.includes(name))
  } finally {
    db.close()
  }
})

await check('a conditional reminder stores its fallback and echoes it in the view', () => {
  const port = createReminderPort(store, () => base)
  const view = port.create({
    threadId: 'thread-cond',
    text: '给妈妈打电话',
    dueAt: '2026-11-19T01:00:00.000Z',
    repeat: 'none',
    sourceMsgId: 'om_cond',
    // 带偏移的写法同样接受，落库统一 UTC。
    condition: { kind: 'calendar-busy', fallbackAt: '2026-11-19T09:30:00+08:00' },
  })
  const item = store.get(view.id)
  return view.condition?.kind === 'calendar-busy'
    && view.condition.fallbackAt === '2026-11-19T01:30:00.000Z'
    && view.condition.fallbackWhen === '明天 09:30'
    && item?.conditionKind === 'calendar-busy'
    && item.fallbackAt === '2026-11-19T01:30:00.000Z'
    && item.fallbackUsed === false
})

await check('defer moves due_at once and cannot be applied twice', () => {
  const created = store.create({
    threadId: 'thread-cond',
    text: '给妈妈打电话',
    dueAt: '2026-11-19T01:00:00.000Z',
    condition: { kind: 'calendar-busy', fallbackAt: '2026-11-19T01:30:00.000Z' },
    now: base,
  })
  const moved = store.defer(created.id, '2026-11-19T01:30:00.000Z', at('2026-11-19T01:00:00.000Z'))
  return moved?.dueAt === '2026-11-19T01:30:00.000Z'
    && moved.fallbackUsed === true
    && moved.status === 'pending'
    && store.defer(created.id, '2026-11-19T02:00:00.000Z', at('2026-11-19T01:00:00.000Z')) === null
    && store.get(created.id)?.dueAt === '2026-11-19T01:30:00.000Z'
})

await check('deferFallback only defers a busy, not-yet-deferred calendar condition', () => {
  const due = '2026-11-19T01:00:00.000Z'
  const item = (overrides) => ({
    id: 'r_cond',
    threadId: 'thread-cond',
    text: '给妈妈打电话',
    dueAt: due,
    repeat: 'none',
    status: 'pending',
    sourceMsgId: null,
    createdAt: base.toISOString(),
    firedAt: null,
    conditionKind: 'calendar-busy',
    fallbackAt: '2026-11-19T01:30:00.000Z',
    fallbackUsed: false,
    ...overrides,
  })
  const nowMs = Date.parse(due)
  const busy = () => true
  return deferFallback(item({}), nowMs, busy) === '2026-11-19T01:30:00.000Z'
    && deferFallback(item({}), nowMs, () => false) === null
    && deferFallback(item({ fallbackUsed: true }), nowMs, busy) === null
    && deferFallback(item({ fallbackAt: '2026-11-19T00:30:00.000Z' }), nowMs, busy) === null
    && deferFallback(item({ fallbackAt: 'not-a-date' }), nowMs, busy) === null
    && deferFallback(item({ conditionKind: null, fallbackAt: null }), nowMs, busy) === null
})

await check('invalid conditions are rejected', () => {
  const dueAt = '2026-11-19T01:00:00.000Z'
  return throwsReminder(() => store.create({
    threadId: 't',
    text: 'x',
    dueAt,
    condition: { kind: 'calendar-busy', fallbackAt: '2026-11-19T00:30:00.000Z' },
  }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      // 不带时区偏移：会被按进程时区解释，拒绝。
      condition: { kind: 'calendar-busy', fallbackAt: '2026-11-19 09:30' },
    }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      condition: { kind: 'weather', fallbackAt: '2026-11-19T01:30:00.000Z' },
    }))
})

// ---- S-AJ 天气条件提醒（docs/34 §四 `reminder.conditional.weather`）------------------

await check('a weather conditional reminder stores city / precipitation / date', () => {
  const port = createReminderPort(store, () => base)
  const view = port.create({
    threadId: 'thread-cond',
    text: '带伞',
    dueAt: '2026-11-19T00:00:00.000Z',
    repeat: 'none',
    sourceMsgId: 'om_weather',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-19' },
  })
  const item = store.get(view.id)
  return view.condition?.kind === 'weather'
    && view.condition.location === '北京'
    && view.condition.precipitation === 'rain'
    && view.condition.date === '2026-11-19'
    && item?.conditionKind === 'weather'
    && item.conditionLocation === '北京'
    && item.conditionPrecip === 'rain'
    && item.conditionDate === '2026-11-19'
    && item.fallbackAt === null
    && item.fallbackUsed === false
})

await check('weather conditions are validated', () => {
  const dueAt = '2026-11-19T00:00:00.000Z'
  const shape = { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-19' }
  return throwsReminder(() => store.create({
    threadId: 't',
    text: 'x',
    dueAt,
    condition: { ...shape, location: '   ' },
  }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      condition: { ...shape, precipitation: 'hail' },
    }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      // 不存在的日期必须拒绝，不能落到 3 月 3 日。
      condition: { ...shape, date: '2026-02-31' },
    }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      repeat: 'daily',
      // 目标日期写死，周期重复会对着同一天反复判定。
      condition: shape,
    }))
    && throwsReminder(() => store.create({
      threadId: 't',
      text: 'x',
      dueAt,
      condition: { ...shape, fallbackAt: '2026-11-19T01:00:00.000Z' },
    }))
})

await check('weatherMatches reads the Chinese forecast text', () => {
  const day = (weather, precipProbability = 0) => ({ date: '2026-11-19', weather, precipProbability })
  return weatherMatches(day('雨'), 'rain')
    && weatherMatches(day('阵雨'), 'rain')
    && weatherMatches(day('雷雨'), 'rain')
    && !weatherMatches(day('雨'), 'snow')
    && weatherMatches(day('雪'), 'snow')
    && weatherMatches(day('阵雪'), 'snow')
    && !weatherMatches(day('多云'), 'any')
    && weatherMatches(day('多云', 60), 'any')
    && weatherMatches(day('雨'), 'any')
})

await check('weatherConditionHolds: match / miss / unknown', async () => {
  const created = store.create({
    threadId: 'thread-cond',
    text: '带伞',
    dueAt: '2026-11-19T00:00:00.000Z',
    condition: { kind: 'weather', location: '北京', precipitation: 'rain', date: '2026-11-19' },
    now: base,
  })
  const item = store.get(created.id)
  const rainy = async () => [{ date: '2026-11-19', weather: '小雨', precipProbability: 80 }]
  const sunny = async () => [{ date: '2026-11-19', weather: '晴', precipProbability: 5 }]
  const otherDay = async () => [{ date: '2026-11-20', weather: '雨', precipProbability: 80 }]
  const failing = async () => { throw new Error('network') }
  return await weatherConditionHolds(item, rainy) === true
    && await weatherConditionHolds(item, sunny) === false
    && await weatherConditionHolds(item, otherDay) === null
    && await weatherConditionHolds(item, failing) === null
    && await weatherConditionHolds(item, null) === null
    && await weatherConditionHolds({ ...item, conditionKind: 'calendar-busy' }, rainy) === null
})

// ---- S-O 待办元数据与按文操作（docs/34 §四 todo.meta / match / update / query）--------

await check('todo migration v4 adds priority / due_at / note / updated_at (module head v6)', () => {
  const db = new DatabaseConstructor(todoPath, { readonly: true })
  try {
    const columns = db.prepare('PRAGMA table_info(todos)').all().map((row) => row.name)
    const version = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'reminder'")
      .get().version
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ix_todos_owner_due'")
      .get()
    return version === 8
      && ['priority', 'due_at', 'note', 'updated_at'].every((name) => columns.includes(name))
      && index !== undefined
  } finally {
    db.close()
  }
})

await check('todo list orders by priority, then due date, then creation', () => {
  const path = join(dir, 'todos-order.sqlite')
  const store = createTodoStore(path)
  try {
    const owner = 'actor-order'
    store.create({ ownerId: owner, threadId: 't', text: '普通无截止', now: base })
    store.create({ ownerId: owner, threadId: 't', text: '普通晚截止', dueAt: '2026-12-20', now: base })
    store.create({ ownerId: owner, threadId: 't', text: '普通早截止', dueAt: '2026-12-18', now: base })
    store.create({ ownerId: owner, threadId: 't', text: '高优先级', priority: 1, now: base })
    store.create({ ownerId: owner, threadId: 't', text: '紧急', priority: 2, now: base })
    const texts = store.listOpen(owner).map((item) => item.text)
    return texts.join('|') === '紧急|高优先级|普通早截止|普通晚截止|普通无截止'
  } finally {
    store.close()
  }
})

await check('todo create stamps updated_at and rejects out-of-range metadata', () => {
  const path = join(dir, 'todos-meta.sqlite')
  const store = createTodoStore(path)
  try {
    const item = store.create({
      ownerId: 'actor-meta',
      threadId: 't',
      text: '预约体检',
      priority: 2,
      dueAt: '2026-12-18',
      note: '空腹',
      now: base,
    })
    return item.priority === 2
      && item.dueAt === '2026-12-18'
      && item.note === '空腹'
      && item.updatedAt === item.createdAt
      && throwsReminder(() => store.create({ ownerId: 'a', threadId: 't', text: 'x', priority: 3 }))
      && throwsReminder(() => store.create({ ownerId: 'a', threadId: 't', text: 'x', priority: 1.5 }))
      && throwsReminder(() => store.create({ ownerId: 'a', threadId: 't', text: 'x', dueAt: '2026/12/18' }))
      && throwsReminder(() => store.create({ ownerId: 'a', threadId: 't', text: 'x', dueAt: '明天' }))
  } finally {
    store.close()
  }
})

await check('todo update writes only the given fields and touches updated_at', () => {
  const path = join(dir, 'todos-patch.sqlite')
  const store = createTodoStore(path)
  try {
    const item = store.create({
      ownerId: 'actor-patch',
      threadId: 't',
      text: '预约体检',
      priority: 0,
      dueAt: '2026-12-18',
      note: '旧备注',
      now: base,
    })
    const later = at('2026-11-18T05:00:00.000Z')
    const dueOnly = store.update(item.id, { dueAt: '2026-12-21' }, later)
    const cleared = store.update(item.id, { note: null }, later)
    return dueOnly?.dueAt === '2026-12-21'
      && dueOnly.priority === 0
      && dueOnly.note === '旧备注'
      && dueOnly.updatedAt === later.toISOString()
      && cleared?.note === null
      && cleared.dueAt === '2026-12-21'
      && store.update('missing-id', { note: 'x' }, later) === null
      && throwsReminder(() => store.update(item.id, { priority: 9 }, later))
  } finally {
    store.close()
  }
})

await check('todo findOpenByText / listOlderThan respect status, owner and day cutoff', () => {
  const path = join(dir, 'todos-match.sqlite')
  const store = createTodoStore(path)
  try {
    const now = at('2026-12-16T02:00:00.000Z')
    const first = store.create({ ownerId: 'o1', threadId: 't', text: '买牛奶', now: at('2026-10-01T00:00:00.000Z') })
    store.create({ ownerId: 'o1', threadId: 't', text: '买牛奶回家', now: at('2026-10-02T00:00:00.000Z') })
    store.create({ ownerId: 'o1', threadId: 't', text: '刚记的事', now: at('2026-12-10T00:00:00.000Z') })
    store.create({ ownerId: 'o2', threadId: 't', text: '别人的买牛奶', now: at('2026-10-01T00:00:00.000Z') })
    const percent = store.create({ ownerId: 'o1', threadId: 't', text: '进度 100% 了', now: at('2026-12-11T00:00:00.000Z') })

    const oldest = store.findOpenByText('o1', '买牛奶')
    const wildcard = store.findOpenByText('o1', '100%')
    const underscore = store.findOpenByText('o1', '100_')
    // 完成后再查同字，落到下一条未完成。
    store.markDone(first.id, now)
    const next = store.findOpenByText('o1', '买牛奶')

    const older = store.listOlderThan('o1', 30, now)
    const narrow = store.listOlderThan('o1', 1, now)
    return oldest?.id === first.id
      && wildcard?.id === percent.id
      && underscore === null
      && next?.text === '买牛奶回家'
      && store.findOpenByText('o2', '买牛奶')?.text === '别人的买牛奶'
      && older.map((item) => item.text).join('|') === '买牛奶回家'
      // 窗口越窄，命中的行越多：1 天窗口把最近两条也算进来。
      && narrow.map((item) => item.text).join('|') === '买牛奶回家|刚记的事|进度 100% 了'
      && store.listOlderThan('o2', 30, now).length === 1
      && throwsReminder(() => store.listOlderThan('o1', 0, now))
      && throwsReminder(() => store.listOlderThan('o1', 3651, now))
  } finally {
    store.close()
  }
})

// ---- J11 到期事项（账单/订阅/证件/续费）-----------------------------------------------

const expiryPath = join(dir, 'expiry.sqlite')
const expiryStore = createReminderStore(expiryPath)

await check('expiry migration v7 creates expiry_items and index', () => {
  const db = new DatabaseConstructor(expiryPath, { readonly: true })
  try {
    const columns = db.prepare('PRAGMA table_info(expiry_items)').all().map((row) => row.name)
    const version = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'reminder'")
      .get().version
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ix_expiry_due'")
      .get()
    return version === 8
      && ['name', 'kind', 'due_date', 'repeat', 'lead_days', 'status', 'alerted_for']
        .every((name) => columns.includes(name))
      && index !== undefined
  } finally {
    db.close()
  }
})

await check('expiry upsert creates, updates by name, and lists by due date', () => {
  const created = expiryStore.expiry.upsert({
    name: '房租',
    kind: 'bill',
    dueDate: '2026-12-01',
    repeat: 'monthly',
    leadDays: 5,
    threadId: 'thread-1',
    now: base,
  })
  expiryStore.expiry.upsert({
    name: '护照',
    kind: 'document',
    dueDate: '2028-05-01',
    repeat: 'none',
    leadDays: 30,
    now: base,
  })
  const updated = expiryStore.expiry.upsert({
    name: '房租',
    kind: 'bill',
    dueDate: '2026-12-02',
    repeat: 'monthly',
    leadDays: 7,
    now: base,
  })
  const list = expiryStore.expiry.list()
  return created.updated === false
    && updated.updated === true
    && updated.item.id === created.item.id
    && updated.item.dueDate === '2026-12-02'
    && updated.item.leadDays === 7
    && list.map((item) => item.name).join('|') === '房租|护照'
    && expiryStore.expiry.findByName('房租')?.id === created.item.id
})

await check('expiry listDue respects lead window and alert dedupe', () => {
  const due = expiryStore.expiry.listDue(new Date('2026-11-25T03:00:00.000Z')) // 上海 11-25
  const marked = expiryStore.expiry.markAlerted(due[0].id, due[0].dueDate, base)
  const after = expiryStore.expiry.listDue(new Date('2026-11-25T03:00:00.000Z'))
  return due.length === 1
    && due[0].name === '房租'
    && marked?.alertedFor === '2026-12-02'
    && after.length === 0
    && expiryStore.expiry.markAlerted('missing', '2026-12-02', base) === null
})

await check('expiry complete advances recurring items and clears alerted', () => {
  const item = expiryStore.expiry.findByName('房租')
  const done = expiryStore.expiry.complete('房租', new Date('2026-12-02T03:00:00.000Z'))
  const next = nextExpiryDate('2026-12-02', 'monthly', new Date('2026-12-02T03:00:00.000Z'))
  const once = expiryStore.expiry.upsert({
    name: '年检',
    kind: 'document',
    dueDate: '2026-12-03',
    repeat: 'none',
    now: base,
  })
  const onceDone = expiryStore.expiry.complete('年检', base)
  return item !== null
    && done?.dueDate === '2027-01-02'
    && done?.alertedFor === null
    && done?.lastDoneAt !== null
    && next === '2027-01-02'
    && onceDone?.status === 'done'
    && expiryStore.expiry.list().every((row) => row.name !== '年检')
    && expiryStore.expiry.complete('不存在', base) === null
})

await check('expiry complete catches up overdue cycles and clamps month end', () => {
  expiryStore.expiry.upsert({
    name: '域名续费',
    kind: 'renewal',
    dueDate: '2026-01-31',
    repeat: 'yearly',
    now: base,
  })
  const done = expiryStore.expiry.complete('域名续费', new Date('2026-12-29T03:00:00.000Z'))
  const leap = nextExpiryDate('2024-02-29', 'yearly', new Date('2026-01-01T00:00:00.000Z'))
  return done?.dueDate === '2027-01-31'
    && leap === '2026-02-28'
    && expiryStore.expiry.remove('域名续费') === true
    && expiryStore.expiry.remove('域名续费') === false
})

await check('expiry patrol enqueues one reminder per due cycle and skips without binding', () => {
  const queued = []
  const patrolStore = createReminderStore(join(dir, 'expiry-patrol.sqlite'))
  patrolStore.expiry.upsert({
    name: '云盘订阅',
    kind: 'subscription',
    dueDate: '2026-12-01',
    repeat: 'monthly',
    leadDays: 7,
    now: base,
  })
  const patrol = createExpiryReminderPatrol({
    store: patrolStore,
    intervalMs: 0,
    now: () => new Date('2026-11-26T03:00:00.000Z'),
    gateway: {
      listBindings: () => [],
      enqueueOutbox: (input) => {
        queued.push(input)
        return { id: 'outbox-1' }
      },
    },
  })
  const disabled = patrol.runOnce()
  patrolStore.close()

  const activeStore = createReminderStore(join(dir, 'expiry-patrol-2.sqlite'))
  activeStore.expiry.upsert({
    name: '云盘订阅',
    kind: 'subscription',
    dueDate: '2026-12-01',
    repeat: 'monthly',
    leadDays: 7,
    now: base,
  })
  const sent = []
  const activePatrol = createExpiryReminderPatrol({
    store: activeStore,
    intervalMs: 60_000,
    now: () => new Date('2026-11-26T03:00:00.000Z'),
    gateway: {
      listBindings: () => [{ externalUserId: 'ou_owner' }],
      enqueueOutbox: (input) => {
        sent.push(input)
        return { id: `outbox-${sent.length}` }
      },
    },
  })
  const first = activePatrol.runOnce()
  const second = activePatrol.runOnce()
  const item = activeStore.expiry.findByName('云盘订阅')
  const text = sent[0]?.payload.text ?? ''
  activeStore.close()
  return disabled === 0
    && first === 1
    && second === 0
    && sent.length === 1
    && sent[0].dedupeKey === `expiry:${item.id}:2026-12-01`
    && sent[0].payload.openId === 'ou_owner'
    && text.includes('到期提醒：订阅「云盘订阅」')
    && text.includes('2026-12-01')
    && text.includes('提前 7 天')
    && item.alertedFor === '2026-12-01'
})

await check('expiry port maps store views and formatted overdue text', () => {
  const port = createExpiryPort(expiryStore)
  const item = port.list()[0]
  const text = formatExpiryReminder({
    ...expiryStore.expiry.findByName('房租'),
    dueDate: '2026-11-01',
    repeat: 'monthly',
  }, '2026-12-29')
  return item?.name === '房租'
    && item?.kind === 'bill'
    && item?.repeat === 'monthly'
    && text.includes('已于 2026-11-01 到期（每月）')
    && port.complete('房租') !== null
})

expiryStore.close()

// ---- J8 网页监控与订阅 -------------------------------------------------------------

const watchPath = join(dir, 'watch.sqlite')
const watchStore = createReminderStore(watchPath)

await check('J8: watch migration v8 creates watch_subscriptions and index', () => {
  const db = new DatabaseConstructor(watchPath, { readonly: true })
  try {
    const columns = db.prepare('PRAGMA table_info(watch_subscriptions)').all().map((row) => row.name)
    const version = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations WHERE module = 'reminder'")
      .get().version
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ix_watch_checked'")
      .get()
    return version === 8
      && ['name', 'url', 'interval_minutes', 'last_checked_at', 'last_hash', 'last_content', 'last_error']
        .every((name) => columns.includes(name))
      && index !== undefined
  } finally {
    db.close()
  }
})

await check('J8: watch upsert is case-insensitive by name and resets snapshot on URL change', () => {
  const created = watchStore.watch.upsert({
    name: 'Example 公告',
    url: 'https://example.com/',
    intervalMinutes: 60,
    now: base,
  })
  const updated = watchStore.watch.upsert({
    name: 'example 公告',
    url: 'https://example.com/',
    intervalMinutes: 30,
    now: base,
  })
  watchStore.watch.recordCheck({
    id: created.item.id,
    hash: 'h1',
    content: 'old',
    checkedAt: base,
    changed: false,
  })
  const moved = watchStore.watch.upsert({
    name: 'Example 公告',
    url: 'https://example.org/',
    intervalMinutes: 30,
    now: base,
  })
  let badUrl = false
  let badInterval = false
  try {
    watchStore.watch.upsert({ name: 'x', url: 'ftp://example.com/a', intervalMinutes: 60 })
  } catch (error) {
    badUrl = error instanceof ReminderError
  }
  try {
    watchStore.watch.upsert({ name: 'x', url: 'https://example.com', intervalMinutes: 2 })
  } catch (error) {
    badInterval = error instanceof ReminderError
  }
  return created.updated === false
    && updated.updated === true
    && updated.item.id === created.item.id
    && updated.item.intervalMinutes === 30
    && watchStore.watch.findByName('EXAMPLE 公告')?.id === created.item.id
    && moved.item.url === 'https://example.org/'
    && moved.item.lastHash === null
    && moved.item.lastContent === null
    && badUrl
    && badInterval
})

await check('J8: watch listDue honors per-subscription interval and error recording', () => {
  const s = createReminderStore(join(dir, 'watch-due.sqlite'))
  const { item } = s.watch.upsert({
    name: '价格页',
    url: 'https://example.com/price',
    intervalMinutes: 10,
    now: base,
  })
  const first = s.watch.listDue(new Date('2026-12-01T00:00:00.000Z'))
  s.watch.recordCheck({
    id: item.id,
    hash: 'h1',
    content: 'v1',
    checkedAt: new Date('2026-12-01T00:00:00.000Z'),
    changed: false,
  })
  const early = s.watch.listDue(new Date('2026-12-01T00:05:00.000Z'))
  const due = s.watch.listDue(new Date('2026-12-01T00:11:00.000Z'))
  const errored = s.watch.recordError(item.id, 'HTTP 500', new Date('2026-12-01T00:12:00.000Z'))
  const after = s.watch.listDue(new Date('2026-12-01T00:13:00.000Z'))
  s.close()
  return first.length === 1
    && early.length === 0
    && due.length === 1
    && errored?.lastError === 'HTTP 500'
    && errored?.lastHash === 'h1'
    && after.length === 0
})

await check('J8: html extraction strips scripts/styles and hashes normalized text', () => {
  const text = extractTextFromHtml('<html><head><style>.a{}</style><script>alert(1)</script></head><body><h1>价格 &amp; 公告</h1><p>¥199</p></body></html>')
  return text === '价格 & 公告 ¥199'
    && watchContentHash('a') !== watchContentHash('b')
    && watchContentHash(text) === watchContentHash(text)
})

await check('J8: public URL guard rejects private hosts and accepts public literals', async () => {
  const rejects = []
  for (const url of ['http://127.0.0.1/x', 'http://localhost/x', 'http://10.0.0.1/x', 'http://192.168.1.1/x', 'http://[::1]/x', 'ftp://example.com/x']) {
    try {
      await assertPublicHttpUrl(url)
    } catch {
      rejects.push(url)
    }
  }
  const ok = await assertPublicHttpUrl('https://93.184.216.34/notice')
  return rejects.length === 6 && ok.hostname === '93.184.216.34'
})

await check('J8: watch patrol baselines first fetch, notifies only on change, and retries without binding', async () => {
  const s = createReminderStore(join(dir, 'watch-patrol.sqlite'))
  const { item } = s.watch.upsert({
    name: '公告页',
    url: 'https://example.com/news',
    intervalMinutes: 5,
    now: base,
  })
  let page = '版本 1'
  let clock = new Date('2026-12-01T00:00:00.000Z')
  const sent = []
  let bindings = [{ externalUserId: 'ou_owner' }]
  const patrol = createWatchPatrol({
    store: s,
    intervalMs: 60_000,
    now: () => clock,
    fetchPage: async () => ({ text: page }),
    gateway: {
      listBindings: () => bindings,
      enqueueOutbox: (input) => {
        sent.push(input)
        return { id: `outbox-${sent.length}` }
      },
    },
  })
  const baseline = await patrol.runOnce()
  clock = new Date('2026-12-01T00:06:00.000Z')
  const unchanged = await patrol.runOnce()
  page = '版本 2'
  clock = new Date('2026-12-01T00:12:00.000Z')
  bindings = []
  const noBinding = await patrol.runOnce()
  const stillOld = s.watch.get(item.id)
  bindings = [{ externalUserId: 'ou_owner' }]
  clock = new Date('2026-12-01T00:13:00.000Z')
  const changed = await patrol.runOnce()
  const updated = s.watch.get(item.id)
  const text = sent[0]?.payload.text ?? ''
  const dedupe = sent[0]?.dedupeKey
  s.close()
  return baseline === 0
    && unchanged === 0
    && noBinding === 0
    && stillOld?.lastHash === watchContentHash('版本 1')
    && changed === 1
    && sent.length === 1
    && dedupe === `watch:${item.id}:${watchContentHash('版本 2')}`
    && sent[0]?.payload.openId === 'ou_owner'
    && text.includes('网页更新：公告页')
    && text.includes('版本 1') && text.includes('版本 2')
    && updated?.lastHash === watchContentHash('版本 2')
    && updated?.lastChangedAt !== null
})

await check('J8: watch patrol records fetch errors and watch port maps views', async () => {
  const s = createReminderStore(join(dir, 'watch-error.sqlite'))
  const { item } = s.watch.upsert({
    name: '错误页',
    url: 'https://example.com/error',
    intervalMinutes: 5,
    now: base,
  })
  const patrol = createWatchPatrol({
    store: s,
    intervalMs: 60_000,
    now: () => base,
    fetchPage: async () => {
      throw new Error('HTTP 503')
    },
    gateway: { listBindings: () => [{ externalUserId: 'ou_owner' }], enqueueOutbox: () => ({ id: 'x' }) },
  })
  const sent = await patrol.runOnce()
  const failed = s.watch.get(item.id)
  const port = createWatchPort(s)
  const view = port.list()[0]
  const removed = port.remove('错误页')
  const remaining = port.list().length
  s.close()
  return sent === 0
    && failed?.lastError === 'HTTP 503'
    && failed?.lastCheckedAt !== null
    && view?.name === '错误页'
    && view?.intervalMinutes === 5
    && removed === true
    && remaining === 0
})

watchStore.close()
todos.close()
store.close()
rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
