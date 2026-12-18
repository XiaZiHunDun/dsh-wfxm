/**
 * 模型故障的可解释化（切片 S-AY）。
 *
 * 2026-12-17 真机事故：minimax-cn 的 Token Plan 用量耗尽后，前台连续三条都只回
 * 「这条我先记下了，但这次没能可靠地判断该怎么做」——reason 是
 * `orchestrator-fallback: decision-failed: front-desk decision returned no text`，
 * owner 看不出要充值。本模块把「模型侧失败」收敛成一组稳定码：回执说清原因与
 * 下一步，`route_decisions.reason` 只写 `orchestrator-fallback: model-*`，
 * `scripts/health-alert.mjs` 再按这个前缀计数告警。
 *
 * 分工：
 *
 * - `classifyModelFailure` 只认事实（message / provider code / HTTP status），
 *   不做重试决策；
 * - `classifyTurnFailure` 从 SDK 的 `turn/end` 事件里取 `LlmFailure`；
 * - `modelFailureOf` 让调用方对任意异常只做一次归一；
 * - `MODEL_FAILURE_REPLIES` 是唯一面向用户的文案来源，未知错误绝不猜原因。
 */

/** 稳定分类码；`model-` 前缀也是健康告警的计数口径。 */
export const MODEL_FAILURE_KINDS = [
  'model-quota',
  'model-auth',
  'model-rate-limited',
  'model-overloaded',
  'model-timeout',
  'model-unavailable',
  'model-empty',
  'model-error',
] as const

export type ModelFailureKind = (typeof MODEL_FAILURE_KINDS)[number]

export interface ModelFailure {
  kind: ModelFailureKind
  /** provider 中立码或上游原始码；没有时 `null`。 */
  code: string | null
  /** 上游 HTTP 状态；没有时 `null`。 */
  status: number | null
  /** 原始失败文本，只进日志，不原样回给用户。 */
  message: string
}

export interface ModelFailureInput {
  message: string
  code?: string | null
  status?: number | null
}

/**
 * 面向用户的可执行文案。每种失败都必须回答两件事：发生了什么、owner 该做什么。
 * 这些句子取代 `DEGRADED_REPLY`，只在模型侧失败时使用；解析/策略失败仍走原兜底。
 */
export const MODEL_FAILURE_REPLIES: Record<ModelFailureKind, string> = {
  'model-quota':
    '模型额度已用尽（当前供应商的用量上限）。请充值或升级套餐后重发这条；这次的消息没有丢。',
  'model-auth':
    '模型凭据不可用（鉴权失败）。请检查模型 API Key 是否过期或权限不足，修好后重发这条。',
  'model-rate-limited':
    '模型暂时限流（请求过于频繁）。请等几十秒再发一次；这条没有丢。',
  'model-overloaded':
    '模型服务当前过载。请稍后再发一次；这条没有丢。',
  'model-timeout':
    '模型响应超时。这条没有丢，可以直接再发一次；如果连续超时，请检查上游服务。',
  'model-unavailable':
    '模型服务暂时不可用（连接或上游错误）。这条没有丢；请稍后重发，并检查模型网关与网络。',
  'model-empty':
    '模型这次没有返回内容。这条没有丢，请再发一次；连续出现请检查模型服务。',
  'model-error':
    '模型请求失败。这条没有丢；请稍后重发，并检查上游模型服务的错误码。',
}

export function modelFailureReply(kind: ModelFailureKind): string {
  return MODEL_FAILURE_REPLIES[kind]
}

const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED'])
const AUTH_CODES = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])
const RATE_CODES = new Set(['RATE_LIMIT', 'RATE_LIMITED'])
const OVERLOADED_CODES = new Set(['OVERLOADED'])
const TIMEOUT_CODES = new Set(['TIMEOUT', 'ETIMEDOUT'])
const EMPTY_CODES = new Set(['EMPTY_RESPONSE'])
const UNAVAILABLE_CODES = new Set(['TRANSPORT', 'SERVER', 'NO_ADAPTER', 'PI_AI_ERROR'])

const QUOTA_MESSAGE =
  /token[\s_-]*plan|用量上限|额度|配额|余额|insufficient[\s_-]+(?:quota|balance|credits?)|quota[\s_-]+(?:exceeded|exhausted|reached)|exceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?quota|out[\s_-]+of[\s_-]+(?:credits?|budget)|2056/i
const AUTH_MESSAGE =
  /unauthorized|invalid[\s_-]*api[\s_-]*key|authentication|permission[\s_-]*(?:denied|error)|鉴权|凭据|密钥无效|401|403/i
const RATE_MESSAGE = /rate[\s_-]*limit|too many requests|请求过于频繁|限流|429/i
const OVERLOADED_MESSAGE = /overloaded|server is busy|服务过载|529/i
const TIMEOUT_MESSAGE = /timed?\s*out|timeout|超时/i
const EMPTY_MESSAGE = /returned no text|empty response|no content|没有返回内容/i
const UNAVAILABLE_MESSAGE =
  /fetch failed|ECONN[A-Z]+|EAI_AGAIN|ENOTFOUND|network|connection|socket|transport|premature close|other side closed|502|503|504|server error/i

/** 从 `dsh run error <CODE>: …` 这类字符串里取回 provider 中立码。 */
const EMBEDDED_CODE =
  /\b(QUOTA|ACCOUNT_QUOTA|QUOTA_EXCEEDED|RATE_LIMIT|RATE_LIMITED|AUTH|INVALID_CREDENTIAL|MISSING_CREDENTIAL|OVERLOADED|TIMEOUT|ETIMEDOUT|EMPTY_RESPONSE|TRANSPORT|SERVER|NO_ADAPTER|PI_AI_ERROR)\b/

function normalizedCode(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed.toUpperCase()
}

function embeddedCode(message: string): string | null {
  const direct = message.match(EMBEDDED_CODE)
  if (direct !== null) return direct[1] ?? null
  if (/rate_limit_error/i.test(message)) return 'RATE_LIMIT'
  if (/authentication_error|permission_error/i.test(message)) return 'AUTH'
  if (/overloaded_error/i.test(message)) return 'OVERLOADED'
  if (/api_error/i.test(message)) return 'SERVER'
  return null
}

/**
 * 把事实归一成稳定码；无法确认是模型侧失败时返回 `null`，调用方继续用原兜底。
 * 顺序即优先级：配额先于限流（上游常把配额耗尽包成 `rate_limit_error`）。
 */
export function classifyModelFailure(input: ModelFailureInput): ModelFailure | null {
  const message = input.message.trim()
  const code = normalizedCode(input.code) ?? embeddedCode(message)
  const status =
    typeof input.status === 'number' && Number.isFinite(input.status) ? input.status : null
  const base = { code, status, message }

  if (code !== null && QUOTA_CODES.has(code)) return { kind: 'model-quota', ...base }
  if (QUOTA_MESSAGE.test(message)) return { kind: 'model-quota', ...base }

  if (code !== null && AUTH_CODES.has(code)) return { kind: 'model-auth', ...base }
  if (status === 401 || status === 403 || AUTH_MESSAGE.test(message)) {
    return { kind: 'model-auth', ...base }
  }

  if (code !== null && OVERLOADED_CODES.has(code)) return { kind: 'model-overloaded', ...base }
  if (status === 529 || OVERLOADED_MESSAGE.test(message)) {
    return { kind: 'model-overloaded', ...base }
  }

  if (code !== null && RATE_CODES.has(code)) return { kind: 'model-rate-limited', ...base }
  if (status === 429 || RATE_MESSAGE.test(message)) {
    return { kind: 'model-rate-limited', ...base }
  }

  if (code !== null && TIMEOUT_CODES.has(code)) return { kind: 'model-timeout', ...base }
  if (TIMEOUT_MESSAGE.test(message)) return { kind: 'model-timeout', ...base }

  if (code !== null && EMPTY_CODES.has(code)) return { kind: 'model-empty', ...base }
  if (EMPTY_MESSAGE.test(message)) return { kind: 'model-empty', ...base }

  if (code !== null && UNAVAILABLE_CODES.has(code)) return { kind: 'model-unavailable', ...base }
  if ((status !== null && status >= 500) || UNAVAILABLE_MESSAGE.test(message)) {
    return { kind: 'model-unavailable', ...base }
  }

  return null
}

/** 任意异常 → 分类结果；不是模型侧失败就是 `null`。 */
export function modelFailureOf(error: unknown): ModelFailure | null {
  const known = asModelFailure(error)
  if (known !== null) return known
  return classifyModelFailure({ message: error instanceof Error ? error.message : String(error) })
}

/** 抛给上层的分类错误；`message` 保留原始文本，方便日志和既有断言继续匹配。 */
export class ModelFailureError extends Error {
  readonly failure: ModelFailure

  constructor(failure: ModelFailure) {
    super(failure.message === '' ? failure.kind : `${failure.kind}: ${failure.message}`)
    this.name = 'ModelFailureError'
    this.failure = failure
  }
}

export function modelFailureError(failure: ModelFailure): ModelFailureError {
  return new ModelFailureError(failure)
}

export function asModelFailure(error: unknown): ModelFailure | null {
  if (error instanceof ModelFailureError) return error.failure
  const candidate = (error as { failure?: unknown } | null)?.failure
  if (candidate === null || typeof candidate !== 'object') return null
  const kind = (candidate as { kind?: unknown }).kind
  if (typeof kind !== 'string') return null
  if (!(MODEL_FAILURE_KINDS as readonly string[]).includes(kind)) return null
  return candidate as ModelFailure
}

/** SDK 事件的最小结构；避免本包直接依赖 `@deepseek-ai/dsh-session`。 */
export interface TurnEventLike {
  type?: unknown
  data?: unknown
}

interface TurnEndError {
  reason?: {
    kind?: unknown
    error?: { message?: unknown; code?: unknown; status?: unknown }
  }
}

/**
 * 从本轮事件里取最后一次 `turn/end → reason.kind === 'error'` 的 `LlmFailure`。
 * 有错误事件但码不认识时给 `model-error`，仍然说清「不是你没说清，是模型失败了」。
 */
export function classifyTurnFailure(events: readonly TurnEventLike[]): ModelFailure | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'turn/end') continue
    const data = event.data as TurnEndError | undefined
    const reason = data?.reason
    if (reason === undefined || reason.kind !== 'error') continue
    const error = reason.error ?? {}
    const message = typeof error.message === 'string' ? error.message : 'model turn failed'
    const code = typeof error.code === 'string' ? error.code : null
    const status = typeof error.status === 'number' ? error.status : null
    return classifyModelFailure({ message, code, status }) ?? {
      kind: 'model-error',
      code,
      status,
      message,
    }
  }
  return null
}
