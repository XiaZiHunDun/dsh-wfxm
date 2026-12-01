/**
 * S1 原子动作匹配（docs/23 §3.3 FR-B13 / spec Slice CA §3）。
 *
 * 提醒、待办、邮件待办、日历只读都留在管家层，但只在**模型之前**由规则命中：
 * 模型不能再"选择"这些生活域动作。本文件是纯函数、无依赖：输入一句话与当前
 * 时间，输出一个可直接交给端口的原子动作，或 null（交给模型）。
 *
 * 规则保守：解析失败不猜。含「提醒」但时间说不清时返回 `reminder-need-time`，
 * 由前台回一句"什么时候提醒？"；其余落模型（模型只能 ask/accept/ignore）。
 */

export type DeskRepeat = 'none' | 'daily' | 'weekly'

export type DeskMatch =
  | { kind: 'reminder-list' }
  | { kind: 'reminder-cancel'; index: number }
  | { kind: 'reminder-create'; at: string; text: string; repeat: DeskRepeat }
  /** 含「提醒」但没有可解析的时间：前台追问具体时间。 */
  | { kind: 'reminder-need-time' }
  | { kind: 'todo-add'; text: string }
  | { kind: 'todo-list' }
  | { kind: 'todo-done'; index: number }

/** 提醒语/待办条目上限；与 reminder 端口保持一致。 */
export const MAX_DESK_TEXT = 200
/** 序号上限：越界仍交给前台回"没有第 N 条"。 */
export const MAX_DESK_INDEX = 999

const TIME_ZONE = 'Asia/Shanghai'

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

interface ParsedTime {
  at: string
  repeat: DeskRepeat
  start: number
  end: number
}

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

const CN_WEEKDAY: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** 上海墙钟（固定 UTC+8，`hourCycle: h23` 避免午夜出现 24 点）。 */
function shanghaiWall(now: Date): WallClock {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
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

/** 上海墙钟 → UTC ISO；存储只看这个值。 */
function wallToIso(wall: WallClock): string {
  const text = `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:00+08:00`
  return new Date(text).toISOString()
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

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const at = new Date(Date.UTC(year, month - 1, day))
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
}

/** 「下午 3 点」「晚上 8 点」→ 24 小时制。 */
function applyPeriod(hour: number, period: string | undefined): number {
  if (period === '下午' || period === '晚上') return hour < 12 ? hour + 12 : hour
  if (period === '中午') return hour < 12 ? hour + 12 : hour
  return hour
}

function clockParts(hourRaw: string, minuteRaw: string | undefined): { hour: number; minute: number } | null {
  const rawHour = Number(hourRaw)
  if (!Number.isInteger(rawHour)) return null
  const minute = minuteRaw === undefined || minuteRaw === ''
    ? 0
    : minuteRaw === '半' ? 30 : Number(minuteRaw)
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
  if (rawHour < 0 || rawHour > 23) return null
  return { hour: rawHour, minute }
}

/** 阿拉伯数字 1..999；中文数字支持 一..九十九。 */
function parseIndex(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const value = Number(raw)
    return value >= 1 && value <= MAX_DESK_INDEX ? value : null
  }
  if (raw === '十') return 10
  if (raw.startsWith('十')) {
    const ones = CN_DIGITS[raw.slice(1)]
    return ones === undefined ? null : 10 + ones
  }
  if (raw.endsWith('十')) {
    const tens = CN_DIGITS[raw.slice(0, -1)]
    return tens === undefined ? null : tens * 10
  }
  if (raw.includes('十')) {
    const [left, right] = raw.split('十')
    const tens = CN_DIGITS[left]
    const ones = CN_DIGITS[right]
    if (tens === undefined || ones === undefined) return null
    return tens * 10 + ones
  }
  const value = CN_DIGITS[raw]
  return value === undefined ? null : value
}

function parseCount(raw: string): number | null {
  const value = /^\d+$/.test(raw) ? Number(raw) : parseIndex(raw)
  return value !== null && value >= 1 && value <= MAX_DESK_INDEX ? value : null
}

function matchRelative(text: string, now: Date): ParsedTime | null {
  const m = /(\d{1,3}|[一二两三四五六七八九十]+)\s*(?:分钟|分|个小时|小时|钟头)\s*(?:后|之后|以后)/.exec(text)
  if (m === null) return null
  const count = parseCount(m[1])
  if (count === null) return null
  const unit = m[0].includes('小时') || m[0].includes('钟头') ? 3_600_000 : 60_000
  return {
    at: new Date(now.getTime() + count * unit).toISOString(),
    repeat: 'none',
    start: m.index,
    end: m.index + m[0].length,
  }
}

function matchDateTime(text: string, now: Date): ParsedTime | null {
  const m = /(\d{4})-(\d{1,2})-(\d{1,2})\s*[日号]?\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(text)
  if (m === null) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const clock = clockParts(m[4], m[5])
  if (clock === null || !validDate(year, month, day)) return null
  const at = wallToIso({ year, month, day, hour: clock.hour, minute: clock.minute })
  // 过去的时间不会触发；落回 `reminder-need-time` 让前台追问，而不是存一条哑提醒。
  if (new Date(at).getTime() <= now.getTime()) return null
  return {
    at,
    repeat: 'none',
    start: m.index,
    end: m.index + m[0].length,
  }
}

function matchDaily(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /每(?:天|日)\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const clock = clockParts(m[2], m[3])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[1])
  if (hour > 23) return null
  let target: WallClock = { ...wall, hour, minute: clock.minute }
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) target = shiftDay(target, 1)
  return {
    at: wallToIso(target),
    repeat: 'daily',
    start: m.index,
    end: m.index + m[0].length,
  }
}

function matchWeekly(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /每(?:周|星期|礼拜)\s*([一二三四五六日天1-7])\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const targetDow = /^[1-7]$/.test(m[1]) ? Number(m[1]) % 7 : CN_WEEKDAY[m[1]]
  if (targetDow === undefined) return null
  const clock = clockParts(m[3], m[4])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[2])
  if (hour > 23) return null

  let delta = (targetDow - dayOfWeek(wall) + 7) % 7
  let target = shiftDay({ ...wall, hour, minute: clock.minute }, delta)
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) {
    delta += 7
    target = shiftDay({ ...wall, hour, minute: clock.minute }, delta)
  }
  return {
    at: wallToIso(target),
    repeat: 'weekly',
    start: m.index,
    end: m.index + m[0].length,
  }
}

function matchDayWord(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /(今天|今日|明天|明日|后天)\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const clock = clockParts(m[3], m[4])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[2])
  if (hour > 23) return null
  const offset = m[1] === '今天' || m[1] === '今日' ? 0 : m[1] === '明天' || m[1] === '明日' ? 1 : 2
  const at = wallToIso(shiftDay({ ...wall, hour, minute: clock.minute }, offset))
  // 「今天 8 点」在 9 点说出来已经过去了：不猜成明天，交给前台追问。
  if (new Date(at).getTime() <= now.getTime()) return null
  return {
    at,
    repeat: 'none',
    start: m.index,
    end: m.index + m[0].length,
  }
}

/** 提醒/待办里的时间词；顺序决定优先级（精确日期 > 相对时间 > 每天 > 每周 > 今天/明天）。 */
function parseTime(text: string, wall: WallClock, now: Date): ParsedTime | null {
  return matchDateTime(text, now)
    ?? matchRelative(text, now)
    ?? matchDaily(text, wall, now)
    ?? matchWeekly(text, wall, now)
    ?? matchDayWord(text, wall, now)
}

function cleanReminderText(text: string, time: ParsedTime): string {
  const rest = `${text.slice(0, time.start)} ${text.slice(time.end)}`
  const cleaned = rest
    .replace(/(?:提醒我一下|提醒我|提醒一下|提醒|记得|别忘了)/g, ' ')
    .replace(/^[\s,，。；;、:：!！?？]*(?:帮我|请|麻烦|记一下|记下|记个|加个|添加|新增)?[\s,，。；;、:：!！?？]*/, '')
    .replace(/[\s,，。；;、:：!！?？]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
}

const REMINDER_CUE = /(提醒|记得|别忘了)/
const REMINDER_LIST = /(我的提醒|提醒列表|提醒清单|有哪些提醒|提醒有哪些|看看提醒|查看提醒)/
const REMINDER_CANCEL = /(取消|删除|删掉|清掉)/

function matchReminder(text: string, wall: WallClock, now: Date): DeskMatch | null | undefined {
  if (REMINDER_LIST.test(text)) return { kind: 'reminder-list' }

  if (REMINDER_CANCEL.test(text) && /提醒/.test(text)) {
    const m = /(?:取消|删除|删掉|清掉)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:提醒|提醒事项)/.exec(text)
      ?? /(?:取消|删除|删掉|清掉)\s*提醒\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)/.exec(text)
    // 「取消提醒」没有序号：不猜，交给模型问一句。
    if (m === null) return null
    const index = parseIndex(m[1])
    return index === null ? null : { kind: 'reminder-cancel', index }
  }

  if (!REMINDER_CUE.test(text)) return undefined

  const time = parseTime(text, wall, now)
  if (time === null) return { kind: 'reminder-need-time' }

  const body = cleanReminderText(text, time)
  // 没有「提醒什么」：交给模型追问，不落一条空提醒。
  if (body === '' || body.length > MAX_DESK_TEXT) return null
  return { kind: 'reminder-create', at: time.at, text: body, repeat: time.repeat }
}

const TODO_LIST = /(我的待办|待办清单|待办列表|有哪些待办|待办有哪些|看看待办|查看待办|还有哪些待办|未完成的待办)/
const TODO_DONE = /(?:完成|做完|搞定|勾掉)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:待办|待办事项)/
const TODO_DONE_REVERSED = /(?:待办|待办事项)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:完成|做完|搞定)/
const TODO_DONE_VERB = /(?:完成|做完|搞定|勾掉)\s*(?:待办|待办事项)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)/
const TODO_ADD = /^(?:帮我\s*)?(?:记一下|记下|记个|记住|记着|加个待办|加待办|加一条待办|添加待办|新增待办|待办里加|待办加)\s*[:：]?\s*(.+)$/
const TODO_ADD_SHORT = /^待办\s*[:：]\s*(.+)$/

function cleanTodoText(raw: string): string {
  return raw
    .replace(/^[\s,，。；;、:：!！?？]+/, '')
    .replace(/[\s,，。；;、:：!！?？]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchTodo(text: string): DeskMatch | null {
  if (TODO_LIST.test(text)) return { kind: 'todo-list' }

  const done = TODO_DONE.exec(text) ?? TODO_DONE_REVERSED.exec(text) ?? TODO_DONE_VERB.exec(text)
  if (done !== null) {
    const index = parseIndex(done[1])
    return index === null ? null : { kind: 'todo-done', index }
  }

  const add = TODO_ADD.exec(text) ?? TODO_ADD_SHORT.exec(text)
  if (add === null) return null
  const body = cleanTodoText(add[1])
  if (body === '' || body.length > MAX_DESK_TEXT) return null
  // 「记一下明天 9 点提醒我开会」是提醒，不是待办。
  if (/提醒|记得|别忘了/.test(body)) return null
  return { kind: 'todo-add', text: body }
}

/**
 * S1 匹配入口。返回 null 表示"这不是一个生活域原子动作，交给模型"。
 * 顺序：提醒 → 待办；提醒内部：列表 → 取消 → 新建 → 追问时间。
 */
export function matchDeskAction(text: string, now: Date): DeskMatch | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const wall = shanghaiWall(now)
  const reminder = matchReminder(trimmed, wall, now)
  if (reminder !== undefined) return reminder
  return matchTodo(trimmed)
}
