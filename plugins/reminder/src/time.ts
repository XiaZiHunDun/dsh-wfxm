/**
 * 提醒的时间计算与展示（J5）。
 *
 * 存储统一用 UTC ISO；展示统一按 `Asia/Shanghai`。周期推进用固定毫秒
 * （北京无夏令时），停机期间错过多次只跳到**第一个未来时刻**，不补发一串。
 */

export const REMINDER_TIME_ZONE = 'Asia/Shanghai'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

/** 支持的一次性/周期类型；不做 cron。 */
export type ReminderRepeat = 'none' | 'daily' | 'weekly' | 'weekday' | 'monthly'

const REPEATS: readonly ReminderRepeat[] = ['none', 'daily', 'weekly', 'weekday', 'monthly']

export function isReminderRepeat(value: unknown): value is ReminderRepeat {
  return typeof value === 'string' && (REPEATS as readonly string[]).includes(value)
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** 上海墙钟；`weekday` / `monthly` 只能靠墙钟规则推进（固定步长会把周末算进去）。 */
function shanghaiWall(ms: number): WallClock {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: REMINDER_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(
    parts.find((part) => part.type === type)?.value ?? '0',
  )
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  }
}

function wallToMs(wall: WallClock): number {
  return Date.parse(
    `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:00+08:00`,
  )
}

function shiftDay(wall: WallClock, delta: number): WallClock {
  const at = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + delta))
  return {
    year: at.getUTCFullYear(),
    month: at.getUTCMonth() + 1,
    day: at.getUTCDate(),
    hour: wall.hour,
    minute: wall.minute,
  }
}

/** 0=周日 … 6=周六。 */
function dayOfWeek(wall: WallClock): number {
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 下一个工作日（周一至周五），时间不变。 */
function nextWeekday(wall: WallClock): WallClock {
  let candidate = shiftDay(wall, 1)
  while (dayOfWeek(candidate) === 0 || dayOfWeek(candidate) === 6) {
    candidate = shiftDay(candidate, 1)
  }
  return candidate
}

/** 下个月同一天，短月夹取到月末（docs/34 §四）。 */
function nextMonthly(wall: WallClock): WallClock {
  const month = wall.month === 12 ? 1 : wall.month + 1
  const year = wall.month === 12 ? wall.year + 1 : wall.year
  return {
    year,
    month,
    day: Math.min(wall.day, daysInMonth(year, month)),
    hour: wall.hour,
    minute: wall.minute,
  }
}

/**
 * 下一次触发时间；一次性返回 `null`。
 * `now` 已过多个周期时只返回第一个 `> now` 的时刻（不补发）。
 */
export function nextDueAt(
  dueAt: string,
  repeat: ReminderRepeat,
  now: Date,
): string | null {
  if (repeat === 'none') return null
  const start = Date.parse(dueAt)
  if (Number.isNaN(start)) return null
  if (repeat === 'daily' || repeat === 'weekly') {
    const step = repeat === 'daily' ? DAY_MS : WEEK_MS
    // 正常触发时 start <= now；时钟回拨时也至少前进一个周期，避免原地打转。
    const steps = Math.max(1, Math.floor((now.getTime() - start) / step) + 1)
    return new Date(start + steps * step).toISOString()
  }
  // 工作日 / 每月按上海墙钟推进，最多找 500 个周期（远超现实停机长度）。
  let wall = shanghaiWall(start)
  for (let i = 0; i < 500; i++) {
    wall = repeat === 'weekday' ? nextWeekday(wall) : nextMonthly(wall)
    const candidate = wallToMs(wall)
    if (candidate > now.getTime()) return new Date(candidate).toISOString()
  }
  return null
}

/** 提前量的展示文案：「1 天」/「2 小时」/「30 分钟」。 */
export function leadLabel(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} 天`
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

/** 上海墙钟的年月日与时分（`hourCycle: h23` 避免午夜出现 24 点）。 */
function shanghaiParts(when: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: REMINDER_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(when)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  }
}

/**
 * 展示用时间：今天 / 明天 / 同年 `MM-DD HH:mm` / 跨年 `YYYY-MM-DD HH:mm`。
 * 解析失败时原样返回，避免把坏数据展示成 `Invalid Date`。
 */
export function formatReminderDue(dueAt: string, now: Date): string {
  const target = new Date(dueAt)
  if (Number.isNaN(target.getTime())) return dueAt
  const due = shanghaiParts(target)
  const today = shanghaiParts(now)
  const tomorrow = shanghaiParts(new Date(now.getTime() + DAY_MS))
  if (due.date === today.date) return `今天 ${due.time}`
  if (due.date === tomorrow.date) return `明天 ${due.time}`
  if (due.date.slice(0, 4) === today.date.slice(0, 4)) return `${due.date.slice(5)} ${due.time}`
  return `${due.date} ${due.time}`
}

/** `（每天）` / `（每周）` / `（工作日）` / `（每月）`；一次性为空串。 */
export function repeatSuffix(repeat: ReminderRepeat): string {
  if (repeat === 'daily') return '（每天）'
  if (repeat === 'weekly') return '（每周）'
  if (repeat === 'weekday') return '（工作日）'
  if (repeat === 'monthly') return '（每月）'
  return ''
}
