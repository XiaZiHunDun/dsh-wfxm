/**
 * 邮件规则巡检（Slice S-X）。
 *
 * 照 `plugins/finance/src/budget-reminders.ts` 的形态：定时跑一轮、复用现有出站
 * 通道（`topic: 'say'` + `dedupeKey`）、没有 live owner binding 就整轮跳过。
 *
 * 三条边界：
 *   1. **只问不写**：命中只入队一条询问（带 hitId），不建待办；owner 回
 *      「确认 <hitId>」才由前台建高优先级待办。
 *   2. **窗口有限**：只扫最近 24 小时、最多 10 封；匹配逻辑在注入的 `search`
 *      里（中文不依赖 IMAP 服务端搜索）。
 *   3. **失败不记**：搜索抛错只 warn、不 `recordHit`，下一轮重试；入队失败同样
 *      只 warn（hit 已登记，下一轮不会重复问）。
 */

import type { MailRuleStore, StoredMailHit } from './rule-store.js'

export const DEFAULT_MAIL_RULE_INTERVAL_MS = 900_000
/** 只看最近 24 小时：规则是「新邮件提醒」，不是历史归档。 */
export const MAIL_RULE_WINDOW_HOURS = 24
/** 单条规则单轮最多读 10 封正文，避免一次巡检把邮箱翻个底朝天。 */
export const MAIL_RULE_SCAN_LIMIT = 10

/** 搜索实现由 serve 注入；巡检不关心怎么匹配。 */
export type MailRuleSearch = (input: {
  keyword: string
  hours: number
  limit: number
}) => Promise<Array<{ uid: number; subject: string; from: string }>>

export interface MailRuleBinding {
  externalUserId: string
}

export interface MailRuleGateway {
  listBindings(): MailRuleBinding[]
  enqueueOutbox(input: {
    topic: 'say'
    payload: { text: string; openId: string }
    dedupeKey: string
  }): { id: string }
}

export interface MailRuleLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface MailRulePatrolOptions {
  store: MailRuleStore
  search: MailRuleSearch
  gateway: MailRuleGateway
  /** 巡检间隔；`<=0` 表示关闭。 */
  intervalMs?: number
  logger?: MailRuleLogger
}

export interface MailRulePatrol {
  /** 立即巡检一轮，返回成功入队条数。 */
  runOnce(): Promise<number>
  start(): void
  stop(): void
}

/** 询问文案（导出便于测试）：必须带上 hitId，确认闭环只认这个 ID。 */
export function formatRuleHitAsk(hit: Pick<StoredMailHit, 'id' | 'subject'> & { keyword: string }): string {
  return `邮件「${hit.subject}」提到「${hit.keyword}」，要加一个高优先级待办吗？`
    + `回复「确认 ${hit.id}」或「忽略 ${hit.id}」。`
}

export function createMailRulePatrol(options: MailRulePatrolOptions): MailRulePatrol {
  const raw = options.intervalMs ?? DEFAULT_MAIL_RULE_INTERVAL_MS
  const intervalMs = Number.isFinite(raw) ? raw : DEFAULT_MAIL_RULE_INTERVAL_MS
  const enabled = intervalMs > 0
  const logger = options.logger
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  async function scan(): Promise<number> {
    if (!enabled) return 0
    const rules = options.store.listEnabledRules()
    if (rules.length === 0) return 0

    const openId = options.gateway.listBindings().at(-1)?.externalUserId
    if (openId === undefined || openId === '') {
      logger?.warn?.('邮件规则巡检跳过：没有 live owner binding')
      return 0
    }

    let sent = 0
    for (const rule of rules) {
      let found: Array<{ uid: number; subject: string; from: string }>
      try {
        found = await options.search({
          keyword: rule.keyword,
          hours: MAIL_RULE_WINDOW_HOURS,
          limit: MAIL_RULE_SCAN_LIMIT,
        })
      } catch (error) {
        // 搜索失败不登记命中：下一轮重试，不把「没读到」记成「没有」。
        logger?.warn?.(
          `邮件规则搜索失败（${rule.keyword}）：${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }

      for (const message of found) {
        const hit = options.store.recordHit({
          ruleId: rule.id,
          uid: message.uid,
          subject: message.subject,
          from: message.from,
        })
        // 已经问过（或问过之后被确认/忽略）：不重复打扰。
        if (hit === null) continue
        try {
          const item = options.gateway.enqueueOutbox({
            topic: 'say',
            payload: { text: formatRuleHitAsk({ ...hit, keyword: rule.keyword }), openId },
            dedupeKey: `mail-rule:${hit.id}`,
          })
          sent += 1
          logger?.info?.(`mail rule hit queued: ${hit.id} (outbox=${item.id})`)
        } catch (error) {
          logger?.warn?.(
            `邮件规则入队失败 ${hit.id}：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    return sent
  }

  return {
    async runOnce() {
      if (running) return 0
      running = true
      try {
        return await scan()
      } catch (error) {
        logger?.warn?.(
          `邮件规则巡检失败：${error instanceof Error ? error.message : String(error)}`,
        )
        return 0
      } finally {
        running = false
      }
    },

    start() {
      if (!enabled || timer !== null) return
      void this.runOnce()
      timer = setInterval(() => {
        void this.runOnce()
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
