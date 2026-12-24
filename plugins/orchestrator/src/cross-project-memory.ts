/**
 * P-MEM-3: route stickiness from body mentions must not imply cross-project memory recall.
 * Deterministic refusal before the decision model (S1), aligned with 08 §七 #3.
 */

/** Task-routing phrasing (P-05); do not treat as a cross-project fact question. */
const TASK_MENTION_RE = /那个|这个|点着|不对|坏了|修一下|改一下|看下|查一下|排查|部署|重启|列表页|页面/

const FACT_QUESTION_RE = /[?？]|是什么|什么是|用什么|哪个|哪些|多少|有没有|监听的|用的什么|数据库|端口/

export function isCrossProjectFactQuestion(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  if (TASK_MENTION_RE.test(trimmed)) return false
  return FACT_QUESTION_RE.test(trimmed)
}

export function crossProjectMemoryRefusalText(
  routeProjectName: string | null,
  memoryProjectName: string | null,
): string {
  const target = routeProjectName?.trim() ?? '那个项目'
  const current = memoryProjectName?.trim() ?? ''
  if (current === '') {
    return `查 ${target} 的项目事实需要先切换上下文，请发「/use ${target}」或「在 ${target} 项目里…」。`
  }
  return `当前长期记忆上下文在 ${current}；查 ${target} 的项目事实请先「/use ${target}」或「在 ${target} 项目里…」，我不会用别的项目的记录回答。`
}
