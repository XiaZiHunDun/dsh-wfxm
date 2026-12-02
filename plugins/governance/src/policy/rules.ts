import { existsSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import type { Policy } from './config.js'

export interface PolicyVerdict {
  verdict: 'allow' | 'deny'
  rule: string
  reason?: string
}

const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])
// docs/25 G-2: reading is not only `read`; image reads and search tools also
// take a path and can reach outside the workspace when given an absolute one.
const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])
const SHELL_TOOLS = new Set(['bash', 'pwsh'])
/** Tools a missing sandbox must refuse to run (docs/25 G-3). */
const SANDBOX_GATED_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'bash', 'pwsh'])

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
 * Evaluate one tool call. Unknown tools are allowed unless the session carries
 * a project id with an E3 allowlist: gating is deliberately narrow (project
 * allowlist + path boundary + shell denylist) rather than a full allowlist, so
 * adding a host tool does not require touching the policy.
 */
export function evaluate(
  policy: Policy,
  toolName: string,
  args: unknown,
  projectId?: string | null,
): PolicyVerdict {
  if (existsSync(policy.killSwitchPath)) {
    return { verdict: 'deny', rule: 'kill-switch', reason: '全局 kill switch 已启用' }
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

  return { verdict: 'allow', rule: 'default' }
}
