/**
 * docs/25 L4-D2：dsh 内置工具的代码级风险基线。
 *
 * 本仓自己的工具在各自包里导出 `*_TOOL_RISK`（由 `scripts/verify-tool-manifest.mjs`
 * 守着，`scripts/sync-tool-risk.mjs` 汇总成 `plugin-tools.ts`）；dsh 自带的内置工具
 * 没有登记入口，它们的风险此前只写在 docs/17 §4.1，运行期无从对账——这就是
 * 「内置工具没有代码级风险基线」的缺口。本表把那份设计清单落到代码，并成为
 * `rules.ts` 里 R0 闸门与「未登记工具」判定的唯一依据。
 *
 * 取值口径与 docs/17 §4.1 一致：
 *
 * - `R0` 只读或只在会话内留痕（读文件 / 检索 / 规划 todo / 查会话 / 问 owner）；
 * - `R1` 有副作用，但被工作区、沙箱或会话边界收住（写文件、shell、终端、调度、
 *   子代理控制）——`bash` / `pwsh` 的只读命令在 R0 里仍然放行，写命令由
 *   `writesThroughShell` 单独拦；
 * - 本表没有 R2/R3：内置工具里没有「发外部消息 / 动生产服务」这类不可逆动作，
 *   域 B 的 shell 由沙箱与 `bash.denyPatterns` 另行处理。
 *
 * 名字取自 dsh 0.2.1-rc.2 实际挂载的工具包（`dsh-tool-*`），新增内置工具时补一行。
 */
export type ToolRisk = 'R0' | 'R1' | 'R2' | 'R3'

/** `read` / `write` / `shell` 三组会影响既有路径边界与沙箱闸门，`other` 只参与 R0 判定。 */
type BuiltinKind = 'read' | 'write' | 'shell' | 'other'

interface BuiltinBaseline {
  risk: ToolRisk
  kind: BuiltinKind
}

const BUILTINS: Readonly<Record<string, BuiltinBaseline>> = Object.freeze({
  // 文件（@deepseek-ai/dsh-tool-fs、dsh-tool-fs-search）
  read: { risk: 'R0', kind: 'read' },
  read_image: { risk: 'R0', kind: 'read' },
  glob: { risk: 'R0', kind: 'read' },
  grep: { risk: 'R0', kind: 'read' },
  write: { risk: 'R1', kind: 'write' },
  edit: { risk: 'R1', kind: 'write' },
  str_replace_editor: { risk: 'R1', kind: 'write' },
  // 命令（dsh-tool-bash、dsh-tool-pwsh，含 persistent 变体，名字不变）
  bash: { risk: 'R1', kind: 'shell' },
  pwsh: { risk: 'R1', kind: 'shell' },
  // 代码执行传输（ptc 模式的 `run_code`，内部再分发仍逐个过本闸门）
  run_code: { risk: 'R1', kind: 'other' },
  // 检索（dsh-tool-web）
  web_search: { risk: 'R0', kind: 'other' },
  web_fetch: { risk: 'R0', kind: 'other' },
  // 会话内状态（dsh-tool-todo / -goal / -ask-user / -present / -skill）
  todo_write: { risk: 'R0', kind: 'other' },
  create_goal: { risk: 'R0', kind: 'other' },
  get_goal: { risk: 'R0', kind: 'other' },
  update_goal: { risk: 'R0', kind: 'other' },
  ask_user_question: { risk: 'R0', kind: 'other' },
  present: { risk: 'R0', kind: 'other' },
  skill: { risk: 'R0', kind: 'other' },
  // 会话查询（dsh-tool-session-query）
  session_search: { risk: 'R0', kind: 'other' },
  session_trace: { risk: 'R0', kind: 'other' },
  session_event_read: { risk: 'R0', kind: 'other' },
  session_event_search: { risk: 'R0', kind: 'other' },
  session_event_trace: { risk: 'R0', kind: 'other' },
  // 子代理（dsh-tool-subagent、dsh-tool-subagent-control、dsh-tool-ralph）
  list_subagent_models: { risk: 'R0', kind: 'other' },
  list_agents: { risk: 'R0', kind: 'other' },
  send_message: { risk: 'R1', kind: 'other' },
  interrupt_agent: { risk: 'R1', kind: 'other' },
  ralph: { risk: 'R1', kind: 'other' },
  'ralph-loop': { risk: 'R1', kind: 'other' },
  // 终端（dsh-tool-terminal）
  terminal_list: { risk: 'R0', kind: 'other' },
  terminal_read: { risk: 'R0', kind: 'other' },
  terminal_open: { risk: 'R1', kind: 'other' },
  terminal_send: { risk: 'R1', kind: 'other' },
  terminal_signal: { risk: 'R1', kind: 'other' },
  terminal_close: { risk: 'R1', kind: 'other' },
  // 后台任务（dsh-tool-jobs）
  job_list: { risk: 'R0', kind: 'other' },
  job_output: { risk: 'R0', kind: 'other' },
  job_kill: { risk: 'R1', kind: 'other' },
  // 调度（dsh-tool-schedule）：创建/改/删会在宿主留下真实定时任务
  schedule_list: { risk: 'R0', kind: 'other' },
  schedule_create: { risk: 'R1', kind: 'other' },
  schedule_update: { risk: 'R1', kind: 'other' },
  schedule_delete: { risk: 'R1', kind: 'other' },
  // 运行时与工作区（dsh-tool-cordis / -working-directory / -workspace-dependencies）
  cordis_inspect_list: { risk: 'R0', kind: 'other' },
  cordis_inspect_query: { risk: 'R0', kind: 'other' },
  working_directory: { risk: 'R0', kind: 'other' },
  load_workspace_dependencies: { risk: 'R0', kind: 'other' },
})

function namesOf(kind: BuiltinKind): ReadonlySet<string> {
  return new Set(
    Object.entries(BUILTINS)
      .filter(([, entry]) => entry.kind === kind)
      .map(([name]) => name),
  )
}

/** 名字 → 基线；`rules.ts` 与运维脚本共用这一份。 */
export const BUILTIN_TOOL_RISK: Readonly<Record<string, ToolRisk>> = Object.freeze(
  Object.fromEntries(Object.entries(BUILTINS).map(([name, entry]) => [name, entry.risk])),
)

/** 读类内置工具：绝对路径必须落在 `readRoots`。 */
export const BUILTIN_READ_TOOLS: ReadonlySet<string> = namesOf('read')
/** 写类内置工具：绝对路径必须落在 `writeRoots`，R0 一律拒绝。 */
export const BUILTIN_WRITE_TOOLS: ReadonlySet<string> = namesOf('write')
/** shell 类内置工具：R0 允许只读命令，写命令单独判定。 */
export const BUILTIN_SHELL_TOOLS: ReadonlySet<string> = namesOf('shell')

/** 未知名字返回 `null`，由调用方决定「默认放行 + 留审计」还是「R0 拒绝」。 */
export function builtinToolRisk(name: string): ToolRisk | null {
  return BUILTIN_TOOL_RISK[name] ?? null
}
