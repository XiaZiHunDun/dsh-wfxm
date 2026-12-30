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

export type DeskRepeat = 'none' | 'daily' | 'weekly' | 'weekday' | 'monthly'
export type DeskExpiryRepeat = 'none' | 'monthly' | 'quarterly' | 'yearly'
export type DeskExpiryKind = 'bill' | 'subscription' | 'document' | 'renewal' | 'other'

export type DeskMatch =
  | { kind: 'reminder-list' }
  | { kind: 'reminder-cancel'; index: number }
  /**
   * `reminder.filter`（docs/34 §四 L08）：按上海时段批量取消，保留句里那一条。
   * `fromAt` / `toAt` 带 `+08:00` 偏移，左闭右开；`label` 供宿主回执用。
   */
  | {
      kind: 'reminder-cancel-filter'
      fromAt: string
      toAt: string
      /** 时段词，如「明天上午」。 */
      label: string
      /** 要保留的提醒文字（去空白后 1..20 字）；没有「保留」从句时为 null。 */
      keep: string | null
    }
  /**
   * `reminder.filter` 的按文形态（S-AM）：「取消开会的提醒」按原文片段匹配。
   * `query` 去空白后 1..20 字；命中 0/1/多条由前台按安全阀处理。
   */
  | { kind: 'reminder-cancel-text'; query: string }
  | {
      kind: 'reminder-create'
      at: string
      text: string
      repeat: DeskRepeat
      /** `reminder.lead`：提前量（分钟），只对一次性提醒生效。 */
      leadMinutes?: number[]
      /**
       * `reminder.conditional.calendar`（docs/34 §四 L06）：到点若日历正忙，
       * 顺延到 `fallbackAt` 再提醒一次；只顺延一次，由宿主点火时判定。
       *
       * `reminder.conditional.weather`（L34/L36 的原语）：到点用注入的预报端口
       * 判定「该城市目标日期有没有雨/雪」，命中才投递，明确不命中就跳过。
       */
      condition?:
        | { kind: 'calendar-busy'; fallbackAt: string }
        | {
            kind: 'weather'
            /** 城市名（2..10 个汉字，句子里显式给出）。 */
            location: string
            precipitation: 'rain' | 'snow' | 'any'
            /** 目标日期 `YYYY-MM-DD`（与提醒时刻同一上海日期）。 */
            date: string
          }
    }
  /** 含「提醒」但没有可解析的时间：前台追问具体时间。 */
  | { kind: 'reminder-need-time' }
  | {
      kind: 'todo-add'
      text: string
      /** `todo.meta`：0 普通 / 1 高 / 2 紧急；没写就不带。 */
      priority?: number
      /** `todo.meta`：截止日 `YYYY-MM-DD`（上海墙钟）。 */
      dueAt?: string
    }
  | { kind: 'todo-list' }
  | { kind: 'todo-done'; index: number }
  /** `todo.match`：按文字匹配未完成待办（「把买牛奶标记完成」）。 */
  | { kind: 'todo-done-text'; query: string }
  /** `todo.update`：按文字找到待办后改截止/备注/优先级。 */
  | {
      kind: 'todo-update'
      query: string
      dueAt?: string
      note?: string
      priority?: number
    }
  /** `todo.query`：列出超过 N 天未完成的待办（只列不删）。 */
  | { kind: 'todo-query-old'; days: number }
  /**
   * `plan.compose`：一条消息同时写待办 + 提醒（docs/34 §四 L67）。
   * 时间原样取自提醒解析结果，L67「周末」归一成周六 09:00。
   */
  | {
      kind: 'plan-compose'
      todo: string
      reminder: { text: string; at: string; repeat: DeskRepeat; leadMinutes?: number[] }
    }
  /** `finance.budget`（docs/34 L50）：本月/下月的分类预算；超支由宿主巡逻提醒。 */
  | { kind: 'budget-set'; category: string; period: string; limitCents: number }
  /**
   * `health.log`（docs/34 §四 L53）：前台直接记饮水。
   * `occurredAt` 是带 `+08:00` 偏移的本地 ISO，`dayLabel` 供宿主回执展示。
   */
  | { kind: 'health-water'; cups: number; occurredAt: string; dayLabel: string }
  /**
   * `mail.rule`（docs/34 §四 L30）：邮件规则订阅。
   * 只登记「关键词 → 高优先级待办 + 先问我」，不做任意动作 DSL；
   * 命中后由宿主巡检入队询问，本规则不直接建待办。
   */
  | { kind: 'mail-rule-create'; keyword: string; priority: 'high'; confirm: true }
  /** `mail.rule` 的确认闭环：owner 回「确认 <hitId>」/「忽略 <hitId>」。 */
  | { kind: 'mail-rule-resolve'; hitId: string; decision: 'confirm' | 'ignore' }
  /** G5: 「记住 \<uuid\>」确认 auto-capture / mem_propose 的待决提案。 */
  | { kind: 'memory-proposal-confirm'; proposalId: string }
  | { kind: 'memory-proposal-reject'; proposalId: string }
  /** 显式「记住 X」（无具体时间）：前台直写长期记忆，不经 headless 任务。 */
  | { kind: 'memory-explicit-remember'; text: string }
  /**
   * docs/36 #9（J11）：带截止时间的显式承诺。写入 agent-rag `commitment`
   * 并带 `validTo`，同时由前台建一条到期提醒（`remindAt`）。
   */
  | { kind: 'memory-commitment'; text: string; validTo: string; remindAt: string }
  /** J11: structured expiry items (bills / subscriptions / documents / renewals). */
  | {
      kind: 'expiry-create'
      name: string
      dueDate: string
      repeat: DeskExpiryRepeat
      leadDays: number
      itemKind: DeskExpiryKind
    }
  | { kind: 'expiry-list' }
  | { kind: 'expiry-done'; query: string }
  | { kind: 'expiry-delete'; query: string }
  /** J8: web monitoring subscriptions (fetch + diff + change-only notify). */
  | { kind: 'watch-add'; name: string; url: string; intervalMinutes: number }
  | { kind: 'watch-list' }
  | { kind: 'watch-delete'; query: string }

const PROPOSAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 提醒语/待办条目上限；与 reminder 端口保持一致。 */
export const MAX_DESK_TEXT = 200
/** 序号上限：越界仍交给前台回"没有第 N 条"。 */
export const MAX_DESK_INDEX = 999
/** 「倒推提醒」没给数量时的默认提前量（docs/34 L07）。 */
export const DEFAULT_DESK_LEAD_MINUTES = 30
/** 一句话最多挂 3 个提前量，与 reminder 端口的上限一致。 */
export const MAX_DESK_LEADS = 3

const TIME_ZONE = 'Asia/Shanghai'

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** 健康记录要带秒；提醒只到分钟，不看这一位。 */
  second: number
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
    second: '2-digit',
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
    second: get('second'),
  }
}

/** 上海墙钟 → UTC ISO；存储只看这个值。 */
function wallToIso(wall: WallClock): string {
  const text = `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:00+08:00`
  return new Date(text).toISOString()
}

/** 上海墙钟 → 带 `+08:00` 偏移的本地 ISO（健康记录的 `occurredAt`）。 */
function wallToOffsetIso(wall: WallClock): string {
  return `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}`
    + `T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}+08:00`
}

function shiftDay(wall: WallClock, delta: number): WallClock {
  const at = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + delta))
  return {
    year: at.getUTCFullYear(),
    month: at.getUTCMonth() + 1,
    day: at.getUTCDate(),
    hour: wall.hour,
    minute: wall.minute,
    second: wall.second,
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
  const at = wallToIso({ year, month, day, hour: clock.hour, minute: clock.minute, second: 0 })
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

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 下一个工作日（周一至周五），时间不变。 */
function nextWeekday(from: WallClock): WallClock {
  let candidate = shiftDay(from, 1)
  while (dayOfWeek(candidate) === 0 || dayOfWeek(candidate) === 6) candidate = shiftDay(candidate, 1)
  return candidate
}

function isWeekend(wall: WallClock): boolean {
  const dow = dayOfWeek(wall)
  return dow === 0 || dow === 6
}

/** 某月某日，短月夹取到月末（「每月 31 号」在 2 月落到 28/29 号）。 */
function monthDayWall(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): WallClock {
  return { year, month, day: Math.min(day, daysInMonth(year, month)), hour, minute, second: 0 }
}

/** 「每个工作日早上 8 点」：重复类型 weekday，周末不触发。 */
function matchWeekdayRepeat(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /每(?:个)?工作日\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const clock = clockParts(m[2], m[3])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[1])
  if (hour > 23) return null
  let target: WallClock = { ...wall, hour, minute: clock.minute }
  if (isWeekend(target) || new Date(wallToIso(target)).getTime() <= now.getTime()) {
    target = nextWeekday(target)
  }
  return {
    at: wallToIso(target),
    repeat: 'weekday',
    start: m.index,
    end: m.index + m[0].length,
  }
}

/** 「每月 5 号（还信用卡）」：没写时间默认 09:00；本月已过则落到下月。 */
function matchMonthly(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const withClock = /每(?:个)?月\s*(\d{1,2})\s*[日号]\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  const dayOnly = /每(?:个)?月\s*(\d{1,2})\s*[日号]/.exec(text)
  const source = withClock ?? dayOnly
  if (source === null) return null
  const day = Number(source[1])
  if (!Number.isInteger(day) || day < 1 || day > 31) return null
  let hour = 9
  let minute = 0
  if (withClock !== null) {
    const clock = clockParts(withClock[3], withClock[4])
    if (clock === null) return null
    hour = applyPeriod(clock.hour, withClock[2])
    minute = clock.minute
    if (hour > 23) return null
  }
  let year = wall.year
  let month = wall.month
  let target = monthDayWall(year, month, day, hour, minute)
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) {
    if (month === 12) {
      year += 1
      month = 1
    } else {
      month += 1
    }
    target = monthDayWall(year, month, day, hour, minute)
  }
  return {
    at: wallToIso(target),
    repeat: 'monthly',
    start: source.index,
    end: source.index + source[0].length,
  }
}

/** 「下个月 15 号（截止日）」：一次性；不给时间默认 09:00，本月已过不猜下月。 */
function matchMonthDay(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const withClock = /(下个?月|本月|这个月)\s*(\d{1,2})\s*[日号]\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  const dayOnly = /(下个?月|本月|这个月)\s*(\d{1,2})\s*[日号]/.exec(text)
  const source = withClock ?? dayOnly
  if (source === null) return null
  const day = Number(source[2])
  if (!Number.isInteger(day) || day < 1 || day > 31) return null
  let hour = 9
  let minute = 0
  if (withClock !== null) {
    const clock = clockParts(withClock[4], withClock[5])
    if (clock === null) return null
    hour = applyPeriod(clock.hour, withClock[3])
    minute = clock.minute
    if (hour > 23) return null
  }
  let year = wall.year
  let month = wall.month
  if (source[1].startsWith('下')) {
    if (month === 12) {
      year += 1
      month = 1
    } else {
      month += 1
    }
  }
  const target = monthDayWall(year, month, day, hour, minute)
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) return null
  return {
    at: wallToIso(target),
    repeat: 'none',
    start: source.index,
    end: source.index + source[0].length,
  }
}

/**
 * 「下周三下午 3 点」「周五 9 点」：带「周 X」的一次性时间。
 * 无前缀取最近的未来那天；「下周」取下一个自然周的周 X。
 */
function matchWeekdayWord(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /(下下|下|本|这)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const targetDow = /^[1-7]$/.test(m[2]) ? Number(m[2]) % 7 : CN_WEEKDAY[m[2]]
  if (targetDow === undefined) return null
  const clock = clockParts(m[4], m[5])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[3])
  if (hour > 23) return null
  const today = dayOfWeek(wall)
  const prefix = m[1] ?? ''
  let delta: number
  if (prefix === '下下') {
    delta = ((targetDow - today + 7) % 7) + 14
  } else if (prefix === '下') {
    const sinceMonday = (today + 6) % 7
    delta = 7 - sinceMonday + ((targetDow + 6) % 7)
  } else {
    delta = (targetDow - today + 7) % 7
  }
  let target = shiftDay({ ...wall, hour, minute: clock.minute }, delta)
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) target = shiftDay(target, 7)
  return {
    at: wallToIso(target),
    repeat: 'none',
    start: m.index,
    end: m.index + m[0].length,
  }
}

function matchDayWord(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /(今天|今日|明天|明日|后天|今晚|明晚)\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const clock = clockParts(m[3], m[4])
  if (clock === null) return null
  // 「今晚 9 点」的「晚」本身就是时段词（docs/34 L06）。
  const period = m[2] ?? (/晚$/.test(m[1]) ? '晚上' : undefined)
  const hour = applyPeriod(clock.hour, period)
  if (hour > 23) return null
  const offset = m[1] === '今天' || m[1] === '今日' || m[1] === '今晚'
    ? 0
    : m[1] === '后天' ? 2 : 1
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

/**
 * 「下午3点」「晚上8点」：只有时段没有日子。今天已过则落到明天，
 * 与 `matchDayWord` 的「不猜过去」保持一致（docs/34 L58）。
 */
function matchPeriodClock(text: string, wall: WallClock, now: Date): ParsedTime | null {
  const m = /(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)\s*(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?/.exec(text)
  if (m === null) return null
  const clock = clockParts(m[2], m[3])
  if (clock === null) return null
  const hour = applyPeriod(clock.hour, m[1] === '傍晚' ? '晚上' : m[1])
  if (hour > 23) return null
  let target: WallClock = { ...wall, hour, minute: clock.minute }
  if (new Date(wallToIso(target)).getTime() <= now.getTime()) target = shiftDay(target, 1)
  return {
    at: wallToIso(target),
    repeat: 'none',
    start: m.index,
    end: m.index + m[0].length,
  }
}

/**
 * 提醒/待办里的时间词；顺序决定优先级
 * （精确日期 > 相对时间 > 工作日 > 每月 > 每天 > 每周 > 下月某日 > 周X > 今天/明天 > 时段）。
 */
function parseTime(text: string, wall: WallClock, now: Date): ParsedTime | null {
  return matchDateTime(text, now)
    ?? matchRelative(text, now)
    ?? matchWeekdayRepeat(text, wall, now)
    ?? matchMonthly(text, wall, now)
    ?? matchDaily(text, wall, now)
    ?? matchWeekly(text, wall, now)
    ?? matchMonthDay(text, wall, now)
    ?? matchWeekdayWord(text, wall, now)
    ?? matchDayWord(text, wall, now)
    ?? matchPeriodClock(text, wall, now)
}

interface Span {
  start: number
  end: number
}

/** 等长空格覆盖若干区间，保证同时抹掉时间词与提前量词后坐标仍然对齐。 */
function maskSpans(text: string, spans: readonly Span[]): string {
  let masked = text
  for (const span of [...spans].sort((left, right) => right.start - left.start)) {
    masked = `${masked.slice(0, span.start)}${' '.repeat(Math.max(0, span.end - span.start))}${masked.slice(span.end)}`
  }
  return masked
}

function cleanReminderText(text: string, time: ParsedTime, extraSpans: readonly Span[] = []): string {
  const masked = maskSpans(text, [{ start: time.start, end: time.end }, ...extraSpans])
  const cleaned = masked
    // 「倒推提醒行程」里的「提醒行程」整体去掉，避免只剩一个没有宾语的「行程」。
    .replace(/(?:提醒|记得)\s*行程/g, ' ')
    .replace(/(?:提醒我一下|提醒我|提醒一下|提醒|记得|别忘了)/g, ' ')
    .replace(/(?:帮我|麻烦)/g, ' ')
    .replace(/并|且|倒推/g, ' ')
    .replace(/^[\s,，。；;、:：!！?？我]*(?:记一下|记下|记个|加个|添加|新增|请|请你)?[\s,，。；;、:：!！?？]*/, '')
    .replace(/[\s,，。；;、:：!！?？和与]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
}

/** 提前量（`reminder.lead`）：扫描「提前 N 天/小时/分钟」「前 N 天」；「倒推」用默认值。 */
interface LeadPlan {
  minutes: number[]
  spans: Span[]
}

function matchLeads(text: string): LeadPlan {
  const minutes: number[] = []
  const spans: Span[] = []
  const pattern = /(?:提前|前)\s*(\d{1,3}|半|[一二两三四五六七八九十]+)\s*(天|日|个小时|小时|钟头|分钟|分)/g
  let m: RegExpExecArray | null
  while ((m = pattern.exec(text)) !== null && minutes.length < MAX_DESK_LEADS) {
    const count = m[1] === '半' ? 0.5 : parseCount(m[1])
    if (count === null) continue
    const unit = /天|日/.test(m[2]) ? 1440 : /小时|钟头/.test(m[2]) ? 60 : 1
    const value = Math.round(count * unit)
    if (value <= 0) continue
    spans.push({ start: m.index, end: m.index + m[0].length })
    if (!minutes.includes(value)) minutes.push(value)
  }
  if (minutes.length === 0) {
    const fallback = /倒推/.exec(text)
    if (fallback !== null) {
      minutes.push(DEFAULT_DESK_LEAD_MINUTES)
      spans.push({ start: fallback.index, end: fallback.index + 2 })
    }
  }
  return { minutes, spans }
}

const REMINDER_CUE = /(提醒|记得|别忘了)/
/** 「你还记得…吗？」是记忆提问，不是提醒；仅当句中没有明确提醒词时排除。 */
const REMEMBER_QUESTION = /(?:你|您)?(?:还)?记得.*(?:吗|嘛|么|[？?])\s*$/
const REMINDER_LIST = /(我的提醒|提醒列表|提醒清单|有哪些提醒|提醒有哪些|看看提醒|查看提醒)/
const REMINDER_CANCEL = /(取消|删除|删掉|清掉)/
/** 取消命令只能用取消动词开头（可带礼貌前缀）；「明天上午的提醒取消」不算。 */
const REMINDER_CANCEL_HEAD = /^\s*(?:请|帮我|帮忙|麻烦)?\s*(?:取消|删除|删掉|清掉)/
/**
 * Slice S-AT: 「提醒我…记得…别忘了…」开头的创建句，句中再出现「取消/删除」
 * 也只是要提醒的内容，不是取消命令（2026-12-17 真机：「提醒我明天早上8点测试
 * S-AS 取消」被当成取消，desk 放弃后模型建了一条 50 秒的任务）。
 */
const REMINDER_CREATE_CUE = /(?:提醒我|提醒一下我|提醒下我|记得|别忘了)/

/**
 * `reminder.filter`（docs/34 §四 L08）：「取消明天上午的提醒，但保留周会。」
 *
 * 时段与上海墙钟小时一一对应，右界 24:00 落到次日 00:00，区间左闭右开；
 * 日期缺省「明天」。这是**带「保留」从句**的批量形态；没有「保留」的时段取消
 * 与按文取消见下面的 S-AM 规则（`matchReminderCancelWindow` / `matchReminderCancelText`）。
 */
const REMINDER_FILTER_PERIOD: Record<string, readonly [number, number]> = {
  上午: [5, 12],
  早上: [5, 12],
  下午: [12, 18],
  晚上: [18, 24],
}
const REMINDER_FILTER_KEEP = /^取消\s*(今天|明天|后天)?\s*(上午|早上|下午|晚上)\s*的?提醒[，,]?\s*(?:但|只)?保留\s*(.+?)[。！!]?$/
/** 倒装：「取消明天上午的提醒，周会保留。」 */
const REMINDER_FILTER_KEEP_REVERSED = /^取消\s*(今天|明天|后天)?\s*(上午|早上|下午|晚上)\s*的?提醒[，,]\s*(.+?)\s*保留[。！!]?$/
/** 保留项文字上限；越界不猜，交回模型。 */
export const MAX_REMINDER_FILTER_KEEP = 20

function matchReminderCancelFilter(text: string, wall: WallClock): DeskMatch | null {
  const m = REMINDER_FILTER_KEEP.exec(text) ?? REMINDER_FILTER_KEEP_REVERSED.exec(text)
  if (m === null) return null
  const keep = (m[3] ?? '').trim()
  if (keep === '' || keep.length > MAX_REMINDER_FILTER_KEEP) return null
  const dayWord = m[1] ?? '明天'
  const period = m[2]
  const window = REMINDER_FILTER_PERIOD[period]
  if (window === undefined) return null
  const offset = dayWord === '今天' ? 0 : dayWord === '后天' ? 2 : 1
  const day = shiftDay(wall, offset)
  const from = { ...day, hour: window[0], minute: 0, second: 0 }
  const to = window[1] === 24
    ? { ...shiftDay(day, 1), hour: 0, minute: 0, second: 0 }
    : { ...day, hour: window[1], minute: 0, second: 0 }
  return {
    kind: 'reminder-cancel-filter',
    fromAt: wallToOffsetIso(from),
    toAt: wallToOffsetIso(to),
    label: `${dayWord}${period}`,
    keep,
  }
}

/**
 * S-AM（docs/34 §5.5）：没有「保留」从句的时段取消——
 * 「取消［今天/明天/后天］上午/早上/下午/晚上的提醒」，可带钟点（「10点」「10:30」）。
 * 给了钟点时窗口收窄到该小时，否则是整个时段；日期缺省「明天」，与 S-AA 同口径。
 */
const REMINDER_CANCEL_WINDOW = /^(?:帮我|请|麻烦)?\s*(?:取消|删除|删掉|清掉)\s*(今天|明天|后天)?\s*(上午|早上|下午|晚上)?\s*(?:(\d{1,2})\s*(?:点|[:：])\s*(半|\d{1,2})?\s*分?)?\s*(?:的)?\s*提醒(?:事项)?\s*[。！!]?$/

function matchReminderCancelWindow(text: string, wall: WallClock): DeskMatch | null {
  const m = REMINDER_CANCEL_WINDOW.exec(text)
  if (m === null) return null
  // 没有时段就必须给钟点（「取消明天 9 点的提醒」），否则只是含糊的「取消明天的提醒」。
  if (m[2] === undefined && m[3] === undefined) return null
  const dayWord = m[1] ?? '明天'
  const period = m[2]
  const window = period === undefined ? [0, 24] as const : REMINDER_FILTER_PERIOD[period]
  if (window === undefined) return null
  const offset = dayWord === '今天' ? 0 : dayWord === '后天' ? 2 : 1
  const day = shiftDay(wall, offset)
  let fromHour = window[0]
  let toHour = window[1]
  let clockLabel = ''
  if (m[3] !== undefined) {
    const clock = clockParts(m[3], m[4])
    if (clock === null) return null
    const hour = applyPeriod(clock.hour, period)
    if (hour > 23) return null
    fromHour = hour
    toHour = hour + 1
    clockLabel = `${clock.hour}点${clock.minute === 0 ? '' : `${clock.minute}分`}`
  }
  const from = { ...day, hour: fromHour, minute: 0, second: 0 }
  const to = toHour === 24
    ? { ...shiftDay(day, 1), hour: 0, minute: 0, second: 0 }
    : { ...day, hour: toHour, minute: 0, second: 0 }
  return {
    kind: 'reminder-cancel-filter',
    fromAt: wallToOffsetIso(from),
    toAt: wallToOffsetIso(to),
    label: `${dayWord}${period ?? ''}${clockLabel}`,
    keep: null,
  }
}

/**
 * S-AM：「取消 + <提醒原文片段> + 的提醒」（如「取消开会的提醒」）。
 * 片段里出现时段/日期/批量词就不按文本猜（那是时段取消或批量请求，交回模型）；
 * 纯序号留给 `reminder-cancel`。
 */
const REMINDER_CANCEL_TEXT = /^(?:帮我)?(?:取消|删除|删掉|清掉)\s*(.+?)\s*(?:的)?\s*提醒(?:事项)?\s*[。！!]?$/
const REMINDER_CANCEL_TEXT_BLOCK = /(?:保留|除了)|今天|明天|后天|上午|早上|下午|晚上|周[一二三四五六日天]|所有|全部/

function matchReminderCancelText(text: string): DeskMatch | null {
  const m = REMINDER_CANCEL_TEXT.exec(text)
  if (m === null) return null
  const query = m[1].trim()
  if (query === '' || query.length > MAX_REMINDER_FILTER_KEEP) return null
  if (REMINDER_CANCEL_TEXT_BLOCK.test(query)) return null
  if (/^(?:第\s*)?(?:\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?$/.test(query)) return null
  return { kind: 'reminder-cancel-text', query }
}

function matchReminder(text: string, wall: WallClock, now: Date): DeskMatch | null | undefined {
  if (REMINDER_LIST.test(text)) return { kind: 'reminder-list' }

  // Slice S-AA: 带「保留」从句的时段取消排在数字取消之前（句子没有序号）。
  const filter = matchReminderCancelFilter(text, wall)
  if (filter !== null) return filter

  // Slice S-AM: 不带「保留」的时段取消（可按钟点收窄）同样先于数字取消。
  const window = matchReminderCancelWindow(text, wall)
  if (window !== null) return window

  // Slice S-AT: 不是取消命令、而是创建句里的「取消」内容时，跳过整个取消分支。
  const createIntent = !REMINDER_CANCEL_HEAD.test(text) && REMINDER_CREATE_CUE.test(text)
  if (REMINDER_CANCEL.test(text) && /提醒/.test(text) && !createIntent) {
    const m = /(?:取消|删除|删掉|清掉)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:的)?\s*(?:提醒|提醒事项)/.exec(text)
      ?? /(?:取消|删除|删掉|清掉)\s*提醒\s*(?:的)?\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)/.exec(text)
    if (m !== null) {
      const index = parseIndex(m[1])
      return index === null ? null : { kind: 'reminder-cancel', index }
    }
    // Slice S-AM: 没有序号时按提醒原文片段匹配（0/1/多条由前台安全阀处理）。
    const byText = matchReminderCancelText(text)
    if (byText !== null) return byText
    // 「取消提醒」没有任何可定位目标：不猜，交给模型按规则 22 追问。
    return null
  }

  if (!REMINDER_CUE.test(text)) return undefined
  if (!/(提醒|别忘了)/.test(text) && REMEMBER_QUESTION.test(text)) return null

  const time = parseTime(text, wall, now)
  if (time === null) {
    // S-AJ: 「明天下雪的话，提醒我…」没有可解析的钟点，真正缺的是天气条件的
    // 落点（城市/钟点都没有）。不再追问时间，交回模型按任务处理。
    if (WEATHER_PRECIP_WORD.test(text)) return null
    // S-AT: 含「取消/删除」的创建句解析不出时间就交回模型，不把「记得取消…」
    // 追问成「什么时候提醒你」。
    if (createIntent && REMINDER_CANCEL.test(text)) return null
    return { kind: 'reminder-need-time' }
  }

  const leads = matchLeads(text)
  const body = cleanReminderText(text, time, leads.spans)
  // 没有「提醒什么」：交给模型追问，不落一条空提醒。
  if (body === '' || body.length > MAX_DESK_TEXT) return null
  return {
    kind: 'reminder-create',
    at: time.at,
    text: body,
    repeat: time.repeat,
    ...(leads.minutes.length === 0 ? {} : { leadMinutes: leads.minutes }),
  }
}

/**
 * `reminder.conditional.calendar`（docs/34 §四 L06）：
 * 「<时间>提醒我 X；如果我在开会，就 9:30 再提醒」。
 *
 * 条件从句只认「如果在开会 → 就 HH:MM 再提醒」这一种说法；前半句必须能解析成
 * `reminder-create`（解析成列表/取消/追问都不算），否则交回模型。顺延时刻按
 * 前半句 `at` 的上海日期取 `HH:MM`；「9:30」「9点30」「9点半」等价。
 */
const CONDITION_REMINDER = /^(.*?)[；;]\s*如果(?:我)?在开会[，,]\s*(?:就|则)\s*(\d{1,2})\s*(?:[:：点]\s*(半|\d{1,2})?\s*分?)?\s*再?提醒/

/** 顺延时刻：与 `dueAt` 同一上海日期；必须晚于 `dueAt`，否则返回 null。 */
function fallbackIso(hourRaw: string, minuteRaw: string | undefined, dueAt: string): string | null {
  const clock = clockParts(hourRaw, minuteRaw)
  if (clock === null) return null
  const due = new Date(dueAt)
  if (Number.isNaN(due.getTime())) return null
  const wall = shanghaiWall(due)
  // 「今晚9点…就9:30」：顺延时刻沿用前半句的时段（下午/晚上），小时 +12。
  const hour = clock.hour < 12 && wall.hour >= 12 ? clock.hour + 12 : clock.hour
  if (hour > 23) return null
  const at = wallToIso({ ...wall, hour, minute: clock.minute })
  return new Date(at).getTime() > due.getTime() ? at : null
}

function matchConditionalReminder(
  text: string,
  wall: WallClock,
  now: Date,
): DeskMatch | null {
  const m = CONDITION_REMINDER.exec(text)
  if (m === null) return null
  const head = m[1].trim()
  if (head === '') return null
  const base = matchReminder(head, wall, now)
  if (base === null || base === undefined || base.kind !== 'reminder-create') return null
  const fallbackAt = fallbackIso(m[2], m[3], base.at)
  if (fallbackAt === null) return null
  return { ...base, condition: { kind: 'calendar-busy', fallbackAt } }
}

/** S-AJ: 天气条件里的降水词；用于「没有钟点就不追问」的窄守卫。 */
const WEATHER_PRECIP_WORD = /(下雨|下雪|有雨|有雪)/

/** 时间词之后的条件从句：`如果 <城市> 下雨/下雪[的话]，提醒我 <正文>`。 */
const WEATHER_CONDITION_REST =
  /^\s*(?:如果|要是)?\s*([\u4e00-\u9fa5]{2,10})\s*(下雨|下雪|有雨|有雪)(?:的话)?\s*[，,]\s*(?:就\s*)?(?:提醒我|提醒一下|提醒)\s*(.+)$/

/**
 * `reminder.conditional.weather`（docs/34 §四 L34/L36 的原语）：
 * 「明天早上8点如果北京下雨，提醒我带伞」。
 *
 * 句子里必须同时给出**可解析的钟点**与**城市名**：钟点既是要提醒的时刻，
 * 也是条件的目标日期（同一天）；城市交给预报端口解析，本函数不猜默认城市。
 * 只有时段没有钟点、或没有城市（L34/L36 的口语原句）一律返回 null，交模型。
 */
function matchWeatherConditionalReminder(
  text: string,
  wall: WallClock,
  now: Date,
): DeskMatch | null {
  const time = parseTime(text, wall, now)
  if (time === null || time.repeat !== 'none') return null
  const m = WEATHER_CONDITION_REST.exec(text.slice(time.end))
  if (m === null) return null
  const body = cleanReminderText(m[3], { at: '', repeat: 'none', start: 0, end: 0 })
    .replace(/^[就便]\s*/, '')
  if (body === '' || body.length > MAX_DESK_TEXT) return null
  const due = new Date(time.at)
  if (Number.isNaN(due.getTime())) return null
  return {
    kind: 'reminder-create',
    at: time.at,
    text: body,
    repeat: 'none',
    condition: {
      kind: 'weather',
      location: m[1].trim(),
      precipitation: /雪/.test(m[2]) ? 'snow' : 'rain',
      date: wallDate(shanghaiWall(due)),
    },
  }
}

/**
 * `plan.compose`（docs/34 §四 L67）：「把 X 加入家务清单，周末提醒」——
 * 一条消息两个写动作。句式固定（动词 + 清单词 + 逗号 + 时间尾巴），
 * 时间解析复用 `matchReminder`；解析不出提醒就交回模型，不猜。
 */
const COMPOSE_PUT = /^(?:帮我\s*)?把\s*(?:[“"「]([^”"」]{1,200})[”"」]|([^，,。；;：:]{1,200}?))\s*(?:加入|加到|加进|放进|放到|记到|列入)\s*(?:我的)?\s*(?:家务清单|待办事项|待办清单|待办列表|待办|清单)\s*[，,]\s*(.+)$/
/** 时间尾巴必须以「提醒 / 提醒我」收口；没有提醒词的仍是普通待办（语料 L12）。 */
const COMPOSE_TAIL = /^(.+?)\s*(?:提醒我|提醒)\s*[。！!.]?$/

function matchCompose(text: string, wall: WallClock, now: Date): DeskMatch | null {
  const put = COMPOSE_PUT.exec(text)
  if (put === null) return null
  const todo = cleanTodoText(put[1] ?? put[2] ?? '')
  if (todo === '' || todo.length > MAX_DESK_TEXT) return null
  const tail = COMPOSE_TAIL.exec((put[3] ?? '').trim())
  if (tail === null) return null
  // 「周末」归一到周六；时间表达里没有具体钟点时补上午 9 点（L67 的口径）。
  let timeExpr = tail[1].trim().replace(/周末/g, '周六')
  if (timeExpr === '') return null
  if (!/\d{1,2}\s*[:：点]/.test(timeExpr)) timeExpr = `${timeExpr}上午9点`
  const parsed = matchReminder(`${timeExpr}提醒我${todo}`, wall, now)
  if (parsed === null || parsed === undefined || parsed.kind !== 'reminder-create') return null
  return {
    kind: 'plan-compose',
    todo,
    reminder: {
      text: todo,
      at: parsed.at,
      repeat: parsed.repeat,
      ...(parsed.leadMinutes === undefined ? {} : { leadMinutes: parsed.leadMinutes }),
    },
  }
}

/**
 * `finance.budget`（docs/34 §四 L50）：「设置本月娱乐预算800元，超支时提醒」。
 *
 * 句式：`[帮我] 设置/设/定 [本月|这个月|当月|下个月] <分类> 预算 <金额> 元`，
 * 或没有动词的 `本月/这个月/当月 <分类> 预算 <金额> 元`。分类是 1..16 个非空白、
 * 非标点字符，且必须在「预算」前面 —— L47「我预算3000元买电脑…」没有分类词，
 * 因此不会命中（继续交模型）。月份缺省为本月；金额最多两位小数。
 */
const BUDGET_SET = /^(?:帮我\s*)?(?:请\s*)?(?:设置|设|定)\s*(?:(本月|这个月|当月|下个月)\s*)?([^\s，,。；;：:！!？?、]{1,16})\s*预算\s*(\d{1,7}(?:\.\d{1,2})?)\s*元/
const BUDGET_SET_NO_VERB = /^(?:本月|这个月|当月)\s*([^\s，,。；;：:！!？?、]{1,16})\s*预算\s*(\d{1,7}(?:\.\d{1,2})?)\s*元/

/** 上海墙钟的月偏移 → `YYYY-MM`。 */
function monthOf(wall: WallClock, delta: number): string {
  const index = wall.year * 12 + (wall.month - 1) + delta
  return `${pad(Math.floor(index / 12), 4)}-${pad((index % 12) + 1)}`
}

function matchBudget(text: string, wall: WallClock): DeskMatch | null {
  const verb = BUDGET_SET.exec(text)
  const noVerb = verb === null ? BUDGET_SET_NO_VERB.exec(text) : null
  const source = verb ?? noVerb
  if (source === null) return null
  const monthWord = verb === null ? null : source[1]
  const category = verb === null ? source[1] : source[2]
  const amount = verb === null ? source[2] : source[3]
  const limitCents = Math.round(Number(amount) * 100)
  if (limitCents <= 0) return null
  return {
    kind: 'budget-set',
    category,
    period: monthOf(wall, monthWord === '下个月' ? 1 : 0),
    limitCents,
  }
}

/**
 * `health.log`（docs/34 §四 L53）：「记一下今天喝水8杯」「昨天喝了6杯水」。
 *
 * 两种句式都必须整句说完（尾部只允许标点）：余下内容（例如
 * 「，顺便提醒我…」）先不猜，交回模型；杯数必须是 1..30 的整数，越界同样
 * 不匹配。时刻取当前上海时分秒，日期按「今天/昨天/前天」，缺省今天。
 */
const HEALTH_WATER_LOG =
  /^(?:帮我)?记(?:一下|下|录一下)?[，,]?\s*(今天|昨天|前天)?\s*喝水\s*(\d{1,2})\s*杯[。！!？?.\s]*$/
const HEALTH_WATER_DRANK = /^(今天|昨天|前天)?\s*喝了?\s*(\d{1,2})\s*杯水[。！!？?.\s]*$/
/** 单次饮水杯数上限，与 health 模块的 `MAX_WATER_CUPS` 一致。 */
const MAX_HEALTH_WATER_CUPS = 30

/**
 * 日期词 → 回执用词。明确说了「今天/昨天/前天」就照说；没说时用
 * `M月D日`，免得回执替用户补一个他没讲的「今天」。
 */
function healthWaterDayLabel(word: string | undefined, wall: WallClock): string {
  return word ?? `${wall.month}月${wall.day}日`
}

function matchHealthWater(text: string, wall: WallClock): DeskMatch | null {
  const verb = HEALTH_WATER_LOG.exec(text)
  const drank = verb === null ? HEALTH_WATER_DRANK.exec(text) : null
  const source = verb ?? drank
  if (source === null) return null
  const cups = Number(source[2])
  if (!Number.isInteger(cups) || cups < 1 || cups > MAX_HEALTH_WATER_CUPS) return null
  const offset = source[1] === '昨天' ? -1 : source[1] === '前天' ? -2 : 0
  const day = shiftDay(wall, offset)
  return {
    kind: 'health-water',
    cups,
    occurredAt: wallToOffsetIso(day),
    dayLabel: healthWaterDayLabel(source[1], day),
  }
}

/**
 * `mail.rule`（docs/34 §四 L30）：邮件规则订阅。
 *
 * 只认两种整句：登记规则（「如果邮件提到“合同”，自动加高优先级待办，但先问我。」，
 * 也接受「邮件提到“X”就加高优先级待办，先问我」）与确认闭环（「确认 <hitId>」/
 * 「忽略 <hitId>」）。关键词去空白后 1..20 字；登记出来的规则一律
 * `priority:'high'` + `confirm:true` —— 先问是产品边界，不给任意动作留口子。
 */
const MAIL_RULE_CREATE =
  /^如果邮件(?:里)?提到[「“"](?<kw>[^」”"]{1,20})[」”"]，?\s*自动加(?:一个)?高优先级待办，?\s*但?先问我[。！!]?$/
const MAIL_RULE_CREATE_SHORT =
  /^邮件(?:里)?提到[「“"](?<kw>[^」”"]{1,20})[」”"]，?\s*(?:就|都)加(?:一个)?高优先级待办，?\s*但?先问我[。！!]?$/
/** 命中 ID 由 `plugins/mail` 生成（`mrh_` + 20 hex），大小写严格。 */
const MAIL_RULE_RESOLVE = /^(确认|忽略)\s*(mrh_[0-9a-f]{20})$/
/** 关键词长度上限，与正则里的 `{1,20}` 一致。 */
export const MAX_MAIL_RULE_KEYWORD = 20

function matchMailRule(text: string): DeskMatch | null {
  const resolve = MAIL_RULE_RESOLVE.exec(text)
  if (resolve !== null) {
    return {
      kind: 'mail-rule-resolve',
      hitId: resolve[2],
      decision: resolve[1] === '忽略' ? 'ignore' : 'confirm',
    }
  }
  const created = MAIL_RULE_CREATE.exec(text) ?? MAIL_RULE_CREATE_SHORT.exec(text)
  if (created === null) return null
  const keyword = (created.groups?.kw ?? '').trim()
  if (keyword === '' || keyword.length > MAX_MAIL_RULE_KEYWORD) return null
  return { kind: 'mail-rule-create', keyword, priority: 'high', confirm: true }
}

const TODO_LIST = /(我的待办|待办清单|待办列表|有哪些待办|待办有哪些|看看待办|查看待办|还有哪些待办|未完成的待办)/
const TODO_DONE = /(?:完成|做完|搞定|勾掉)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:待办|待办事项)/
const TODO_DONE_REVERSED = /(?:待办|待办事项)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)\s*(?:条|个)?\s*(?:完成|做完|搞定)/
const TODO_DONE_VERB = /(?:完成|做完|搞定|勾掉)\s*(?:待办|待办事项)\s*(?:第\s*)?(\d+|[一二两三四五六七八九十]+)/
const TODO_ADD = /^(?:帮我\s*)?(?:记一下|记下|记个|记住|记着|加个待办|加待办|加一条待办|添加待办|新增待办|待办里加|待办加)\s*[:：]?\s*(.+)$/
const TODO_ADD_SHORT = /^待办\s*[:：]\s*(.+)$/
/** 「把“写季度总结”加入待办」：待办名在引号里或动词前。 */
const TODO_ADD_PUT = /^把\s*(?:[“"「]([^”"」]{1,200})[”"」]|([^，,。；;：:]{1,200}?))\s*(?:加入|加到|加进|添加到|放到|放进|记到|记入|列入)\s*(?:我的)?(?:待办事项|待办清单|待办列表|待办|清单)/
/** `todo.match`：「把买牛奶标记完成」；编号形式由上面的三条先处理。 */
const TODO_DONE_TEXT_PUT = /^把\s*(?:[“"「]([^”"」]{1,80})[”"」]|([^，,。；;：:]{1,80}?))\s*(?:标记为?|标记成|标成|设为|勾成)?\s*(?:已完成|完成|做完|搞定|勾掉)/
/** `todo.match`：「完成待办 买牛奶」；编号形式由上面的三条先处理。 */
const TODO_DONE_TEXT_VERB = /^(?:完成|做完|搞定|勾掉)\s*(?:待办|待办事项)\s*[:：]?\s*(.+)$/
/** 「买牛奶完成了」：整句只剩「对象 + 完成」。 */
const TODO_DONE_TEXT_SUFFIX = /^([^，,。；;：:]{1,30}?)\s*(?:已经|已)?\s*(?:完成|做完|搞定|勾掉)了?[。！!]?\s*$/
/** 命中这些词的句子属于提醒/日程/邮件/任务，不按待办处理。 */
const TODO_DONE_TEXT_BLOCK = /(任务|提醒|日程|会议|邮件|项目)/
/** `todo.update`：「把“预约体检”改到下周」。 */
const TODO_UPDATE_PUT = /^把\s*(?:[“"「]([^”"」]{1,80})[”"」]|([^，,。；;：:]{1,80}?))\s*(?:改到|改成|改为|换到|挪到|推迟到|延后到|延到|调整到|提前到|改|挪|延后|调整)/
/** `todo.query`：「超过 30 天未完成」。 */
const TODO_QUERY_OLD = /(?:超过|多于|大于|超)\s*(\d{1,4}|[一二两三四五六七八九十]+)\s*天/
/** 「超过 N 天未完成」的天数上限；越界不猜。 */
export const MAX_TODO_OLD_DAYS = 3650

function cleanTodoText(raw: string): string {
  return raw
    .replace(/^[\s,，。；;、:：!！?？]+/, '')
    .replace(/[\s,，。；;、:：!！?？]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 上海墙钟 → `YYYY-MM-DD`（待办截止日只到天）。 */
function wallDate(wall: WallClock): string {
  return `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}`
}

const PRIORITY_WORDS: Record<string, number> = {
  紧急: 2, 最高: 2, 高: 1, 重要: 1, 普通: 0, 低: 0,
}

/** 「优先级高」「高优先级」「，紧急，」→ 0..2；没写就不带。 */
function matchPriority(text: string): { value: number; span: Span } | null {
  const patterns = [
    /(?:优先级|优先程度)\s*(?:为|是|设成|设为)?\s*[:：]?\s*(紧急|最高|高|重要|普通|低)/,
    /(紧急|最高|高|重要|普通|低)\s*优先级/,
    // 单独成句的优先级词：「…加入待办，紧急，周五截止」。
    /(?:^|[，,；;。])\s*(紧急|最高|重要|普通|低)\s*(?:[，,；;。]|$)/,
  ]
  for (const pattern of patterns) {
    const m = pattern.exec(text)
    if (m === null) continue
    const value = PRIORITY_WORDS[m[1]]
    if (value === undefined) continue
    return { value, span: { start: m.index, end: m.index + m[0].length } }
  }
  return null
}

/** 把「截止到 / 周五截止 / 12月18日前」里的提示词并入日期区间。 */
function expandDueSpan(text: string, span: Span): Span {
  let { start, end } = span
  const before = /(?:截止|到期|最晚)\s*(?:到|于|是|为)?\s*$/.exec(text.slice(0, start))
  if (before !== null) start -= before[0].length
  const after = /^\s*(?:截止|之前|以前|前)/.exec(text.slice(end))
  if (after !== null) end += after[0].length
  return { start, end }
}

/**
 * 待办截止日：`YYYY-MM-DD` / `M月D日` / `(这|本|下)?周X` / `下周` / `今天·明天·后天`。
 * 只到天、按 `Asia/Shanghai` 墙钟换算；说不清就不带截止。
 */
function matchDueDate(text: string, wall: WallClock): { value: string; span: Span } | null {
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  if (iso !== null) {
    const year = Number(iso[1])
    const month = Number(iso[2])
    const day = Number(iso[3])
    if (validDate(year, month, day)) {
      const span = { start: iso.index, end: iso.index + iso[0].length }
      return { value: `${pad(year, 4)}-${pad(month)}-${pad(day)}`, span: expandDueSpan(text, span) }
    }
  }

  const monthDay = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(text)
  if (monthDay !== null) {
    const month = Number(monthDay[1])
    const day = Number(monthDay[2])
    if (validDate(wall.year, month, day)) {
      // 截止日不猜过去：今年这天已过就顺延到明年。
      const passed = month < wall.month || (month === wall.month && day < wall.day)
      const year = passed ? wall.year + 1 : wall.year
      const span = { start: monthDay.index, end: monthDay.index + monthDay[0].length }
      return {
        value: `${pad(year, 4)}-${pad(month)}-${pad(day)}`,
        span: expandDueSpan(text, span),
      }
    }
  }

  const dayWord = /(今天|今日|明天|明日|后天)/.exec(text)
  if (dayWord !== null) {
    const offset = dayWord[1] === '今天' || dayWord[1] === '今日'
      ? 0
      : dayWord[1] === '明天' || dayWord[1] === '明日' ? 1 : 2
    const span = { start: dayWord.index, end: dayWord.index + dayWord[0].length }
    return { value: wallDate(shiftDay(wall, offset)), span: expandDueSpan(text, span) }
  }

  const today = dayOfWeek(wall)
  const weekday = /(下下|下|本|这)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天])/.exec(text)
  if (weekday !== null) {
    const targetDow = CN_WEEKDAY[weekday[2]]
    if (targetDow === undefined) return null
    const prefix = weekday[1] ?? ''
    let delta: number
    if (prefix === '下下') {
      delta = ((targetDow - today + 7) % 7) + 14
    } else if (prefix === '下') {
      const sinceMonday = (today + 6) % 7
      delta = 7 - sinceMonday + ((targetDow + 6) % 7)
    } else {
      delta = (targetDow - today + 7) % 7
    }
    const span = { start: weekday.index, end: weekday.index + weekday[0].length }
    return { value: wallDate(shiftDay(wall, delta)), span: expandDueSpan(text, span) }
  }

  // 「下周」没给具体日：按下一个自然周的周一算（2026-12-16 → 12-21）。
  const nextWeek = /下\s*(?:周|星期|礼拜)(?!\s*[一二三四五六日天1-7])/.exec(text)
  if (nextWeek !== null) {
    const delta = 7 - ((today + 6) % 7)
    const span = { start: nextWeek.index, end: nextWeek.index + nextWeek[0].length }
    return { value: wallDate(shiftDay(wall, delta)), span: expandDueSpan(text, span) }
  }

  return null
}

/** 「并加备注“空腹”」：备注文在引号里或到下一个标点为止。 */
function matchNote(text: string): { value: string; span: Span } | null {
  const m = /(?:加上?|添加|补上?|附上?|并加)?\s*备注\s*[:：]?\s*(?:[“"「]([^”"」]{1,80})[”"」]|([^，,。；;]{1,80}))/.exec(text)
  if (m === null) return null
  const value = (m[1] ?? m[2] ?? '').trim()
  if (value === '') return null
  return { value, span: { start: m.index, end: m.index + m[0].length } }
}

/** `todo.add`：正文 + 可选元数据（优先级 / 截止），元数据从正文里剔除。 */
function matchTodoAdd(text: string, wall: WallClock): DeskMatch | null {
  const priority = matchPriority(text)
  const due = matchDueDate(text, wall)
  const spans: Span[] = []
  if (priority !== null) spans.push(priority.span)
  if (due !== null) spans.push(due.span)
  // 等长空格遮蔽：日期被抹掉后坐标仍对齐，`^` 锚定的旧句式照样能用。
  const masked = maskSpans(text, spans)

  const put = TODO_ADD_PUT.exec(masked)
  const legacy = put === null ? TODO_ADD.exec(masked) ?? TODO_ADD_SHORT.exec(masked) : null
  if (put === null && legacy === null) return null
  const raw = put === null ? legacy?.[1] ?? '' : put[1] ?? put[2] ?? ''
  const body = cleanTodoText(raw)
  if (body === '' || body.length > MAX_DESK_TEXT) return null
  // 「记一下明天 9 点提醒我开会」是提醒，不是待办。
  if (/提醒|记得|别忘了/.test(body)) return null
  return {
    kind: 'todo-add',
    text: body,
    ...priority === null ? {} : { priority: priority.value },
    ...due === null ? {} : { dueAt: due.value },
  }
}

/** `todo.match`：按文字完成。编号形式在上游已处理，这里只认「把 X 完成」「X 完成了」。 */
function matchTodoDoneText(text: string): DeskMatch | null {
  if (TODO_DONE_TEXT_BLOCK.test(text)) return null
  const verb = TODO_DONE_TEXT_VERB.exec(text)
  if (verb !== null) {
    const query = cleanTodoText(verb[1])
    if (query !== '' && !/^(?:清单|列表|事项)$/.test(query)) return { kind: 'todo-done-text', query }
  }
  const put = TODO_DONE_TEXT_PUT.exec(text)
  if (put !== null) {
    const query = cleanTodoText(put[1] ?? put[2] ?? '')
    return query === '' ? null : { kind: 'todo-done-text', query }
  }
  const suffix = TODO_DONE_TEXT_SUFFIX.exec(text)
  if (suffix === null) return null
  const query = cleanTodoText(suffix[1])
  return query === '' ? null : { kind: 'todo-done-text', query }
}

/**
 * `todo.update`：改截止/备注/优先级。
 * 只认「把“X”改到…」或句子里提到待办的形式——否则「把周会改到周四」会被误劫持，
 * 没有可解析字段时返回 null，交回模型。
 */
function matchTodoUpdate(text: string, wall: WallClock): DeskMatch | null {
  const put = TODO_UPDATE_PUT.exec(text)
  if (put === null) return null
  const query = cleanTodoText(put[1] ?? put[2] ?? '')
  if (query === '') return null
  const quoted = put[1] !== undefined
  if (!quoted && !/待办/.test(text)) return null

  const priority = matchPriority(text)
  const due = matchDueDate(text, wall)
  const note = matchNote(text)
  if (priority === null && due === null && note === null) return null
  return {
    kind: 'todo-update',
    query,
    ...priority === null ? {} : { priority: priority.value },
    ...due === null ? {} : { dueAt: due.value },
    ...note === null ? {} : { note: note.value },
  }
}

/** `todo.query`：「列出超过 30 天未完成的待办」，天数越界返回 null。 */
function matchTodoQueryOld(text: string): DeskMatch | null {
  if (!/待办/.test(text)) return null
  if (!/(未完成|没完成|没做完|未做完|还没)/.test(text)) return null
  const m = TODO_QUERY_OLD.exec(text)
  if (m === null) return null
  const days = /^\d+$/.test(m[1]) ? Number(m[1]) : parseIndex(m[1])
  if (days === null || days < 1 || days > MAX_TODO_OLD_DAYS) return null
  return { kind: 'todo-query-old', days }
}

/**
 * 待办规则：超期查询 → 列表 → 编号完成 → 按文完成 → 改期 → 新建。
 * 编号完成必须排在按文匹配之前：两种写法共用「完成」二字，顺序错了会互相抢。
 */
function matchTodo(text: string, wall: WallClock): DeskMatch | null {
  const old = matchTodoQueryOld(text)
  if (old !== null) return old

  if (TODO_LIST.test(text)) return { kind: 'todo-list' }

  const done = TODO_DONE.exec(text) ?? TODO_DONE_REVERSED.exec(text) ?? TODO_DONE_VERB.exec(text)
  if (done !== null) {
    const index = parseIndex(done[1])
    return index === null ? null : { kind: 'todo-done', index }
  }

  const doneText = matchTodoDoneText(text)
  if (doneText !== null) return doneText

  const update = matchTodoUpdate(text, wall)
  if (update !== null) return update

  return matchTodoAdd(text, wall)
}

/**
 * S1 匹配入口。返回 null 表示"这不是一个生活域原子动作，交给模型"。
 * 顺序：邮件规则 → 预算 → 组合（待办 + 提醒）→ 条件提醒 → 提醒 → 喝水 → 待办；
 * 提醒内部：列表 → 保留过滤（S-AA）→ 时段取消（S-AM）→ 序号/文本取消 → 新建 → 追问时间。
 * 组合必须排在提醒之前：L67 的「周末」单独交给提醒只能得到 `reminder-need-time`。
 * 预算排在最前：L50 带着「超支时提醒」，先走提醒会落成 `reminder-need-time`。
 * 条件提醒排在提醒之前：L06 的「如果我在开会，就9:30再提醒」会干扰时间解析。
 * 喝水排在待办之前：L53「记一下今天喝水8杯」会被 `todo-add` 的「记一下」抢先。
 * 最前面还有 S-W/S-Y 的记忆守卫：显式「记住 X」且句子里没有具体时间的直接返回 null，
 * 由模型 `accept` 交给任务层写 `mem_remember`（L74 的生日类事实也走这条，日期缺失由
 * 任务层 `needs_input` 追问）；带具体时间的仍留给下面的提醒/待办规则。
 * S-X 的邮件规则排在预算之前：登记规则时句子里带「待办」「提醒」，被任何一条提醒/
 * 待办规则抢先都会写错东西；「确认/忽略 <hitId>」也必须先于待办序号解析。
 */
const COMMITMENT_PREFIX = /^\s*(?:帮我)?(?:记住|记一下|记着)[：:，,\s]*/
const COMMITMENT_DATE = /(?:(\d{4})-(\d{1,2})-(\d{1,2})|(下下|下|本|这)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])|(今天|明天|后天)|(\d{1,2})\s*月\s*(\d{1,2})\s*[日号])\s*(早上|上午|中午|下午|晚上)?\s*(?:(\d{1,2})\s*[:：点]\s*(半|\d{1,2})?\s*分?)?/
const MAX_COMMITMENT_TEXT = 180

/**
 * docs/36 #9（J11）：显式承诺 + 截止时间。只认「记住/记一下/记着 … 前/之前/截止 …」
 * 且能解析出日期；解析失败返回 null，继续走原有提醒/待办/模型路径。
 * 无钟点时 `validTo` 取当日 23:59，到期提醒取当日 09:00（已过则 1 分钟后）。
 */
function matchCommitmentRemember(text: string, wall: WallClock, now: Date): DeskMatch | null {
  const trimmed = text.trim()
  const prefix = COMMITMENT_PREFIX.exec(trimmed)
  if (prefix === null) return null
  const body = trimmed.slice(prefix[0].length).replace(/[。！!]+$/, '').trim()
  if (body === '') return null
  const dateMatch = COMMITMENT_DATE.exec(body)
  if (dateMatch === null) return null
  const before = body.slice(0, dateMatch.index)
  const after = body.slice(dateMatch.index + dateMatch[0].length)
  const deadlineMarked = /^\s*(?:之前|以前|前|截止)/.test(after)
    || /(?:截止(?:到|日期|时间)?[：:]?\s*)$/.test(before)
  if (!deadlineMarked) return null

  let year = wall.year
  let month = wall.month
  let day = wall.day
  let weekday: number | null = null
  if (dateMatch[1] !== undefined) {
    year = Number(dateMatch[1])
    month = Number(dateMatch[2])
    day = Number(dateMatch[3])
    if (!validDate(year, month, day)) return null
  } else if (dateMatch[5] !== undefined) {
    const rawDow = dateMatch[5]
    weekday = /^[1-7]$/.test(rawDow) ? Number(rawDow) % 7 : CN_WEEKDAY[rawDow]
    if (weekday === undefined) return null
    const today = dayOfWeek(wall)
    const prefixWord = dateMatch[4] ?? ''
    let delta: number
    if (prefixWord === '下下') {
      delta = ((weekday - today + 7) % 7) + 14
    } else if (prefixWord === '下') {
      const sinceMonday = (today + 6) % 7
      delta = 7 - sinceMonday + ((weekday + 6) % 7)
    } else {
      delta = (weekday - today + 7) % 7
    }
    const target = shiftDay(wall, delta)
    year = target.year
    month = target.month
    day = target.day
  } else if (dateMatch[6] !== undefined) {
    const offset = dateMatch[6] === '今天' ? 0 : dateMatch[6] === '后天' ? 2 : 1
    const target = shiftDay(wall, offset)
    year = target.year
    month = target.month
    day = target.day
  } else if (dateMatch[7] !== undefined) {
    month = Number(dateMatch[7])
    day = Number(dateMatch[8])
    if (!validDate(year, month, day)) return null
    if (new Date(wallToIso({ year, month, day, hour: 23, minute: 59, second: 0 })).getTime() <= now.getTime()) {
      year += 1
      if (!validDate(year, month, day)) return null
    }
  } else {
    return null
  }

  const hasClock = dateMatch[10] !== undefined
  let hour = 23
  let minute = 59
  if (hasClock) {
    const clock = clockParts(dateMatch[10]!, dateMatch[11])
    if (clock === null) return null
    hour = applyPeriod(clock.hour, dateMatch[9])
    if (hour > 23) return null
    minute = clock.minute
  }
  let validWall: WallClock = { year, month, day, hour, minute, second: 0 }
  let validMs = Date.parse(wallToIso(validWall))
  if (!Number.isFinite(validMs)) return null
  if (validMs <= now.getTime()) {
    if (weekday !== null) {
      validWall = shiftDay(validWall, 7)
      validMs = Date.parse(wallToIso(validWall))
    } else {
      return null
    }
  }
  if (validMs <= now.getTime()) return null

  let remindAt: string
  if (hasClock) {
    remindAt = new Date(validMs).toISOString()
  } else {
    const remindWall: WallClock = { ...validWall, hour: 9, minute: 0, second: 0 }
    const remindMs = Date.parse(wallToIso(remindWall))
    remindAt = remindMs > now.getTime()
      ? new Date(remindMs).toISOString()
      : new Date(now.getTime() + 60_000).toISOString()
  }

  const cleaned = `${before} ${after}`
    .replace(/(?:之前|以前|前|截止(?:到|日期|时间)?[：:]?)/g, ' ')
    .replace(/^[\s,，。；;、:：!！?？]*(?:我)?\s*(?:答应|承诺|保证|会|要|得|需要)?\s*/, '')
    .replace(/[\s,，。；;、:：!！?？]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length < 2 || cleaned.length > MAX_COMMITMENT_TEXT) return null

  return {
    kind: 'memory-commitment',
    text: cleaned,
    validTo: new Date(validMs).toISOString(),
    remindAt,
  }
}

const EXPIRY_CREATE_PREFIX =
  /^(?:请)?(?:帮我)?(?:记录|添加|新增|设置|登记)?\s*(?:到期事项|续费事项|订阅事项|到期提醒|续费提醒|账单提醒|证件提醒|订阅提醒|记录到期|记录续费|记录订阅|记录证件|添加到期|添加续费|添加订阅)\s*[:：]?\s*(.+)$/

function expiryDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function expiryDateString(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null
  if (day < 1 || day > expiryDaysInMonth(year, month)) return null
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function nextExpiryOccurrence(month: number, day: number, wall: { year: number; month: number; day: number }): string | null {
  let year = wall.year
  let candidate = expiryDateString(year, month, Math.min(day, expiryDaysInMonth(year, month)))
  if (candidate === null) return null
  if (candidate < `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`) {
    year += 1
    candidate = expiryDateString(year, month, Math.min(day, expiryDaysInMonth(year, month)))
  }
  return candidate
}

function expiryKindOf(text: string): DeskExpiryKind {
  if (/(证件|护照|身份证|驾照|签证|证书|保险|年检)/.test(text)) return 'document'
  if (/(订阅|会员|会员费|续订|月费)/.test(text)) return 'subscription'
  if (/(账单|房租|水电|燃气|话费|宽带|物业|电费|水费|还款|信用卡)/.test(text)) return 'bill'
  if (/续费/.test(text)) return 'renewal'
  return 'other'
}

function parseExpiryCreate(rest: string, wall: { year: number; month: number; day: number }): DeskMatch | null {
  let dueDate: string | null = null
  let repeat: DeskExpiryRepeat = 'none'
  let cleaned = rest.trim()

  const explicit = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?/.exec(cleaned)
  if (explicit !== null) {
    dueDate = expiryDateString(Number(explicit[1]), Number(explicit[2]), Number(explicit[3]))
    cleaned = cleaned.replace(explicit[0], ' ')
  } else {
    const monthly = /每月\s*(\d{1,2})\s*[号日]/.exec(cleaned)
    if (monthly !== null) {
      repeat = 'monthly'
      const day = Number(monthly[1])
      const today = `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`
      let candidate = expiryDateString(wall.year, wall.month, Math.min(day, expiryDaysInMonth(wall.year, wall.month)))
      if (candidate !== null && candidate < today) {
        const nextMonth = wall.month === 12 ? 1 : wall.month + 1
        const nextYear = wall.month === 12 ? wall.year + 1 : wall.year
        candidate = expiryDateString(nextYear, nextMonth, Math.min(day, expiryDaysInMonth(nextYear, nextMonth)))
      }
      dueDate = candidate
      cleaned = cleaned.replace(monthly[0], ' ')
    } else {
      const yearly = /每年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(cleaned)
      if (yearly !== null) {
        repeat = 'yearly'
        dueDate = nextExpiryOccurrence(Number(yearly[1]), Number(yearly[2]), wall)
        cleaned = cleaned.replace(yearly[0], ' ')
      }
    }
  }
  if (dueDate === null) return null
  if (/(每季度|每季)/.test(cleaned)) repeat = 'quarterly'
  else if (/每年/.test(cleaned) && repeat === 'none') repeat = 'yearly'
  else if (/每月/.test(cleaned) && repeat === 'none') repeat = 'monthly'

  let leadDays = 7
  const lead = /提前\s*(\d{1,2})\s*天/.exec(cleaned)
  if (lead !== null) {
    leadDays = Math.min(30, Math.max(1, Number(lead[1])))
    cleaned = cleaned.replace(lead[0], ' ')
  }
  cleaned = cleaned
    .replace(/(每季度|每季|每年|每月|到期日|到期时间|到期|续费提醒|到期提醒|提前提醒)/g, ' ')
    .replace(/[，,；;。:：]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const name = cleaned.slice(0, 60)
  if (name === '') return null
  return {
    kind: 'expiry-create',
    name,
    dueDate,
    repeat,
    leadDays,
    itemKind: expiryKindOf(rest),
  }
}

export function matchExpiryAction(text: string, wall: { year: number; month: number; day: number }): DeskMatch | null {
  const trimmed = text.trim().replace(/[？?。!！]+$/, '')
  if (trimmed === '') return null
  if (/^(?:查看|列出|看看|我的)?(?:到期|续费)(?:事项|提醒|清单)(?:有哪些)?$/.test(trimmed)) {
    return { kind: 'expiry-list' }
  }
  const done = /^(?:已续费|续费完成|已续|续了|已完成到期|到期已完成)\s*[:：]?\s*(.+)$/.exec(trimmed)
  if (done !== null) {
    const query = done[1]!.trim()
    if (query !== '' && query.length <= 60) return { kind: 'expiry-done', query }
  }
  const remove = /^(?:删除|取消|移除)(?:到期事项|续费事项|到期提醒)\s*[:：]?\s*(.+)$/.exec(trimmed)
  if (remove !== null) {
    const query = remove[1]!.trim()
    if (query !== '' && query.length <= 60) return { kind: 'expiry-delete', query }
  }
  const create = EXPIRY_CREATE_PREFIX.exec(trimmed)
  if (create !== null) return parseExpiryCreate(create[1]!, wall)
  return null
}

const WATCH_CREATE_PREFIX = /^(?:订阅网页|网页订阅|网页监控|添加网页监控|监控网页|添加网页订阅|订阅监控)\s*[:：]?\s*(.+)$/
const WATCH_URL_RE = /https?:\/\/[^\s]+/i

export function parseWatchCreate(rest: string): { name: string; url: string; intervalMinutes: number } | null {
  const urlMatch = WATCH_URL_RE.exec(rest)
  if (urlMatch === null) return null
  const url = urlMatch[0]!.replace(/[，,。；;]+$/, '')
  let intervalMinutes = 60
  const interval = /每\s*(\d+)\s*(分钟|小时)/.exec(rest)
  if (interval !== null) {
    const amount = Number(interval[1])
    if (!Number.isInteger(amount) || amount <= 0) return null
    intervalMinutes = interval[2] === '小时' ? amount * 60 : amount
  } else if (/每小时/.test(rest)) {
    intervalMinutes = 60
  }
  if (intervalMinutes < 5) intervalMinutes = 5
  if (intervalMinutes > 1440) intervalMinutes = 1440
  let name = rest.replace(urlMatch[0], ' ')
  name = name.replace(/每\s*\d+\s*(?:分钟|小时)/g, ' ').replace(/每小时/g, ' ')
  name = name.replace(/^[\s:：,，;；\-—]+|[\s:：,，;；\-—]+$/g, '').replace(/\s+/g, ' ').trim()
  if (name === '') {
    try {
      name = new URL(url).hostname
    } catch {
      return null
    }
  }
  if (name.length > 60 || url.length > 500) return null
  return { name, url, intervalMinutes }
}

export function matchWatchAction(text: string): DeskMatch | null {
  const trimmed = text.trim().replace(/[？?。!！]+$/, '')
  if (trimmed === '') return null
  if (/^(?:查看|列出|看看|我的)?(?:网页监控|网页订阅|订阅监控)(?:列表|清单)?(?:有哪些)?$/.test(trimmed)) {
    return { kind: 'watch-list' }
  }
  const remove = /^(?:删除|取消|移除)(?:网页监控|网页订阅|订阅监控)\s*[:：]?\s*(.+)$/.exec(trimmed)
  if (remove !== null) {
    const query = remove[1]!.trim()
    if (query !== '' && query.length <= 60) return { kind: 'watch-delete', query }
  }
  const create = WATCH_CREATE_PREFIX.exec(trimmed)
  if (create !== null) {
    const parsed = parseWatchCreate(create[1]!)
    if (parsed !== null) return { kind: 'watch-add', ...parsed }
  }
  return null
}

export function matchDeskAction(text: string, now: Date): DeskMatch | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const proposalConfirm = trimmed.match(/^(?:帮我)?(?:记住|记一下)\s*(.+)$/i)
  if (proposalConfirm !== null) {
    const proposalId = proposalConfirm[1]!.replace(/[。！!]+$/, '').trim()
    if (PROPOSAL_UUID_RE.test(proposalId)) {
      return { kind: 'memory-proposal-confirm', proposalId: proposalId.toLowerCase() }
    }
  }
  const proposalReject = trimmed.match(/^(?:不记|不要记|别记)\s+(.+)$/i)
  if (proposalReject !== null) {
    const proposalId = proposalReject[1]!.replace(/[。！!]+$/, '').trim()
    if (PROPOSAL_UUID_RE.test(proposalId)) {
      return { kind: 'memory-proposal-reject', proposalId: proposalId.toLowerCase() }
    }
  }
  // docs/36 #9: 显式承诺 + 截止时间 → 结构化 commitment(validTo) + J11 到期提醒。
  const commitment = matchCommitmentRemember(trimmed, shanghaiWall(now), now)
  if (commitment !== null) return commitment
  // S-W/S-Y: 无具体时间的显式「记住 X」走 S1 直写；带时间词的留给提醒或模型（F27）。
  const remember = /^(?:帮我)?记住/.test(trimmed)
  // 具体时间：今天/明天/后天/今晚/明早/上午/下午/晚上、周X、每天/每周/每月、N点/N:MM、N月N日。
  const concreteTime = /(今天|明天|后天|今晚|明早|上午|下午|晚上|周[一二三四五六日天]|每(?:天|周|月)|\d{1,2}[点:：]\d{0,2}|\d{1,2}月\d{1,2}日)/
  if (remember && !concreteTime.test(trimmed)) {
    return { kind: 'memory-explicit-remember', text: trimmed }
  }
  const wall = shanghaiWall(now)
  const watch = matchWatchAction(trimmed)
  if (watch !== null) return watch
  const expiry = matchExpiryAction(trimmed, wall)
  if (expiry !== null) return expiry
  const mailRule = matchMailRule(trimmed)
  if (mailRule !== null) return mailRule
  const budget = matchBudget(trimmed, wall)
  if (budget !== null) return budget
  const compose = matchCompose(trimmed, wall, now)
  if (compose !== null) return compose
  const conditional = matchConditionalReminder(trimmed, wall, now)
  if (conditional !== null) return conditional
  const weatherConditional = matchWeatherConditionalReminder(trimmed, wall, now)
  if (weatherConditional !== null) return weatherConditional
  const reminder = matchReminder(trimmed, wall, now)
  if (reminder !== undefined) return reminder
  const water = matchHealthWater(trimmed, wall)
  if (water !== null) return water
  // F27 / F33: explicit "记住…" with a time phrase like "周五下午别给我安排…"
  // is a standing memory rule, not a todo or a task. Commitment and reminder
  // rules above take precedence; everything left still goes to S1 memory write
  // instead of falling through to the model (which may wrongly create a task).
  if (remember) return { kind: 'memory-explicit-remember', text: trimmed }
  return matchTodo(trimmed, wall)
}
