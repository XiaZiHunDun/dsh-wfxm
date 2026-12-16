/**
 * 超支提醒（Slice S-Q）：定时扫描 `finance_budgets`，把已超支的预算推给 owner。
 *
 * 复用现有出站通道（`topic: 'say'` + `dedupeKey`），不新建通知设施。
 * 去重有两层：
 *   1. 库字段 `alerted_at`：成功入队后标记，进程重启不会重发；
 *   2. outbox `dedupeKey=finance-budget:<budgetId>`：极端情况下也压成一条。
 *
 * 没有 live owner binding 时不标记，下一轮再试（不静默丢弃提醒）；
 * 入队失败同样只 warn、不标记，下一轮重试。
 */

import { formatBudgetAlert } from './budgets.js'
import type { FinanceStore } from './store.js'

export const DEFAULT_BUDGET_INTERVAL_MS = 3_600_000

export interface BudgetReminderBinding {
  externalUserId: string
}

export interface BudgetReminderGateway {
  listBindings(): BudgetReminderBinding[]
  enqueueOutbox(input: {
    topic: 'say'
    payload: { text: string; openId: string }
    dedupeKey: string
  }): { id: string }
}

export interface BudgetReminderLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface BudgetReminderPatrolOptions {
  store: FinanceStore
  gateway: BudgetReminderGateway
  /** 扫描间隔；`<=0` 表示关闭。 */
  intervalMs?: number
  now?: () => Date
  logger?: BudgetReminderLogger
}

export interface BudgetReminderPatrol {
  /** 立即扫描一轮，返回成功入队条数。 */
  runOnce(): number
  start(): void
  stop(): void
}

export function createBudgetReminderPatrol(
  options: BudgetReminderPatrolOptions,
): BudgetReminderPatrol {
  const raw = options.intervalMs ?? DEFAULT_BUDGET_INTERVAL_MS
  const intervalMs = Number.isFinite(raw) ? raw : DEFAULT_BUDGET_INTERVAL_MS
  const enabled = intervalMs > 0
  const now = options.now ?? (() => new Date())
  const logger = options.logger
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  function scan(): number {
    if (!enabled) return 0
    const exceeded = options.store.listExceededBudgets()
    if (exceeded.length === 0) return 0

    const openId = options.gateway.listBindings().at(-1)?.externalUserId
    if (openId === undefined || openId === '') {
      logger?.warn?.('预算提醒跳过：没有 live owner binding')
      return 0
    }

    const stamp = now().toISOString()
    let sent = 0
    for (const { budget, spentCents } of exceeded) {
      try {
        const item = options.gateway.enqueueOutbox({
          topic: 'say',
          payload: { text: formatBudgetAlert(budget, spentCents), openId },
          dedupeKey: `finance-budget:${budget.id}`,
        })
        options.store.markBudgetAlerted(budget.id, stamp)
        sent += 1
        logger?.info?.(`budget reminder queued: ${budget.id} (outbox=${item.id})`)
      } catch (error) {
        logger?.warn?.(
          `budget reminder failed for ${budget.id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return sent
  }

  return {
    runOnce() {
      if (running) return 0
      running = true
      try {
        return scan()
      } catch (error) {
        logger?.warn?.(
          `budget reminder scan failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return 0
      } finally {
        running = false
      }
    },

    start() {
      if (!enabled || timer !== null) return
      this.runOnce()
      timer = setInterval(() => {
        this.runOnce()
      }, intervalMs)
      timer.unref?.()
    },

    stop() {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
  }
}
