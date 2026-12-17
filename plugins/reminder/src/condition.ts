/**
 * 条件提醒的纯函数判定（docs/34 §四 `reminder.conditional.calendar` /
 * `reminder.conditional.weather`）。
 *
 * 日历条件只有一条规则：**只顺延一次**。到点时若日历正忙，把这条提醒挪到创建时
 * 约定的 `fallbackAt`；顺延之后不再看日历，也不会有第二个顺延时刻。
 *
 * 天气条件只在到点判定一次：该城市目标日期有雨/雪才投递，明确没有就跳过。
 * 判定不了（没有端口、查询失败、预报里没有那一天）返回 `null` —— 按原时刻正常
 * 提醒，不因为条件说不清就丢掉一条提醒。
 *
 * 与宿主解耦（`isBusy` / `lookup` 由调用方注入）。
 */

import type { Reminder, ReminderPrecipitation } from './store.js'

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

/**
 * S-AJ：预报端口回传的一天（与 `plugins/media` 的 `WeatherDay` 结构兼容，
 * 但这里只依赖最小字段，宿主不必 import media）。
 */
export interface ReminderWeatherDay {
  readonly date: string
  /** 中文天气，例如「雨」「阵雪」「多云」。 */
  readonly weather: string
  /** 降水概率（0..100）。 */
  readonly precipProbability: number
}

/** S-AJ：按城市取预报；命中/失败由调用方处理。 */
export type ReminderWeatherLookup = (location: string) => Promise<readonly ReminderWeatherDay[]>

/** S-AJ：一天的天气是否满足降水条件。文本为准，`any` 另接受高降水概率。 */
export function weatherMatches(day: ReminderWeatherDay, precipitation: ReminderPrecipitation): boolean {
  const text = day.weather
  if (precipitation === 'snow') return text.includes('雪')
  if (precipitation === 'rain') return text.includes('雨')
  return text.includes('雨') || text.includes('雪') || day.precipProbability >= 50
}

/**
 * S-AJ：天气条件是否成立。
 *
 * @returns `true` 命中 / `false` 明确不命中（跳过这条提醒）/ `null` 判定不了
 *          （无端口、查询失败、预报里没有目标日期）—— 按普通提醒发出。
 */
export async function weatherConditionHolds(
  item: Reminder,
  lookup: ReminderWeatherLookup | null | undefined,
): Promise<boolean | null> {
  if (item.conditionKind !== 'weather') return null
  if (item.conditionLocation === null || item.conditionPrecip === null || item.conditionDate === null) {
    return null
  }
  if (lookup === null || lookup === undefined) return null
  let days: readonly ReminderWeatherDay[]
  try {
    days = await lookup(item.conditionLocation)
  } catch {
    return null
  }
  const day = days.find((entry) => entry.date === item.conditionDate)
  return day === undefined ? null : weatherMatches(day, item.conditionPrecip)
}
