/**
 * 前台只读查询白名单（Slice S-U，docs/34 §四 `frontdesk.query-tier`）。
 *
 * 第 8 动作 `query` 只能点这 5 个工具：参数键在这里闭合（未登记键一律
 * 拒绝），值只做**粗校验**（类型与范围），真正的细校验留在端口/包内校验器
 * （finance / health / home 的 `validate*`）——提示与端口是同一条链，不在
 * 前台重写业务规则。
 *
 * 三条硬约束（改这个文件前先读）：
 *
 * - 只有 `R0`（纯只读，无写入副作用）能登记；数量 ≤5，名称唯一。
 *   读本地 SQLite（S-U）与只读 IMAP（S-Z `mail_lookup`，一次登录、不发送/
 *   不删除/不标已读）都算 R0。
 * - 每个工具的参数键全部显式登记；缺省键就是「不允许」。
 * - 这里不执行任何查询，也不 import 任何存储包：白名单必须能被前台与单测
 *   同时加载，不拖数据库。
 */

/** 参数值的粗校验规则：只判类型与范围，不判业务语义。 */
export type QueryArgRule =
  /** `YYYY-MM-DD` 且必须是真日期。 */
  | { kind: 'date' }
  /** 整数（不接受字符串），闭区间。 */
  | { kind: 'int'; min: number; max: number }
  /** 枚举字面量。 */
  | { kind: 'enum'; values: readonly string[] }
  /** 布尔；不接受字符串 `"true"`。 */
  | { kind: 'bool' }
  /** 1..n 字的短文本。 */
  | { kind: 'text'; max: number }

export interface QueryToolSpec {
  /** 中文名，只用于降级话术（「这项查询需要「日程」能力…」）。 */
  label: string
  /** S-U 只允许 R0。 */
  risk: 'R0'
  /** 允许的参数键 → 粗校验规则；未登记的键是错误，不是忽略。 */
  args: Readonly<Record<string, QueryArgRule>>
  /**
   * 端口超时（毫秒）。缺省 2000ms；走网络/子进程的工具（`mail_lookup`）
   * 单独放宽，避免把「慢」当成「失败」。
   */
  timeoutMs?: number
  /**
   * 提示词里的解释句。缺省按 `args` 自动生成参数摘要；需要补充副作用与
   * 上限（「只读、最多 3 封」）时用它覆盖。
   */
  hint?: string
}

/** 5 个只读工具；顺序即提示词里的展示顺序。 */
export const FRONT_DESK_QUERY_TOOLS = [
  'calendar_events',
  'finance_report',
  'health_summary',
  'pantry_list',
  'mail_lookup',
] as const

export type FrontDeskQueryTool = (typeof FRONT_DESK_QUERY_TOOLS)[number]

/** 白名单上限：再大就不是「单跳只读」而是工具面了。 */
export const MAX_QUERY_TOOLS = 5

/** 端口超时缺省值（S-U 的 2s 口径）。 */
export const DEFAULT_QUERY_TIMEOUT_MS = 2_000

const DAYS_1_31: QueryArgRule = { kind: 'int', min: 1, max: 31 }

export const QUERY_TOOL_SPECS: Readonly<Record<FrontDeskQueryTool, QueryToolSpec>> = {
  calendar_events: {
    label: '日程',
    risk: 'R0',
    args: {
      from: { kind: 'date' },
      days: DAYS_1_31,
    },
  },
  finance_report: {
    label: '记账汇总',
    risk: 'R0',
    args: {
      from: { kind: 'date' },
      to: { kind: 'date' },
      groupBy: { kind: 'enum', values: ['category', 'week', 'day'] },
      category: { kind: 'text', max: 32 },
    },
  },
  health_summary: {
    label: '健康汇总',
    risk: 'R0',
    args: {
      days: DAYS_1_31,
    },
  },
  pantry_list: {
    label: '食材清单',
    risk: 'R0',
    args: {
      expiringDays: { kind: 'int', min: 1, max: 365 },
    },
  },
  mail_lookup: {
    label: '邮件',
    risk: 'R0',
    // 一次 IMAP 登录里搜索 + 读前 3 封正文，比本地 SQLite 慢一个量级。
    timeoutMs: 15_000,
    args: {
      query: { kind: 'text', max: 60 },
      days: { kind: 'int', min: 1, max: 90 },
      limit: { kind: 'int', min: 1, max: 3 },
      // Slice S-AL（L3 L19）: IMAP 标准旗标，只读查询也能表达「未读 / 星标」。
      unread: { kind: 'bool' },
      flagged: { kind: 'bool' },
    },
    hint: '关键词 / 未读 / 星标查邮件，只读，最多 3 封，返回正文摘录（≤1200 字/封）；'
      + '参数 query（可选）、days（1..90，默认 7）、limit（1..3）、unread、flagged；'
      + 'query 为空时至少要给 unread 或 flagged',
  },
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000
/** 上海固定 UTC+8，无夏令时；用纯算术避免依赖宿主时区。 */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000

function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function checkArg(key: string, rule: QueryArgRule, value: unknown): string | null {
  switch (rule.kind) {
    case 'date':
      return typeof value === 'string' && isIsoDate(value) ? null : `${key} 必须是 YYYY-MM-DD`
    case 'int':
      // 字符串数字不接受：模型偶尔把 days 写成 "7"，那说明提示漂移了。
      return typeof value === 'number' && Number.isInteger(value) && value >= rule.min && value <= rule.max
        ? null
        : `${key} 必须是 ${rule.min}..${rule.max} 的整数`
    case 'enum':
      return typeof value === 'string' && rule.values.includes(value)
        ? null
        : `${key} 只能是 ${rule.values.join(' / ')}`
    case 'bool':
      return typeof value === 'boolean' ? null : `${key} 必须是 true 或 false`
    case 'text': {
      if (typeof value !== 'string') return `${key} 必须是字符串`
      const trimmed = value.trim()
      if (trimmed === '' || trimmed.length > rule.max) return `${key} 必须是 1..${rule.max} 字`
      return null
    }
  }
}

export type QueryArgsCheck =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; reason: 'query-args-invalid'; detail: string }

/** 上海今天减去 `days - 1` 天（含今天共 `days` 天），返回 `YYYY-MM-DD`。 */
function shanghaiSince(days: number, now: Date): string {
  return new Date(now.getTime() + SHANGHAI_OFFSET_MS - (days - 1) * DAY_MS).toISOString().slice(0, 10)
}

/**
 * 按白名单校验一次 `query.args`：未登记工具、未登记键、类型不符都失败。
 *
 * 返回的默认值填充只有一处例外：`mail_lookup` 的 `days` 由提示词教给模型，
 * 端口收的是 `since`，所以在这里换算成上海日期再交给端口（其余工具原样透传，
 * 默认值仍属于端口，例如 `days` 缺省 7）。
 */
export function validateQueryArgs(
  tool: string,
  args: Record<string, unknown>,
  now: Date = new Date(),
): QueryArgsCheck {
  const spec = isQueryTool(tool) ? QUERY_TOOL_SPECS[tool] : null
  if (spec === null) {
    return { ok: false, reason: 'query-args-invalid', detail: `未登记的工具 ${tool}` }
  }
  for (const key of Object.keys(args)) {
    if (!(key in spec.args)) {
      return { ok: false, reason: 'query-args-invalid', detail: `未登记的键 ${key}` }
    }
  }
  for (const [key, rule] of Object.entries(spec.args)) {
    const value = args[key]
    if (value === undefined || value === null) continue
    const detail = checkArg(key, rule, value)
    if (detail !== null) return { ok: false, reason: 'query-args-invalid', detail }
  }
  const out = { ...args }
  if (tool === 'mail_lookup') {
    // S-AL: 「未读/星标」可以不带关键词，但不能什么条件都不给（会变成全量扫描）。
    const hasQuery = typeof out.query === 'string' && out.query.trim() !== ''
    const hasFlag = out.unread === true || out.flagged === true
    if (!hasQuery && !hasFlag) {
      return { ok: false, reason: 'query-args-invalid', detail: 'mail_lookup 需要 query 或 unread/flagged 至少一项' }
    }
    const days = out.days
    delete out.days
    // 模型只给天窗口；含今天共 days 天。没给 days 就不填 since，由端口取默认窗口。
    if (typeof days === 'number') out.since = shanghaiSince(days, now)
  }
  return { ok: true, args: out }
}

export function isQueryTool(tool: string): tool is FrontDeskQueryTool {
  return (FRONT_DESK_QUERY_TOOLS as readonly string[]).includes(tool)
}

/** 中文名；未知工具原样返回（审计里能看见是哪个名字出问题）。 */
export function queryToolLabel(tool: string): string {
  return isQueryTool(tool) ? QUERY_TOOL_SPECS[tool].label : tool
}

/** 单跳查询的端口超时：缺省 2s，`mail_lookup` 15s（一次 IMAP 登录）。 */
export function queryToolTimeout(tool: string): number {
  return isQueryTool(tool) ? QUERY_TOOL_SPECS[tool].timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS : DEFAULT_QUERY_TIMEOUT_MS
}

/** 白名单工具名（`queryTools` 的默认值与提示词清单共用）。 */
export function queryToolNames(): readonly string[] {
  return FRONT_DESK_QUERY_TOOLS
}

/**
 * 启动 / 单测自检：只允许 R0、数量 ≤5、名称唯一。返回问题清单（空 = 通过），
 * 供启动日志与套件共用；不在 import 期抛错，避免一个拼写错误让整包无法加载。
 */
export function queryToolRegistryProblems(): string[] {
  const problems: string[] = []
  if (FRONT_DESK_QUERY_TOOLS.length > MAX_QUERY_TOOLS) {
    problems.push(`工具数量 ${FRONT_DESK_QUERY_TOOLS.length} 超过上限 ${MAX_QUERY_TOOLS}`)
  }
  const seen = new Set<string>()
  for (const name of FRONT_DESK_QUERY_TOOLS) {
    const spec = QUERY_TOOL_SPECS[name]
    if (spec.risk !== 'R0') problems.push(`${name}: 风险 ${spec.risk} 不是 R0`)
    if (name.trim() === '') problems.push('存在空工具名')
    if (seen.has(name)) problems.push(`${name}: 名称重复`)
    seen.add(name)
  }
  return problems
}
