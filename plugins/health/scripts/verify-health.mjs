/**
 * Hermetic acceptance for @dsh-wfxm/health (S-L — local health log).
 *
 * No device and no hospital API: records live in a temp SQLite database.
 * Covers the store/migration, per-kind validation, the closed summary window,
 * aggregation semantics, rendering, and the unapproved R1/R0 tool pair.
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
  HEALTH_TOOL_RISK,
  HealthError,
  addHealthRecord,
  createHealthStore,
  createHealthWaterPort,
  defaultHealthDbPath,
  formatRecordValue,
  formatRecordedAt,
  registerHealthTools,
  renderSummary,
  summarizeHealth,
  validateLogArgs,
  validateSummaryArgs,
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
const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-wfxm-health-'))
const dbPath = join(tempRoot, 'ops.sqlite')

function raises(code) {
  return (error) => error instanceof HealthError && error.code === code
}

function makeStore(path = dbPath) {
  return createHealthStore(path)
}

function makeTools(store) {
  const registered = []
  registerHealthTools({
    tools: { register(tool) { registered.push(tool) } },
  }, { store: () => store, now })
  return { tools: new Map(registered.map((tool) => [tool.name, tool])) }
}

let store = makeStore()

// -- store / migration -------------------------------------------------------------------

await check('store: a water record keeps its unit and survives reopen', () => {
  const created = addHealthRecord(validateLogArgs({ kind: 'water', value: 8, note: '上午' }, CLOCK), { store })
  assert.match(created.recordId, /^hlt_[0-9a-f]{20}$/)
  assert.equal(created.unit, '杯')
  assert.equal(created.recordedAt, CLOCK.toISOString())
  store.close()

  store = makeStore()
  const records = store.listRecords({
    startMs: Date.parse('2026-12-16T00:00:00+08:00'),
    endMs: Date.parse('2026-12-17T00:00:00+08:00'),
  })
  assert.equal(records.length, 1)
  assert.equal(records[0].value, 8)
  assert.equal(records[0].note, '上午')
  return true
})

await check('store: migration row is recorded for the health module', async () => {
  const { default: DatabaseConstructor } = await import('better-sqlite3')
  const db = new DatabaseConstructor(dbPath, { readonly: true })
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE module = ?').get('health')
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'health_records'").get()
  db.close()
  return row.version === 1 && table !== undefined
})

await check('store: default db path follows DSH_WFXM_DB then DSH_WFXM_DATA_DIR', () => {
  assert.equal(defaultHealthDbPath({ DSH_WFXM_DB: '/tmp/x.db' }), '/tmp/x.db')
  assert.equal(defaultHealthDbPath({ DSH_WFXM_DATA_DIR: '/srv/wfxm' }), '/srv/wfxm/ops.sqlite')
  assert.equal(defaultHealthDbPath({}), '/var/lib/dsh-wfxm/ops.sqlite')
  return true
})

// -- argument validation -----------------------------------------------------------------

await check('validate: water, weight, sleep and exercise stay inside sane bounds', () => {
  assert.equal(validateLogArgs({ kind: 'water', value: 8 }, CLOCK).unit, '杯')
  assert.equal(validateLogArgs({ kind: 'weight', value: 70.5 }, CLOCK).unit, 'kg')
  assert.equal(validateLogArgs({ kind: 'sleep', value: 7.5 }, CLOCK).unit, '小时')
  assert.equal(validateLogArgs({ kind: 'exercise', value: 30 }, CLOCK).unit, '分钟')
  assert.throws(() => validateLogArgs({ kind: 'water', value: 0.1 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'water', value: 31 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'weight', value: 5 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'weight', value: 401 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'sleep', value: 25 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'exercise', value: 1_441 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'steps', value: 100 }, CLOCK), raises('protocol'))
  assert.throws(() => validateLogArgs({ kind: 'water' }, CLOCK), raises('protocol'))
  return true
})

await check('validate: blood pressure needs both numbers and systolic above diastolic', () => {
  const parsed = validateLogArgs({ kind: 'blood_pressure', value: 120, diastolic: 80 }, CLOCK)
  assert.equal(parsed.secondValue, 80)
  assert.equal(parsed.unit, 'mmHg')
  assert.throws(() => validateLogArgs({ kind: 'blood_pressure', value: 120 }, CLOCK), raises('protocol'))
  assert.throws(
    () => validateLogArgs({ kind: 'blood_pressure', value: 80, diastolic: 120 }, CLOCK),
    raises('protocol'),
  )
  assert.throws(
    () => validateLogArgs({ kind: 'weight', value: 70, diastolic: 80 }, CLOCK),
    raises('protocol'),
  )
  return true
})

await check('validate: recordedAt needs an explicit offset', () => {
  assert.equal(
    validateLogArgs({ kind: 'water', value: 1, recordedAt: '2026-12-16T08:00:00+08:00' }, CLOCK).recordedAt,
    '2026-12-16T08:00:00+08:00',
  )
  assert.throws(
    () => validateLogArgs({ kind: 'water', value: 1, recordedAt: '2026-12-16 08:00' }, CLOCK),
    raises('protocol'),
  )
  return true
})

await check('validate: summary days is 1..31 with a default of 7', () => {
  assert.deepEqual(validateSummaryArgs({}), { days: 7 })
  assert.deepEqual(validateSummaryArgs({ days: 1 }), { days: 1 })
  assert.deepEqual(validateSummaryArgs({ days: 31 }), { days: 31 })
  assert.throws(() => validateSummaryArgs({ days: 0 }), raises('protocol'))
  assert.throws(() => validateSummaryArgs({ days: 32 }), raises('protocol'))
  assert.throws(() => validateSummaryArgs({ days: 1.5 }), raises('protocol'))
  assert.throws(() => validateSummaryArgs({ days: '7' }), raises('protocol'))
  return true
})

// -- summary -----------------------------------------------------------------------------

function makeSummaryStore() {
  const scoped = makeStore(join(tempRoot, 'summary.sqlite'))
  const rows = [
    { kind: 'water', value: 8, recordedAt: '2026-12-10T08:00:00+08:00' },
    { kind: 'water', value: 7, recordedAt: '2026-12-16T09:00:00+08:00' },
    { kind: 'weight', value: 71, recordedAt: '2026-12-11T07:00:00+08:00' },
    { kind: 'weight', value: 70.5, recordedAt: '2026-12-16T07:00:00+08:00' },
    { kind: 'blood_pressure', value: 120, diastolic: 80, recordedAt: '2026-12-15T07:00:00+08:00' },
    { kind: 'sleep', value: 7, recordedAt: '2026-12-15T23:00:00+08:00' },
    { kind: 'sleep', value: 8, recordedAt: '2026-12-16T06:00:00+08:00' },
    { kind: 'exercise', value: 30, recordedAt: '2026-12-14T18:00:00+08:00' },
    // 窗口外与未来各一条：都不应计入。
    { kind: 'water', value: 5, recordedAt: '2026-12-09T08:00:00+08:00' },
    { kind: 'water', value: 6, recordedAt: '2026-12-16T23:00:00+08:00' },
  ]
  for (const row of rows) addHealthRecord(validateLogArgs(row, CLOCK), { store: scoped })
  return scoped
}

await check('summary: 7-day window aggregates every kind and ignores outside/future rows', () => {
  const scoped = makeSummaryStore()
  const result = summarizeHealth(validateSummaryArgs({ days: 7 }), { store: scoped, now })
  assert.equal(result.from, '2026-12-10')
  assert.equal(result.to, '2026-12-16')
  assert.equal(result.records, 8)
  assert.equal(result.waterTotal, 15)
  assert.equal(result.waterCount, 2)
  assert.equal(result.weightLatest, '70.5 kg')
  assert.equal(result.weightChange, '-0.5 kg')
  assert.equal(result.bloodPressureLatest, '120/80 mmHg')
  assert.equal(result.sleepAverage, 7.5)
  assert.equal(result.sleepCount, 2)
  assert.equal(result.exerciseTotal, 30)
  assert.equal(result.exerciseCount, 1)
  scoped.close()
  return true
})

await check('summary: a single weight record reports no change instead of zero', () => {
  const scoped = makeStore(join(tempRoot, 'single-weight.sqlite'))
  addHealthRecord(validateLogArgs({ kind: 'weight', value: 70.5 }, CLOCK), { store: scoped })
  const result = summarizeHealth(validateSummaryArgs({ days: 1 }), { store: scoped, now })
  assert.equal(result.weightLatest, '70.5 kg')
  assert.equal(result.weightChange, '')
  scoped.close()
  return true
})

await check('summary: an empty window returns zeros and empty latest values', () => {
  const scoped = makeStore(join(tempRoot, 'empty.sqlite'))
  const result = summarizeHealth(validateSummaryArgs({}), { store: scoped, now })
  assert.equal(result.records, 0)
  assert.equal(result.waterTotal, 0)
  assert.equal(result.sleepAverage, 0)
  assert.equal(result.exerciseTotal, 0)
  assert.equal(result.weightLatest, '')
  assert.equal(result.weightChange, '')
  assert.equal(result.bloodPressureLatest, '')
  assert.match(renderSummary(result), /这段时间没有记录/)
  scoped.close()
  return true
})

// -- front-desk port (S-V) ---------------------------------------------------------------

await check('port: logWater writes one water record and echoes the occurrence time', () => {
  const scoped = makeStore(join(tempRoot, 'port.sqlite'))
  const port = createHealthWaterPort(scoped)
  const view = port.logWater({ cups: 8, occurredAt: '2026-12-16T10:00:00+08:00' })
  assert.match(view.recordId, /^hlt_[0-9a-f]{20}$/)
  assert.equal(view.cups, 8)
  assert.equal(view.occurredAt, '2026-12-16T10:00:00+08:00')
  const records = scoped.listRecords({
    startMs: Date.parse('2026-12-16T00:00:00+08:00'),
    endMs: Date.parse('2026-12-17T00:00:00+08:00'),
  })
  assert.equal(records.length, 1)
  assert.equal(records[0].kind, 'water')
  assert.equal(records[0].unit, '杯')
  assert.equal(records[0].note, '')
  scoped.close()
  return true
})

await check('port: cups outside 1..30 and offset-less times are rejected', () => {
  const scoped = makeStore(join(tempRoot, 'port-bad.sqlite'))
  const port = createHealthWaterPort(scoped)
  assert.throws(() => port.logWater({ cups: 0, occurredAt: '2026-12-16T10:00:00+08:00' }), raises('protocol'))
  assert.throws(() => port.logWater({ cups: 31, occurredAt: '2026-12-16T10:00:00+08:00' }), raises('protocol'))
  assert.throws(() => port.logWater({ cups: 1.5, occurredAt: '2026-12-16T10:00:00+08:00' }), raises('protocol'))
  assert.throws(() => port.logWater({ cups: 8, occurredAt: '2026-12-16 10:00' }), raises('protocol'))
  assert.equal(scoped.listRecords({ startMs: 0, endMs: Date.parse('2027-01-01T00:00:00Z') }).length, 0)
  scoped.close()
  return true
})

// -- tools -------------------------------------------------------------------------------

await check('tools: risk table is R1/R0 and both tools register', () => {
  assert.deepEqual(HEALTH_TOOL_RISK, { health_log: 'R1', health_summary: 'R0' })
  const { tools } = makeTools(store)
  return tools.get('health_log') !== undefined && tools.get('health_summary') !== undefined
})

await check('tools: health_log writes without approval and renders a Chinese kind label', async () => {
  const scoped = makeStore(join(tempRoot, 'tools.sqlite'))
  const { tools } = makeTools(scoped)
  const value = await tools.get('health_log').execute({
    kind: 'blood_pressure',
    value: 118,
    diastolic: 76,
    recordedAt: '2026-12-16T08:00:00+08:00',
  })
  assert.match(value.recordId, /^hlt_/)
  assert.equal(value.kind, 'blood_pressure')
  assert.equal(value.value, '118/76 mmHg')
  assert.equal(value.recordedAt, '2026-12-16 08:00')
  const text = tools.get('health_log').output.render({}, value)[0].text
  assert.match(text, /已记录血压：118\/76 mmHg/)
  scoped.close()
  return true
})

await check('tools: health_summary is read-only and renders totals with a boundary note', async () => {
  const scoped = makeStore(join(tempRoot, 'summary-tool.sqlite'))
  addHealthRecord(validateLogArgs({ kind: 'water', value: 8 }, CLOCK), { store: scoped })
  addHealthRecord(validateLogArgs({ kind: 'sleep', value: 7 }, CLOCK), { store: scoped })
  const { tools } = makeTools(scoped)
  const value = await tools.get('health_summary').execute({ days: 1 })
  assert.equal(value.records, 2)
  assert.equal(value.waterTotal, 8)
  assert.equal(value.sleepAverage, 7)
  const text = tools.get('health_summary').output.render({}, value)[0].text
  assert.match(text, /饮水：8 杯/)
  assert.match(text, /睡眠：平均 7 小时/)
  assert.match(text, /不构成医疗建议/)
  assert.equal(scoped.listRecords({ startMs: 0, endMs: Date.parse('2027-01-01T00:00:00Z') }).length, 2)
  scoped.close()
  return true
})

await check('tools: registration fails closed without a tools registry', () => {
  assert.throws(() => registerHealthTools({}), /ctx\.tools is missing/)
  return true
})

await check('format: values and timestamps render on the Shanghai clock', () => {
  assert.equal(formatRecordValue({ kind: 'weight', value: 70.5, secondValue: null, unit: 'kg' }), '70.5 kg')
  assert.equal(
    formatRecordValue({ kind: 'blood_pressure', value: 120, secondValue: 80, unit: 'mmHg' }),
    '120/80 mmHg',
  )
  assert.equal(formatRecordedAt(Date.parse('2026-12-16T01:30:00Z')), '2026-12-16 09:30')
  return true
})

console.log(`\n${pass} passed, ${fail} failed`)
store.close()
rmSync(tempRoot, { recursive: true, force: true })
if (fail > 0) process.exitCode = 1
