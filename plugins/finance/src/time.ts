/**
 * 上海墙钟时间的小工具（S-L）。
 *
 * 账目窗口按 `Asia/Shanghai` 的自然日切分；运行主机可能是 UTC，
 * 因此不再依赖本机时区。
 */

export const FINANCE_TIME_ZONE = 'Asia/Shanghai'

/** 上海没有夏令时，固定 +08:00。 */
const SHANGHAI_OFFSET = '+08:00'

const DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: FINANCE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const DATE_TIME_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: FINANCE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** `2026-12-16`（上海）。 */
export function todayInShanghai(now: Date = new Date()): string {
  const parts = DATE_FORMAT.formatToParts(now)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** epoch 毫秒 → `YYYY-MM-DD`（上海）。 */
export function shanghaiDate(ms: number): string {
  return todayInShanghai(new Date(ms))
}

/** `YYYY-MM-DD` → 该日 00:00（上海）的 epoch 毫秒。 */
export function shanghaiMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00${SHANGHAI_OFFSET}`)
}

/** `2026-12-16 09:30`（上海）。 */
export function formatShanghai(when: Date): string {
  const parts = DATE_TIME_FORMAT.formatToParts(when)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}
