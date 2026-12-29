/**
 * docs/23 §3.5 / §5.3：管家（L2）的只读边界。
 *
 * 管家只通过这两个端口读事实，端口上没有写方法：
 *
 * - `DeskReadPort` —— ⑤ 的任务 / 回执只读子集（活任务绑定、任务摘要、回执）。
 *   ⑤ 的写能力在 `TaskPort`，不在管家手上（FR-B4）；管家也不再 import
 *   `TaskStore`，所以「顺手 createTask」在类型层就写不出来。
 * - `MemoryReadPort` —— ⑥ 的记忆召回：每轮一次、只读、带来源；缺端口与端口
 *   抛错都渲染显式的「本次无长期记忆」（AR13），不会看起来像「没有历史」。
 *
 * 形状是结构化声明而不是共享包类型（AR32）：宿主可以把 ⑤ 的 store 直接传进来
 * （它结构上满足这个子集），⑥ 侧同形实现见 `createMemoryReadPort`。
 */

import type { MemoryFactView } from './context-pack.js'

/** `task_threads` 绑定行里管家用得上的那一个字段。 */
export interface DeskTaskBinding {
  taskId: string
}

/** 任务里管家要渲染的部分（活任务摘要 + 提交时冻结的项目）。 */
export interface DeskTaskView {
  id: string
  status: string
  intent: string
  projectId: string | null
  /** 任务短号；`null` 表示还没分配（渲染时省略）。 */
  taskRef: string | null
}

/** 回执里管家要转述的部分：结论 + 语义 + 证据位。 */
export interface DeskReceiptView {
  summary: string
  /** `ready` / `failed` / `dropped`；别的值由管家按「没有状态」处理。 */
  outcome?: string
  evidenceRefs: readonly string[]
}

/**
 * ⑤ 的只读子集。三个方法都是 sync 读，没有一处在写库；少了任何一个，
 * 类型检查就会在装配处报错，而不是运行到一半才发现。
 */
export interface DeskReadPort {
  listTaskThreads(filter: { threadId: string; liveOnly?: boolean }): DeskTaskBinding[]
  getTask(taskId: string): DeskTaskView | null
  listReceipts(taskId: string): DeskReceiptView[]
  /**
   * T-D11: 任务最后一次进 `paused` 的原因（⑤ 的 `task.paused` 事件）。有端口时
   * 管家据此判断这次暂停还能不能续跑；没有端口按「原因未知」处理（不放行）。
   */
  pauseReason?(taskId: string): string | null
}

export interface MemoryReadSearchOptions {
  /** Turn ledger key for MemoryAssembler persistence (docs/36 §4.3). */
  ledgerKey?: string
}

/** ⑥ 的记忆召回端口（docs/23 §3.5 `MemoryPort` 的只读子集）。 */
export interface MemoryReadPort {
  /**
   * 与当前问题相关的事实；`projectId` 为 null 时只读全局事实。
   * 异步以便 `agent-rag` 等网络后端接入；同步实现也可返回 Promise。
   */
  search(
    query: string,
    projectId: string | null,
    options?: MemoryReadSearchOptions,
  ): Promise<readonly MemoryFactView[]> | readonly MemoryFactView[]
}

/** 显式「记住 X」S1 直写（与 auto-capture direct 同门；不经任务层 / headless）。 */
export interface MemoryExplicitCapturePort {
  rememberFromChat(input: {
    text: string
    projectId: string | null
    /** docs/36 #9: explicit commitment with `validTo` (agent-rag only). */
    kind?: 'preference' | 'commitment'
    validTo?: string
  }): Promise<{
    action: string
    reason?: string
    factId?: string | null
  }>
}

/** G5: owner 在聊天里「记住/不记 \<proposalId\>」时的 S1 写路径（不经任务层）。 */
export interface MemoryProposalPort {
  resolve(input: {
    proposalId: string
    decision: 'confirm' | 'reject'
  }): Promise<{
    resolved: boolean
    status: string
    factId: string | null
    reason: string
  }>
}
