/**
 * 账目查询与写入（S-L）：参数校验、窗口读取、分类/周/日汇总、渲染。
 *
 * 金额入口是「元」，落库统一换算成整数「分」；窗口按上海自然日闭区间，
 * 即 `from` 00:00 起、`to` 次日 00:00 止。
 */

import { formatShanghai, shanghaiDate, shanghaiMidnight, todayInShanghai } from './time.js'
import type { FinanceKind, FinanceStore, StoredFinanceEntry } from './store.js'

export const MAX_AMOUNT_CENTS = 1_000_000_000
export const MAX_CATEGORY = 32
export const MAX_MERCHANT = 100
export const MAX_NOTE = 500
export const MAX_REPORT_DAYS = 366
export const DEFAULT_CATEGORY = '其他'
export const DEFAULT_INCOME_CATEGORY = '收入'

const DAY_MS = 86_400_000
const CONTROL = /[\u0000-\u001f\u007f]/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const CURRENCY_RE = /^[A-Z]{3}$/
/** 必须带显式偏移：日期、裸时间、只有 `+0800` 都不接受。 */
const OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

export type FinanceErrorCode = 'protocol' | 'finance-store'

export class FinanceError extends Error {
  readonly code: FinanceErrorCode

  constructor(code: FinanceErrorCode, message: string) {
    super(message)
    this.name = 'FinanceError'
    this.code = code
  }
}

export interface FinanceLogRequest {
  kind: FinanceKind
  amountCents: number
  currency: string
  category: string
  merchant?: string
  note?: string
  occurredAt: string
}

export type FinanceGroupBy = 'category' | 'week' | 'day'

export interface FinanceReportRequest {
  from: string
  to: string
  groupBy: FinanceGroupBy
  category?: string
}

export interface FinanceGroupRow {
  key: string
  totalCents: number
  count: number
}

export interface FinanceReportResult {
  from: string
  to: string
  groupBy: FinanceGroupBy
  category: string
  totalCents: number
  count: number
  groups: FinanceGroupRow[]
}

function protocol(message: string): never {
  throw new FinanceError('protocol', message)
}

export function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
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

function isoDateArg(value: unknown, field: string): string {
  const raw = text(value, field, 10)
  if (!isIsoDate(raw)) protocol(`${field} 必须是 YYYY-MM-DD`)
  return raw
}

function enumArg<T extends string>(value: unknown, field: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    protocol(`${field} 只能是 ${allowed.join(' / ')}`)
  }
  return value as T
}

/** 「元」→ 整数「分」；超过两位小数直接拒绝，避免悄悄抹零。 */
export function toCents(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) protocol('amount 必须是数字（单位：元）')
  const cents = Math.round(amount * 100)
  if (Math.abs(amount * 100 - cents) > 1e-6) protocol('amount 最多保留两位小数')
  if (cents <= 0) protocol('amount 必须大于 0')
  if (cents > MAX_AMOUNT_CENTS) protocol(`amount 不能超过 ${MAX_AMOUNT_CENTS / 100} 元`)
  return cents
}

/** `finance_log` 参数：金额必填；支出必须有分类，收入缺省归「收入」。 */
export function validateLogArgs(args: Record<string, unknown>, now: Date = new Date()): FinanceLogRequest {
  const kind = enumArg<FinanceKind>(args.kind, 'kind', ['expense', 'income'], 'expense')
  const amountCents = toCents(args.amount)
  const currency = ((): string => {
    if (args.currency === undefined || args.currency === null) return 'CNY'
    const raw = text(args.currency, 'currency', 3).toUpperCase()
    if (!CURRENCY_RE.test(raw)) protocol('currency 必须是三位字母代码（例如 CNY）')
    return raw
  })()
  const rawCategory = optionalText(args.category, 'category', MAX_CATEGORY)
  if (kind === 'expense' && rawCategory === undefined) protocol('支出需要 category（例如 餐饮 / 交通）')
  const category = rawCategory ?? (kind === 'income' ? DEFAULT_INCOME_CATEGORY : DEFAULT_CATEGORY)
  const merchant = optionalText(args.merchant, 'merchant', MAX_MERCHANT)
  const note = optionalText(args.note, 'note', MAX_NOTE)
  const occurredAt = ((): string => {
    if (args.occurredAt === undefined || args.occurredAt === null) return now.toISOString()
    const raw = text(args.occurredAt, 'occurredAt', 64)
    if (!isOffsetDateTime(raw)) {
      protocol('occurredAt 必须是带时区偏移的 ISO8601 时间（例如 2026-12-16T12:30:00+08:00）')
    }
    return raw
  })()
  return {
    kind,
    amountCents,
    currency,
    category,
    occurredAt,
    ...merchant === undefined ? {} : { merchant },
    ...note === undefined ? {} : { note },
  }
}

/** `finance_report` 参数：闭区间日期，默认本月 1 号至今天，跨度不超过 366 天。 */
export function validateReportArgs(
  args: Record<string, unknown>,
  now: Date = new Date(),
): FinanceReportRequest {
  const today = todayInShanghai(now)
  const from = args.from === undefined || args.from === null
    ? `${today.slice(0, 7)}-01`
    : isoDateArg(args.from, 'from')
  const to = args.to === undefined || args.to === null ? today : isoDateArg(args.to, 'to')
  const groupBy = enumArg<FinanceGroupBy>(args.groupBy, 'groupBy', ['category', 'week', 'day'], 'category')
  const category = optionalText(args.category, 'category', MAX_CATEGORY)
  const startMs = shanghaiMidnight(from)
  const endMs = shanghaiMidnight(to)
  if (endMs < startMs) protocol('to 不能早于 from')
  if (endMs - startMs > MAX_REPORT_DAYS * DAY_MS) protocol(`统计跨度不能超过 ${MAX_REPORT_DAYS} 天`)
  return { from, to, groupBy, ...category === undefined ? {} : { category } }
}

export function addEntry(request: FinanceLogRequest, deps: { store: FinanceStore }): StoredFinanceEntry {
  return deps.store.addEntry(request)
}

/** ISO 8601 周键（`2026-W51`），按上海自然日计算。 */
export function isoWeekKey(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const utc = Date.UTC(year, month - 1, day)
  // 周一 = 0 … 周日 = 6，再退到本周四所在的 ISO 年。
  const weekday = (new Date(utc).getUTCDay() + 6) % 7
  const thursday = utc + (3 - weekday) * DAY_MS
  const isoYear = new Date(thursday).getUTCFullYear()
  const jan4 = Date.UTC(isoYear, 0, 4)
  const jan4Weekday = (new Date(jan4).getUTCDay() + 6) % 7
  const week1Monday = jan4 - jan4Weekday * DAY_MS
  const week = Math.round((thursday - week1Monday) / (7 * DAY_MS)) + 1
  return `${isoYear}-W${String(week).padStart(2, '0')}`
}

function groupKeyOf(entry: StoredFinanceEntry, groupBy: FinanceGroupBy): string {
  if (groupBy === 'category') return entry.category
  const date = shanghaiDate(entry.occurredMs)
  return groupBy === 'day' ? date : isoWeekKey(date)
}

/** 窗口内账目汇总；`groups` 按 key 升序（日期分组即时间顺序）。 */
export function buildReport(
  request: FinanceReportRequest,
  deps: { store: FinanceStore },
): FinanceReportResult {
  const startMs = shanghaiMidnight(request.from)
  const endMs = shanghaiMidnight(request.to) + DAY_MS
  const entries = deps.store.listEntries({
    startMs,
    endMs,
    ...request.category === undefined ? {} : { category: request.category },
  })
  const grouped = new Map<string, { totalCents: number; count: number }>()
  let totalCents = 0
  for (const entry of entries) {
    const key = groupKeyOf(entry, request.groupBy)
    const current = grouped.get(key) ?? { totalCents: 0, count: 0 }
    current.totalCents += entry.amountCents
    current.count += 1
    grouped.set(key, current)
    totalCents += entry.amountCents
  }
  return {
    from: request.from,
    to: request.to,
    groupBy: request.groupBy,
    category: request.category ?? '',
    totalCents,
    count: entries.length,
    groups: [...grouped.entries()]
      .map(([key, value]) => ({ key, totalCents: value.totalCents, count: value.count }))
      // 按 key 的码位排序：分类稳定、日期分组仍保持时间顺序。
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)),
  }
}

/** `35.00`。 */
export function formatAmount(cents: number): string {
  return (cents / 100).toFixed(2)
}

/** `2026-12-16 12:30`；非法毫秒返回空串。 */
export function formatOccurredAt(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  return formatShanghai(new Date(ms))
}
