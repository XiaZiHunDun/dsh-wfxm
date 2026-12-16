/**
 * S-R 条件提醒的纯函数判定（docs/34 §四 `reminder.conditional.calendar`）。
 *
 * 规则只有一条：**只顺延一次**。到点时若日历正忙，把这条提醒挪到创建时约定的
 * `fallbackAt`；顺延之后不再看日历，也不会有第二个顺延时刻。
 *
 * 与宿主解耦（`isBusy` 由调用方注入），字段缺失/时间算错一律返回 `null` —— 按原
 * 时刻正常提醒，不因为条件说不清就丢掉一条提醒。
 */

import type { Reminder } from './store.js'

/**
 * 该不该把这条到点提醒顺延。
 *
 * @param nowMs 本次点火的时刻（毫秒）
 * @param isBusy 该时刻是否日历正忙（宿主注入，缺失时传 `() => false`）
 * @returns 需要顺延时的 `fallbackAt`；否则 `null`
 */
export function deferFallback(
  item: Reminder,
  nowMs: number,
  isBusy: (ms: number) => boolean,
): string | null {
  if (item.conditionKind !== 'calendar-busy') return null
  if (item.fallbackUsed) return null
  if (item.fallbackAt === null) return null
  const fallbackMs = Date.parse(item.fallbackAt)
  // 已经过去（或解析失败）的顺延时刻照发原提醒，不写一个立刻到期的时刻。
  if (Number.isNaN(fallbackMs) || fallbackMs <= nowMs) return null
  return isBusy(nowMs) ? item.fallbackAt : null
}
