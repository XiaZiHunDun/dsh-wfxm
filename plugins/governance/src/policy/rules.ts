import { existsSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import type { Policy } from './config.js'
import {
  BUILTIN_READ_TOOLS,
  BUILTIN_SHELL_TOOLS,
  BUILTIN_WRITE_TOOLS,
  builtinToolRisk,
  type ToolRisk,
} from './builtin-tools.js'
import { PLUGIN_TOOL_RISK } from './plugin-tools.js'

export interface PolicyVerdict {
  verdict: 'allow' | 'deny'
  rule: string
  reason?: string
}

// L4-D2: 三个集合由内置工具风险表派生，表与集合不再各写一套。
const WRITE_TOOLS = BUILTIN_WRITE_TOOLS
// docs/25 G-2: reading is not only `read`; image reads and search tools also
// take a path and can reach outside the workspace when given an absolute one.
const READ_TOOLS = BUILTIN_READ_TOOLS
const SHELL_TOOLS = BUILTIN_SHELL_TOOLS
/** Tools a missing sandbox must refuse to run (docs/25 G-3). */
const SANDBOX_GATED_TOOLS = new Set([...BUILTIN_WRITE_TOOLS, ...BUILTIN_SHELL_TOOLS])

/**
 * L4-D2：内置工具 + 本仓插件工具的合并基线。两份表都没有的名字（运行时挂载的
 * MCP 工具、新版本 dsh 新增的内置工具）返回 `null`，由调用方决定放行并留审计，
 * 还是按 R0 的「只读」承诺拒绝。
 */
export function toolRisk(toolName: string): ToolRisk | null {
  return builtinToolRisk(toolName) ?? PLUGIN_TOOL_RISK[toolName] ?? null
}

/**
 * docs/25 G-4: `R0` is the front desk's "纯只读查询" level, but until now that
 * only shaped the prompt. The executor stamps the task risk into the child, and
 * this is what R0 may not do. `bash` stays available for read-only commands
 * (`ls`, `df`, `cat`), so shell writes are detected separately.
 */
const SHELL_WRITE_PATTERNS: readonly RegExp[] = [
  /\b(touch|mkdir|rmdir|rm|cp|mv|ln|chmod|chown|truncate|tee|install|dd)\b/,
  /\bsed\s+-[a-zA-Z]*i/,
  /\bgit\s+(add|commit|checkout|switch|reset|clean|stash|merge|rebase|push|tag)\b/,
  /\b(npm|pnpm|yarn)\s+(install|add|remove|uninstall)\b/,
]

/** Quoted arguments are data, not redirection (`grep ">" file` is read-only). */
function stripQuoted(command: string): string {
  return command.replace(/'(?:[^']*)'|"(?:[^"\\]|\\.)*"/g, ' ')
}

function writesThroughShell(command: string): boolean {
  // `2>/dev/null` and `2>&1` are spectators; a real `2>log` still writes.
  const unquoted = stripQuoted(command).replace(/&>/g, '>')
  for (const match of unquoted.matchAll(/(^|[^&])>{1,2}(?!&)\s*([^\s;|&]*)/g)) {
    const target = match[2] ?? ''
    if (target === '' || !target.startsWith('/dev/null')) return true
  }
  return SHELL_WRITE_PATTERNS.some((pattern) => pattern.test(unquoted))
}

function isUnder(root: string, target: string): boolean {
  const path = resolve(target)
  return path === root || path.startsWith(root + sep)
}

function pathArgument(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  const record = args as Record<string, unknown>
  for (const key of ['path', 'file_path', 'target']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function commandArgument(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null
  const value = (args as Record<string, unknown>).command
  return typeof value === 'string' ? value : null
}

function rmTargetsOutside(command: string, roots: readonly string[]): boolean {
  const matches = command.matchAll(/\brm\b([^\n;|&]*)/g)
  for (const match of matches) {
    for (const token of (match[1] ?? '').split(/\s+/)) {
      const candidate = token.replace(/^['"]|['"]$/g, '')
      if (!candidate.startsWith('/')) continue
      if (!roots.some((root) => isUnder(root, candidate))) return true
    }
  }
  return false
}

/**
 * E3 capability isolation: `exec_*` / `mail_*` style suffix wildcards, plus `*`.
 */
function matchesTool(pattern: string, toolName: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1))
  return pattern === toolName
}

/**
 * Evaluate one tool call. Gating stays narrow (R0 read-only + project allowlist
 * + path boundary + shell denylist) rather than a full allowlist, so adding a
 * host tool does not require touching the policy.
 *
 * L4-D2 adds the missing piece: every built-in and in-repo plugin tool now has
 * a code-level baseline (`builtin-tools.ts` / generated `plugin-tools.ts`), and
 *
 * - an `R0` task may only call tools whose baseline is `R0` (read-only shell
 *   commands stay usable); a name with no baseline is refused too, because the
 *   caller promised "no side effects";
 * - outside `R0`, a name with no baseline is still allowed but recorded as
 *   `unclassified-tool` instead of an anonymous `default`, so ops can see it.
 */
export function evaluate(
  policy: Policy,
  toolName: string,
  args: unknown,
  projectId?: string | null,
  riskLevel?: string | null,
): PolicyVerdict {
  if (existsSync(policy.killSwitchPath)) {
    return { verdict: 'deny', rule: 'kill-switch', reason: '全局 kill switch 已启用' }
  }

  // docs/25 G-4: the owner-facing level says "no side effects", so honour it
  // instead of only describing it. R0 denials are explicit so the task receipt
  // shows why the write did not happen (rerun as R1 when a file is wanted).
  if (riskLevel === 'R0') {
    if (WRITE_TOOLS.has(toolName)) {
      return {
        verdict: 'deny',
        rule: 'risk-r0-write',
        reason: `R0 任务只读：${toolName} 属于写操作；需要写入请以 R1 重新派发`,
      }
    }
    if (SHELL_TOOLS.has(toolName)) {
      const command = commandArgument(args)
      if (command !== null && writesThroughShell(command)) {
        return {
          verdict: 'deny',
          rule: 'risk-r0-write',
          reason: 'R0 任务只读：shell 命令包含写文件/目录操作；需要写入请以 R1 重新派发',
        }
      }
    } else {
      // L4-D2: 终端、调度、子代理控制等 R1 内置工具此前在 R0 里畅通；
      // 未登记的名字（MCP 等）也不能靠「不认识的工具默认放行」绕过只读承诺。
      const baseline = toolRisk(toolName)
      if (baseline === null) {
        return {
          verdict: 'deny',
          rule: 'risk-r0-unknown',
          reason: `R0 任务只读：${toolName} 没有代码级风险基线（未登记的内置/外部工具），默认拒绝`,
        }
      }
      if (baseline !== 'R0') {
        return {
          verdict: 'deny',
          rule: 'risk-r0-tool',
          reason: `R0 任务只读：${toolName} 的风险基线为 ${baseline}；需要副作用请以 R1 重新派发`,
        }
      }
    }
  }

  // docs/25 G-3: an unavailable sandbox must fail closed instead of silently
  // degrading to an unsandboxed write. `DSH_WFXM_SANDBOX_AVAILABLE=1` is set by
  // the host only after the sandbox service is confirmed mounted.
  if (
    policy.sandbox.required
    && SANDBOX_GATED_TOOLS.has(toolName)
    && process.env.DSH_WFXM_SANDBOX_AVAILABLE !== '1'
  ) {
    return {
      verdict: 'deny',
      rule: 'sandbox-unavailable',
      reason: '沙箱不可用；按策略拒绝执行写操作 / 命令（fail-closed）',
    }
  }

  if (policy.projectTools !== null && projectId !== undefined && projectId !== null && projectId !== '') {
    const allowed = policy.projectTools.projects[projectId] ?? policy.projectTools.default
    if (allowed !== null && !allowed.some((pattern) => matchesTool(pattern, toolName))) {
      return {
        verdict: 'deny',
        rule: 'project-tool',
        reason: `工具 ${toolName} 不在项目 ${projectId} 的允许清单内`,
      }
    }
  }

  if (WRITE_TOOLS.has(toolName) || READ_TOOLS.has(toolName)) {
    const target = pathArgument(args)
    // Relative paths stay inside the session workspace, which the host
    // sandbox already bounds; only absolute paths can escape it.
    if (target !== null && isAbsolute(target)) {
      const roots = WRITE_TOOLS.has(toolName) ? policy.writeRoots : policy.readRoots
      const allowed = roots.some((root) => isUnder(root, target))
      if (!allowed) {
        return {
          verdict: 'deny',
          rule: WRITE_TOOLS.has(toolName) ? 'write-root' : 'read-root',
          reason: `${toolName} 目标不在允许根内：${target}`,
        }
      }
    }
  }

  if (SHELL_TOOLS.has(toolName)) {
    const command = commandArgument(args)
    if (command !== null) {
      for (const pattern of policy.bash.denyPatterns) {
        if (new RegExp(pattern).test(command)) {
          return { verdict: 'deny', rule: 'bash-deny', reason: `命令命中禁用规则：${pattern}` }
        }
      }
      if (rmTargetsOutside(command, policy.writeRoots)) {
        return { verdict: 'deny', rule: 'bash-rm-outside', reason: 'rm 目标在允许写根之外' }
      }
    }
  }

  // L4-D2: 没有基线的名字不再借 `default` 混过去——放行照旧，但规则名让审计能
  // 区分「已登记、无额外闸门」与「治理层不认识」。
  if (toolRisk(toolName) === null) {
    return {
      verdict: 'allow',
      rule: 'unclassified-tool',
      reason: `工具 ${toolName} 没有代码级风险基线（未登记的内置/外部工具），按默认放行并留审计`,
    }
  }
  return { verdict: 'allow', rule: 'default' }
}
