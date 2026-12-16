/**
 * 月度预算（S-Q）：参数校验、写入、前台端口与文案。
 *
 * 与账本同库同源：预算落 `ops.sqlite` 的 `finance_budgets`，周期是上海自然月
 * `YYYY-MM`，限额入口是「元」、落库是整数「分」。不接银行、不接支付渠道。
 *
 * 超支提醒不在这里推送：`budget-reminders.ts` 定时扫 `listExceededBudgets()`，
 * 走宿主既有 outbox 通道（`topic:'say'` + `dedupeKey`）。
 */

import { formatAmount, FinanceError, toCents } from './query.js'
import { todayInShanghai } from './time.js'
import type { FinanceStore, StoredBudget } from './store.js'

/** 分类与提醒端口 `finance_log` 保持同一上限。 */
export const MAX_BUDGET_CATEGORY = 32
/** 周期只到月：`2026-12`。 */
export const BUDGET_PERIOD_RE = /^\d{4}-\d{2}$/

const CONTROL = /[\u0000-\u001f\u007f]/
/** 年份粗校验：拒绝 1999 / 3000 这类明显打错的周期。 */
const MIN_YEAR = 2000
const MAX_YEAR = 2100

export interface BudgetRequest {
  category: string
  /** `YYYY-MM`（上海）。 */
  period: string
  limitCents: number
}

/** 前台/工具共用的视图：金额仍是整数「分」。 */
export interface BudgetView {
  id: string
  category: string
  period: string
  limitCents: number
  spentCents: number
  /** 当月已花严格大于限额。 */
  over: boolean
}

/** 前台能做的预算写入，仅此一项；端口缺失即能力不存在。 */
export interface BudgetPort {
  set(input: BudgetRequest): BudgetView
}

function protocol(message: string): never {
  throw new FinanceError('protocol', message)
}

function categoryArg(value: unknown): string {
  if (typeof value !== 'string') protocol('category 必须是字符串')
  const trimmed = value.trim()
  if (trimmed === '') protocol('category 不能为空')
  if (trimmed.length > MAX_BUDGET_CATEGORY) protocol(`category 不能超过 ${MAX_BUDGET_CATEGORY} 个字符`)
  if (CONTROL.test(trimmed)) protocol('category 不能包含控制字符')
  return trimmed
}

/** 缺省为本月（上海）；给了就必须是合法 `YYYY-MM`。 */
function periodArg(value: unknown, now: Date): string {
  if (value === undefined || value === null) return todayInShanghai(now).slice(0, 7)
  if (typeof value !== 'string') protocol('period 必须是 YYYY-MM')
  const raw = value.trim()
  if (!BUDGET_PERIOD_RE.test(raw)) protocol('period 必须是 YYYY-MM')
  const year = Number(raw.slice(0, 4))
  const month = Number(raw.slice(5, 7))
  if (month < 1 || month > 12) protocol('period 必须是合法月份（01..12）')
  if (year < MIN_YEAR || year > MAX_YEAR) protocol(`period 的年份必须在 ${MIN_YEAR}..${MAX_YEAR}`)
  return raw
}

/** `finance_budget` 参数：分类与金额必填，周期可选（默认为上海当前月）。 */
export function validateBudgetArgs(
  args: Record<string, unknown>,
  now: Date = new Date(),
): BudgetRequest {
  return {
    category: categoryArg(args.category),
    limitCents: toCents(args.amount),
    period: periodArg(args.period, now),
  }
}

export function setBudget(request: BudgetRequest, deps: { store: FinanceStore }): BudgetView {
  const budget = deps.store.upsertBudget(request)
  const spentCents = deps.store.spentInPeriod({ category: budget.category, period: budget.period })
  return {
    id: budget.id,
    category: budget.category,
    period: budget.period,
    limitCents: budget.limitCents,
    spentCents,
    over: spentCents > budget.limitCents,
  }
}

/** orchestrator 侧的 `BudgetPort` 结构一致，两边不互相 import 类型。 */
export function createBudgetPort(store: FinanceStore): BudgetPort {
  return {
    set(input) {
      return setBudget(input, { store })
    },
  }
}

/** 「已设置 2026-12 的「娱乐」预算 800.00 元，本月已花 0.00 元；超出时会提醒你。」 */
export function formatBudgetStatus(view: BudgetView): string {
  const base = `已设置 ${view.period} 的「${view.category}」预算 ${formatAmount(view.limitCents)} 元，`
    + `本月已花 ${formatAmount(view.spentCents)} 元；超出时会提醒你。`
  if (!view.over) return base
  return `${base}目前已超出 ${formatAmount(view.spentCents - view.limitCents)} 元，我会提醒你。`
}

/** 「预算提醒：「娱乐」2026-12 已花 900.00 元，超过预算 800.00 元。」 */
export function formatBudgetAlert(budget: StoredBudget, spentCents: number): string {
  return `预算提醒：「${budget.category}」${budget.period} 已花 ${formatAmount(spentCents)} 元，`
    + `超过预算 ${formatAmount(budget.limitCents)} 元。`
}
