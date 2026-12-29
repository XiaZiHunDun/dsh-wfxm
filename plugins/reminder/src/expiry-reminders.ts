/**
 * J11 到期提醒巡逻：定时扫描 `expiry_items`，在到期前 `leadDays` 天（或已过期未提醒）
 * 推一条通知给 owner。复用 `topic: 'say'` + outbox `dedupeKey`，不新建通知设施。
 *
 * 去重：`alerted_for` 记录已提醒的 `dueDate`，同一到期周期只推一次；续期完成后
 * `dueDate` 前移且 `alerted_for` 清空，下一周期重新提醒。没有 live owner binding
 * 或入队失败时不标记，下一轮再试（不静默丢弃）。
 */
import type { ExpiryItem, ReminderStore } from './store.js'

export const DEFAULT_EXPIRY_INTERVAL_MS = 3_600_000

export interface ExpiryReminderBinding {
  externalUserId: string
}

export interface ExpiryReminderGateway {
  listBindings(): ExpiryReminderBinding[]
  enqueueOutbox(input: {
    topic: 'say'
    payload: { text: string; openId: string }
    dedupeKey: string
  }): { id: string }
}

export interface ExpiryReminderLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface ExpiryReminderPatrolOptions {
  store: ReminderStore
  gateway: ExpiryReminderGateway
  intervalMs?: number
  now?: () => Date
  logger?: ExpiryReminderLogger
}

export interface ExpiryReminderPatrol {
  runOnce(): number
  start(): void
  stop(): void
}

const KIND_LABEL: Record<ExpiryItem['kind'], string> = {
  bill: '账单',
  subscription: '订阅',
  document: '证件',
  renewal: '续费',
  other: '事项',
}

const REPEAT_LABEL: Record<ExpiryItem['repeat'], string> = {
  none: '一次性',
  monthly: '每月',
  quarterly: '每季度',
  yearly: '每年',
}

export function formatExpiryReminder(item: ExpiryItem, today: string): string {
  const prefix = `到期提醒：${KIND_LABEL[item.kind]}「${item.name}」`
  const repeat = item.repeat === 'none' ? '' : `（${REPEAT_LABEL[item.repeat]}）`
  if (item.dueDate < today) {
    return `${prefix}已于 ${item.dueDate} 到期${repeat}，请确认是否已续期。`
  }
  if (item.dueDate === today) {
    return `${prefix}今天（${item.dueDate}）到期${repeat}，请确认是否已续期。`
  }
  return `${prefix}将于 ${item.dueDate} 到期${repeat}，已按提前 ${item.leadDays} 天提醒。`
}

export function createExpiryReminderPatrol(
  options: ExpiryReminderPatrolOptions,
): ExpiryReminderPatrol {
  const raw = options.intervalMs ?? DEFAULT_EXPIRY_INTERVAL_MS
  const intervalMs = Number.isFinite(raw) ? raw : DEFAULT_EXPIRY_INTERVAL_MS
  const enabled = intervalMs > 0
  const now = options.now ?? (() => new Date())
  const logger = options.logger
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  function scan(): number {
    if (!enabled) return 0
    const at = now()
    const due = options.store.expiry.listDue(at)
    if (due.length === 0) return 0
    const openId = options.gateway.listBindings().at(-1)?.externalUserId
    if (openId === undefined || openId === '') {
      logger?.warn?.('到期提醒跳过：没有 live owner binding')
      return 0
    }
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
    let sent = 0
    for (const item of due) {
      try {
        const queued = options.gateway.enqueueOutbox({
          topic: 'say',
          payload: { text: formatExpiryReminder(item, today), openId },
          dedupeKey: `expiry:${item.id}:${item.dueDate}`,
        })
        options.store.expiry.markAlerted(item.id, item.dueDate, at)
        sent += 1
        logger?.info?.(`expiry reminder queued: ${item.id} (outbox=${queued.id})`)
      } catch (error) {
        logger?.warn?.(
          `expiry reminder failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`,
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
          `expiry reminder scan failed: ${error instanceof Error ? error.message : String(error)}`,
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
