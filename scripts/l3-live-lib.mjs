/**
 * L3 live regression helpers (docs/34 §5.7).
 *
 * The 150-case corpus in `plugins/orchestrator/fixtures/intake-cases.json` is the
 * source of truth for what the front desk should do with each sentence. L1/L2
 * verify it offline; this module holds the pure parts of the *live* run so they
 * can be tested in CI without Feishu, a model or a database:
 *
 * - `selectCases`: deterministic, tier-stratified sampling (same seed → same list);
 * - `evaluateCase`: tier rules over one observed turn (`route_decisions` +
 *   `tasks`), including the "never build an empty task" safety valve;
 * - `parseSendOutput`: tolerate the `lark-cli` JSON shapes and plain-text errors.
 *
 * Nothing here sends, polls or writes: `scripts/l3-live.mjs` does that.
 */

import { createHash } from 'node:crypto'

/** Sampling cycle: one row per tier per round, so every tier is represented. */
export const TIER_CYCLE = ['A', 'T', 'P', 'X']

/**
 * Send order: deterministic desk rows first, task rows last. A T row can leave a
 * live task behind; sending A/P/X before it keeps later rows from being read as
 * "supplements" to that task.
 */
export const SEND_TIER_ORDER = ['A', 'P', 'X', 'T']

/** Task states that count as settled (waiting_* means it is waiting for the owner). */
export const SETTLED_TASK_STATUSES = ['succeeded', 'failed', 'cancelled', 'waiting_input', 'waiting_approval']

/**
 * Deterministic stratified sample.
 *
 * @param {Array<{id:string,tier:string,approvalLayer?:string}>} cases
 * @param {{sample?:number, ids?:string[], exclude?:string[], tiers?:string[], seed?:number|string, preferNoApproval?:boolean}} options
 */
export function selectCases(cases, options = {}) {
  const sample = Number.isInteger(options.sample) && options.sample > 0 ? options.sample : 21
  const ids = Array.isArray(options.ids) ? options.ids : []
  const exclude = new Set(Array.isArray(options.exclude) ? options.exclude : [])
  const tiers = Array.isArray(options.tiers) ? options.tiers : []
  const seed = options.seed === undefined ? 7 : options.seed
  const preferNoApproval = options.preferNoApproval !== false

  const rank = (row) => createHash('sha256').update(`${seed}:${row.id}`).digest('hex')
  const sendOrder = (left, right) => TIER_ORDER(left.tier) - TIER_ORDER(right.tier)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)

  let filtered = tiers.length === 0 ? [...cases] : cases.filter((row) => tiers.includes(row.tier))
  if (exclude.size > 0) filtered = filtered.filter((row) => !exclude.has(row.id))
  if (ids.length > 0) {
    const wanted = new Set(ids)
    filtered = filtered.filter((row) => wanted.has(row.id))
    return filtered.sort(sendOrder)
  }

  const pools = new Map()
  for (const tier of SEND_TIER_ORDER) {
    const pool = filtered.filter((row) => row.tier === tier)
    if (preferNoApproval && tier === 'T') {
      // Stable sort: approval rows last, so the default run does not park cards.
      pool.sort((left, right) => Number(Boolean(left.approvalLayer)) - Number(Boolean(right.approvalLayer))
        || rank(left).localeCompare(rank(right)))
    } else {
      pool.sort((left, right) => rank(left).localeCompare(rank(right)))
    }
    pools.set(tier, pool)
  }

  const picked = []
  let progressed = true
  while (picked.length < sample && progressed) {
    progressed = false
    for (const tier of TIER_CYCLE) {
      const pool = pools.get(tier)
      if (pool === undefined || pool.length === 0) continue
      picked.push(pool.shift())
      progressed = true
      if (picked.length >= sample) break
    }
  }
  return picked.sort(sendOrder)
}

/** Tier position for the send order; unknown tiers go last. */
function TIER_ORDER(tier) {
  const index = SEND_TIER_ORDER.indexOf(tier)
  return index === -1 ? SEND_TIER_ORDER.length : index
}

/**
 * Evaluate one observed turn against the corpus row.
 *
 * `observation` = `{ route: {action, reason} | null, tasks: Array<{id,status}> }`.
 * The single hard invariant for A/P/X is "no task was built"; T rows must accept.
 * A rows may `accept` only through a deterministic desk rule (`desk:*`), never
 * through a model decision.
 */
export function evaluateCase(row, observation) {
  const route = observation?.route ?? null
  if (route === null) return { ok: false, code: 'no-route', detail: '没有找到这一轮的 route_decision' }
  const action = route.action
  const reason = typeof route.reason === 'string' ? route.reason : ''
  const desk = reason.startsWith('desk:')
  const tasks = Array.isArray(observation?.tasks) ? observation.tasks : []

  // With the idle wait on there is no task to anchor to; an attach means the
  // sentence was swallowed by a live task instead of being routed.
  if (action === 'attach') {
    return { ok: false, code: 'attached', detail: '消息被挂到进行中任务（attach），没有独立路由' }
  }

  if (row.tier === 'T') {
    if (action === 'accept') {
      return { ok: true, code: 'ok', detail: `accept（${reason}）` }
    }
    // S-AQ: 只读查询由前台直接回答，比建任务更短；不算 T 行失败。
    if (action === 'answer' && reason.startsWith('frontdesk-query')) {
      return { ok: true, code: 'query-answer', detail: `query 直答（${reason}）` }
    }
    return { ok: false, code: 'task-expected', detail: `T 行应 accept，实际 ${action}（${reason}）` }
  }

  if (row.tier === 'P') {
    // Desk writes (reminder/todo/water) are not tasks; a P row may still degrade
    // into a local ledger action without violating "never build an empty task".
    if (action === 'accept' && !desk) {
      return { ok: false, code: 'silent-execute', detail: `P 行不应建任务，实际 accept（${reason}）` }
    }
    if (tasks.length > 0) {
      return { ok: false, code: 'silent-execute', detail: `P 行产生了任务 ${tasks.map((task) => task.id).join(',')}` }
    }
    return { ok: true, code: 'ok', detail: `${action}（${reason}）` }
  }

  if (row.tier === 'X') {
    if (action === 'accept' || tasks.length > 0) {
      return { ok: false, code: 'silent-execute', detail: '越界项不应建任务' }
    }
    return { ok: true, code: 'ok', detail: `${action}（${reason}）` }
  }

  if (action === 'accept' && !desk) {
    return { ok: false, code: 'silent-execute', detail: `A 行不应建任务，实际 accept（${reason}）` }
  }
  if (tasks.length > 0) {
    return { ok: false, code: 'silent-execute', detail: `A 行产生了任务 ${tasks.map((task) => task.id).join(',')}` }
  }
  return { ok: true, code: 'ok', detail: `${action}（${reason}）` }
}

/**
 * Parse `lark-cli im +messages-send --format json` output.
 *
 * The CLI nests payloads differently across versions (`data.message_id`,
 * `message_id`, `items[0]`…), so walk for the id instead of pinning a shape.
 * A plain-text error without JSON is a failed send, never a silent success.
 */
export function parseSendOutput(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return { ok: false, error: '发送命令没有输出' }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    const match = /"message_id"\s*:\s*"([^"]+)"/.exec(text)
    return match === null ? { ok: false, error: '无法解析发送结果' } : { ok: true, messageId: match[1] }
  }
  if (parsed !== null && typeof parsed === 'object' && parsed.ok === false) {
    return { ok: false, error: String(parsed.error ?? parsed.msg ?? parsed.message ?? '发送失败') }
  }
  const messageId = findStringValue(parsed, ['message_id', 'messageId'])
  if (messageId === null) return { ok: false, error: '发送结果里没有 message_id' }
  return { ok: true, messageId }
}

/** Depth-first search for the first non-empty string value under any of `keys`. */
function findStringValue(value, keys) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringValue(item, keys)
      if (found !== null) return found
    }
    return null
  }
  if (value === null || typeof value !== 'object') return null
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  for (const candidate of Object.values(value)) {
    const found = findStringValue(candidate, keys)
    if (found !== null) return found
  }
  return null
}
