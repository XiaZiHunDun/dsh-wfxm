/**
 * 健康记录的参数校验与窗口汇总（S-L）。
 *
 * 只做「记录 + 汇总」：不诊断、不给医疗结论；汇总只按类型求合计/均值/
 * 最新值，窗口按上海自然日、含今天。
 */

import { formatShanghai, shanghaiMidnight, todayInShanghai } from './time.js'
import type { HealthKind, HealthStore, StoredHealthRecord } from './store.js'

export const MAX_NOTE = 500
export const MAX_SUMMARY_DAYS = 31
export const DEFAULT_SUMMARY_DAYS = 7
/** 单次饮水的杯数上限：防止把「一天总量」当成一条记录。 */
export const MAX_WATER_CUPS = 30
export const MIN_WEIGHT_KG = 20
export const MAX_WEIGHT_KG = 400

const DAY_MS = 86_400_000
const CONTROL = /[\u0000-\u001f\u007f]/
const OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

export const UNIT_BY_KIND: Record<HealthKind, string> = {
  water: '杯',
  weight: 'kg',
  blood_pressure: 'mmHg',
  sleep: '小时',
  exercise: '分钟',
}

export const KIND_LABEL: Record<HealthKind, string> = {
  water: '饮水',
  weight: '体重',
  blood_pressure: '血压',
  sleep: '睡眠',
  exercise: '运动',
}

/** 类型的中文名；未知值原样返回。 */
export function healthKindLabel(kind: string): string {
  return (KIND_LABEL as Record<string, string | undefined>)[kind] ?? kind
}

export type HealthErrorCode = 'protocol' | 'health-store'

export class HealthError extends Error {
  readonly code: HealthErrorCode

  constructor(code: HealthErrorCode, message: string) {
    super(message)
    this.name = 'HealthError'
    this.code = code
  }
}

export interface HealthLogRequest {
  kind: HealthKind
  value: number
  secondValue?: number
  unit: string
  note?: string
  recordedAt: string
}

export interface HealthSummaryRequest {
  days: number
}

export interface HealthSummaryResult {
  from: string
  to: string
  days: number
  waterTotal: number
  waterCount: number
  weightLatest: string
  weightChange: string
  bloodPressureLatest: string
  sleepAverage: number
  sleepCount: number
  exerciseTotal: number
  exerciseCount: number
  records: number
}

function protocol(message: string): never {
  throw new HealthError('protocol', message)
}

export function isOffsetDateTime(value: string): boolean {
  return OFFSET_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value))
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') protocol(`${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') protocol(`${field} 不能为空`)
  if (trimmed.length > max) protocol(`${field} 不能超过 ${max} 个字符`)
  if (CONTROL.test(trimmed)) protocol(`${field} 不能包含控制字符`)
  return trimmed
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  return text(value, field, max)
}

function numberIn(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) protocol(`${field} 必须是数字`)
  if (value < min || value > max) protocol(`${field} 必须在 ${min}..${max} 之间`)
  return value
}

function enumArg<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    protocol(`${field} 只能是 ${allowed.join(' / ')}`)
  }
  return value as T
}

const KINDS = ['water', 'weight', 'blood_pressure', 'sleep', 'exercise'] as const

/** `health_log` 参数：类型必填；血压必须同时给舒张压，其余类型不接受第二个值。 */
export function validateLogArgs(args: Record<string, unknown>, now: Date = new Date()): HealthLogRequest {
  const kind = enumArg<HealthKind>(args.kind, 'kind', KINDS)
  const value = numberIn(args.value, 'value', 0.1, 100_000)
  let secondValue: number | undefined
  if (kind === 'water') {
    numberIn(value, 'value', 0.5, MAX_WATER_CUPS)
  } else if (kind === 'weight') {
    numberIn(value, 'value', MIN_WEIGHT_KG, MAX_WEIGHT_KG)
  } else if (kind === 'blood_pressure') {
    numberIn(value, 'value', 50, 300)
    secondValue = numberIn(args.diastolic, 'diastolic', 30, 200)
    if (secondValue >= value) protocol('diastolic 必须小于血压的高压值')
  } else if (kind === 'sleep') {
    numberIn(value, 'value', 0.1, 24)
  } else {
    numberIn(value, 'value', 1, 1_440)
  }
  if (kind !== 'blood_pressure' && args.diastolic !== undefined && args.diastolic !== null) {
    protocol('diastolic 只用于 blood_pressure')
  }
  const note = optionalText(args.note, 'note', MAX_NOTE)
  const recordedAt = ((): string => {
    if (args.recordedAt === undefined || args.recordedAt === null) return now.toISOString()
    const raw = text(args.recordedAt, 'recordedAt', 64)
    if (!isOffsetDateTime(raw)) {
      protocol('recordedAt 必须是带时区偏移的 ISO8601 时间（例如 2026-12-16T08:00:00+08:00）')
    }
    return raw
  })()
  return {
    kind,
    value,
    unit: UNIT_BY_KIND[kind],
    recordedAt,
    ...secondValue === undefined ? {} : { secondValue },
    ...note === undefined ? {} : { note },
  }
}

/** `health_summary` 参数：days 1..31，默认 7。 */
export function validateSummaryArgs(args: Record<string, unknown>): HealthSummaryRequest {
  if (args.days === undefined || args.days === null) return { days: DEFAULT_SUMMARY_DAYS }
  if (typeof args.days !== 'number' || !Number.isInteger(args.days)
    || args.days < 1 || args.days > MAX_SUMMARY_DAYS) {
    protocol(`days 必须是 1..${MAX_SUMMARY_DAYS} 的整数`)
  }
  return { days: args.days }
}

export function addHealthRecord(
  request: HealthLogRequest,
  deps: { store: HealthStore },
): StoredHealthRecord {
  return deps.store.addRecord(request)
}

function trimNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10)
}

/** `120/80 mmHg`、`70.5 kg`、`8 杯`…… */
export function formatRecordValue(
  record: Pick<StoredHealthRecord, 'kind' | 'value' | 'secondValue' | 'unit'>,
): string {
  if (record.kind === 'blood_pressure') {
    const diastolic = record.secondValue === null ? '' : `/${trimNumber(record.secondValue)}`
    return `${trimNumber(record.value)}${diastolic} ${record.unit}`
  }
  return `${trimNumber(record.value)} ${record.unit}`
}

/** 窗口内按类型聚合；没有任何记录时返回 0 与空串，不编造数值。 */
export function summarizeHealth(
  request: HealthSummaryRequest,
  deps: { store: HealthStore; now?: () => Date },
): HealthSummaryResult {
  const now = deps.now?.() ?? new Date()
  const nowMs = now.getTime()
  const to = todayInShanghai(now)
  const from = todayInShanghai(new Date(nowMs - (request.days - 1) * DAY_MS))
  const records = deps.store.listRecords({ startMs: shanghaiMidnight(from), endMs: nowMs + 1 })

  let waterTotal = 0
  let waterCount = 0
  let sleepTotal = 0
  let sleepCount = 0
  let exerciseTotal = 0
  let exerciseCount = 0
  const weights: StoredHealthRecord[] = []
  let bloodPressure: StoredHealthRecord | null = null

  for (const record of records) {
    if (record.kind === 'water') {
      waterTotal += record.value
      waterCount += 1
    } else if (record.kind === 'sleep') {
      sleepTotal += record.value
      sleepCount += 1
    } else if (record.kind === 'exercise') {
      exerciseTotal += record.value
      exerciseCount += 1
    } else if (record.kind === 'weight') {
      weights.push(record)
    } else {
      bloodPressure = record
    }
  }

  const latestWeight = weights.length === 0 ? null : weights[weights.length - 1]
  const earliestWeight = weights.length === 0 ? null : weights[0]
  const weightChange = latestWeight === null || earliestWeight === null || weights.length < 2
    ? ''
    : `${latestWeight.value - earliestWeight.value > 0 ? '+' : ''}${(latestWeight.value - earliestWeight.value).toFixed(1)} ${UNIT_BY_KIND.weight}`

  return {
    from,
    to,
    days: request.days,
    waterTotal: Math.round(waterTotal * 10) / 10,
    waterCount,
    weightLatest: latestWeight === null ? '' : formatRecordValue(latestWeight),
    weightChange,
    bloodPressureLatest: bloodPressure === null ? '' : formatRecordValue(bloodPressure),
    sleepAverage: sleepCount === 0 ? 0 : Math.round((sleepTotal / sleepCount) * 10) / 10,
    sleepCount,
    exerciseTotal: Math.round(exerciseTotal * 10) / 10,
    exerciseCount,
    records: records.length,
  }
}

/** `2026-12-16 08:00`；非法毫秒返回空串。 */
export function formatRecordedAt(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  return formatShanghai(new Date(ms))
}

export function renderSummary(result: HealthSummaryResult): string {
  const header = `健康：${result.from} ~ ${result.to}（${result.days} 天，共 ${result.records} 条记录）`
  if (result.records === 0) return `${header}\n这段时间没有记录`
  const lines = [
    `饮水：${trimNumber(result.waterTotal)} 杯（${result.waterCount} 次）`,
    result.weightLatest === ''
      ? '体重：暂无记录'
      : `体重：${result.weightLatest}${result.weightChange === '' ? '' : `（窗口内变化 ${result.weightChange}）`}`,
    result.bloodPressureLatest === '' ? '血压：暂无记录' : `血压：${result.bloodPressureLatest}`,
    `睡眠：平均 ${trimNumber(result.sleepAverage)} 小时（${result.sleepCount} 次）`,
    `运动：${trimNumber(result.exerciseTotal)} 分钟（${result.exerciseCount} 次）`,
  ]
  return `${header}\n${lines.join('\n')}\n以上只是记录汇总，不构成医疗建议。`
}
