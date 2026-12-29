/**
 * 「这条消息是在补充活跃任务，还是另起一件新事」的确定性判定（15 §9.6）。
 *
 * `waiting_input` 的任务已经停下等 owner 回答，它不像 `running` 的任务那样会在
 * 下一轮把 inbox 里的输入消费掉。把一条无关的新请求排进它的 inbox，这条请求就
 * 永远没人执行（2026-12-11 实测：等输入的任务把后续请求吞掉，owner 以为已经派单）。
 * 所以只有读起来像「补充/回答」的消息才锚定到它；其余留给调用方回一句明确提示。
 *
 * 判定刻意保守：误判成「不是补充」的代价是 owner 多发一条「停止 X」；误判成
 * 「补充」的代价是请求被静默吞掉。
 */

/** 新请求的开头：中文习惯里的祈使句或「另起一件事」。 */
const NEW_REQUEST_HEAD = /^\s*(?:帮我|帮忙|麻烦|请|给我|再|另外|还有|顺便|换个|重新|新任务)/
/** 正文里显式另起任务。 */
const NEW_REQUEST_ANY = /(?:新任务|另一个任务|另一件事|换个任务|重新开一个|开一个新|另起|单独|重开|与上一条无关|和上一条无关)/
/** 一封「回答」很少超过这个长度；超长正文更像在描述一件新事情。 */
export const MAX_SUPPLEMENT_CHARS = 200

/**
 * 前台/项目控制句（2026-12-29 真机）：任务运行中发「现在在哪个项目？」「切到 X 项目」
 * 被当成补充指令 attach 并重启任务。它们不是对任务的补充，必须交回前台独立回答。
 * 只认整句形态，避免误伤「改成 80%」这类真正的补充。
 */
const PROJECT_QUERY = /^(?:请问)?\s*(?:现在|当前|目前)?\s*(?:我|我们)?\s*(?:是)?\s*(?:在)?\s*(?:哪个|哪一个|什么)\s*项目(?:里|中|下)?\s*(?:呢)?\s*[？?。！!]*$/
const PROJECT_STATUS = /^(?:请问)?\s*(?:现在|当前|目前)?\s*(?:的)?\s*项目\s*(?:是|叫|为)?\s*(?:什么|哪个|哪一个|啥)\s*(?:呢)?\s*[？?。！!]*$/
const PROJECT_SWITCH = /^(?:请|帮我|麻烦)?\s*(?:切到|切换到|换到|改到|用|到)\s*([^\s，,。:：]{1,40}?)\s*(?:项目|project)(?:里|中|下)?\s*(?:吧)?\s*[。！!]?$/i
const PROJECT_SWITCH_TO = /^(?:请|帮我|麻烦)?\s*(?:切换|换|切|改)\s*项目\s*(?:到|为|成)\s*([^\s，,。:：]{1,40}?)\s*[。！!]?$/i

export type ProjectControlMatch =
  | { kind: 'project-query' }
  | { kind: 'project-switch'; target: string }

/** 识别项目查询/切换句；不是这两类时返回 null。 */
export function matchProjectControl(text: string | null | undefined): ProjectControlMatch | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  if (PROJECT_QUERY.test(trimmed) || PROJECT_STATUS.test(trimmed)) return { kind: 'project-query' }
  const switchMatch = PROJECT_SWITCH.exec(trimmed) ?? PROJECT_SWITCH_TO.exec(trimmed)
  if (switchMatch !== null && switchMatch[1] !== undefined && switchMatch[1].trim() !== '') {
    return { kind: 'project-switch', target: switchMatch[1].trim() }
  }
  return null
}

export function isSupplementForLiveInput(text: string, status: string): boolean {
  const trimmed = text.trim()
  // 控制/查询句不是补充：无论任务处于什么状态都交回前台，避免 attach 重启。
  if (trimmed !== '' && matchProjectControl(trimmed) !== null) return false
  // running / paused：任务下一轮会带走 inbox 里的输入，这是 single-live 的设计。
  // queued 与 waiting_input 不同：它们不会马上消费输入，把一件无关的新事并进去
  // 只会静默改写意图（2026-12-21 实测：说「另起一件互不相关的事」仍被并入）。
  if (status !== 'waiting_input' && status !== 'queued') return true
  if (trimmed === '') return true
  // 显式「另起 / 新任务 / 与上一条无关」在任何一种未开始状态下都不算补充。
  if (NEW_REQUEST_ANY.test(trimmed)) return false
  // 排队中：弱开头（再/请/帮我）仍视为补充——「再查一下内存」就是补充。
  if (status === 'queued') return true
  if (NEW_REQUEST_HEAD.test(trimmed)) return false
  return trimmed.length <= MAX_SUPPLEMENT_CHARS
}
