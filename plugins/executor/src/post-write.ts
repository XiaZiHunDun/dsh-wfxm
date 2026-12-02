/**
 * Post-write verification (docs/25 B-1).
 *
 * The executor's child writes files, but "the model says it is done" is not a
 * verdict. After a successful run this module detects code changes inside the
 * workspace and runs the project's own checks:
 *
 * 1. explicit `verifyCmd` (project row or operator override) wins;
 * 2. otherwise only `lint` / `typecheck` / `test` scripts that already exist in
 *    `package.json` are run — never guess a command.
 *
 * Detection is a git snapshot diff (before vs after). A non-git workspace has no
 * trustworthy baseline, so it is skipped unless an explicit command is set.
 * Checks run sequentially and stop at the first failure: the repair round is
 * bounded to one run, so spending the budget on further checks is wasteful.
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Extensions that count as "code" for triggering a check. */
const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.rb', '.php',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.cs', '.scala', '.sh',
])

/**
 * Generated/vendored trees are not the task's own edits; a fresh worktree after
 * `prepareCmd` (node_modules) would otherwise flood the change set.
 */
const IGNORED_SEGMENTS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.nuxt',
  'target', 'vendor', '__pycache__', '.venv', 'venv', '.cache',
])

/** Only the first N changed files are reported; the checks do not depend on it. */
const MAX_REPORTED_FILES = 50

export interface VerifyCommand {
  /** `verifyCmd`, `lint`, `typecheck` or `test`. */
  label: string
  command: string
}

export interface VerifyPlan {
  source: 'explicit' | 'package'
  commands: VerifyCommand[]
}

export interface VerifyCommandFailure {
  label: string
  command: string
  /** null when the command could not even start. */
  exitCode: number | null
  timedOut: boolean
  /** Tail-clipped combined stdout+stderr, safe for a receipt. */
  output: string
}

export interface VerifyRunResult {
  ok: boolean
  /** Labels actually executed, in order. */
  ran: string[]
  failure: VerifyCommandFailure | null
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function isCodeFile(path: string): boolean {
  const rel = normalize(path)
  if (rel === '') return false
  const segments = rel.split('/')
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) return false
  return CODE_EXTENSIONS.has(extname(rel).toLowerCase())
}

/**
 * Working-tree snapshot from `git status --porcelain -z`.
 *
 * Returns `null` when git is unavailable or the directory is not a repository:
 * callers must treat that as "cannot decide", never as "no changes".
 */
export async function snapshotWorkspaceChanges(
  cwd: string,
  timeoutMs = 10_000,
): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z'], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4_000_000,
    })
    const paths = new Set<string>()
    const fields = stdout.split('\0')
    for (let index = 0; index < fields.length; index += 1) {
      const entry = fields[index]
      if (entry === undefined || entry.length < 4) continue
      const status = entry[0] ?? ' '
      const path = entry.slice(3)
      // A rename/copy record is followed by the original path as its own field.
      if (status === 'R' || status === 'C') index += 1
      if (path !== '') paths.add(normalize(path))
    }
    return paths
  } catch {
    return null
  }
}

/** Paths that appeared or changed since `before`, filtered to code files. */
export function changedCodeFiles(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): string[] {
  const changed: string[] = []
  for (const path of after) {
    if (!before.has(path) && isCodeFile(path)) changed.push(path)
  }
  changed.sort()
  return changed.slice(0, MAX_REPORTED_FILES)
}

function readPackageScripts(cwd: string): Record<string, unknown> | null {
  const path = join(cwd, 'package.json')
  if (!existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const scripts = (parsed as { scripts?: unknown }).scripts
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return null
    return scripts as Record<string, unknown>
  } catch {
    return null
  }
}

type PackageManager = 'pnpm' | 'yarn' | 'npm' | 'bun'

function detectPackageManager(cwd: string): PackageManager {
  const manifest = join(cwd, 'package.json')
  if (existsSync(manifest)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
      const declared = typeof parsed === 'object' && parsed !== null
        ? (parsed as { packageManager?: unknown }).packageManager
        : undefined
      if (typeof declared === 'string') {
        const name = declared.split('@')[0]
        if (name === 'pnpm' || name === 'yarn' || name === 'npm' || name === 'bun') return name
      }
    } catch {
      // A malformed package.json is a project problem; fall through to lockfiles.
    }
  }
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(cwd, 'bun.lockb')) || existsSync(join(cwd, 'bun.lock'))) return 'bun'
  return 'npm'
}

/**
 * Explicit command first; otherwise the subset of `lint` / `typecheck` / `test`
 * that the package already declares. Any other script name is never invented.
 */
export function resolveVerifyPlan(input: {
  cwd: string
  explicitCommand?: string | null
}): VerifyPlan {
  const explicit = input.explicitCommand?.trim() ?? ''
  if (explicit !== '') {
    return { source: 'explicit', commands: [{ label: 'verifyCmd', command: explicit }] }
  }
  const scripts = readPackageScripts(input.cwd)
  if (scripts === null) return { source: 'package', commands: [] }
  const manager = detectPackageManager(input.cwd)
  const commands: VerifyCommand[] = []
  for (const name of ['lint', 'typecheck', 'test']) {
    if (Object.prototype.hasOwnProperty.call(scripts, name)) {
      commands.push({ label: name, command: `${manager} run ${name}` })
    }
  }
  return { source: 'package', commands }
}

function tail(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(-max)}`
}

function runOne(input: {
  cwd: string
  command: VerifyCommand
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxOutputChars: number
}): Promise<VerifyCommandFailure | null> {
  return new Promise((resolve) => {
    let settled = false
    let output = ''
    const finish = (failure: VerifyCommandFailure | null): void => {
      if (settled) return
      settled = true
      resolve(failure)
    }

    let child
    try {
      child = spawn(input.command.command, {
        cwd: input.cwd,
        env: input.env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({
        label: input.command.label,
        command: input.command.command,
        exitCode: null,
        timedOut: false,
        output: tail(error instanceof Error ? error.message : String(error), input.maxOutputChars),
      })
      return
    }

    const append = (chunk: Buffer): void => {
      output += chunk.toString('utf8')
      // Keep a bounded ring so a runaway test log cannot grow without limit.
      if (output.length > input.maxOutputChars * 4) output = output.slice(-input.maxOutputChars * 2)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000)
      killTimer.unref?.()
    }, input.timeoutMs)
    timer.unref?.()

    child.on('error', (error) => {
      clearTimeout(timer)
      finish({
        label: input.command.label,
        command: input.command.command,
        exitCode: null,
        timedOut,
        output: tail(`${output}${error.message}`, input.maxOutputChars),
      })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0 && !timedOut) {
        finish(null)
        return
      }
      finish({
        label: input.command.label,
        command: input.command.command,
        exitCode: code,
        timedOut,
        output: tail(output, input.maxOutputChars),
      })
    })
  })
}

/** Run the plan in order; the first failure stops it (budget is bounded). */
export async function runVerifyPlan(input: {
  cwd: string
  plan: VerifyPlan
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxOutputChars: number
}): Promise<VerifyRunResult> {
  const ran: string[] = []
  for (const command of input.plan.commands) {
    ran.push(command.label)
    const failure = await runOne({
      cwd: input.cwd,
      command,
      env: input.env,
      timeoutMs: input.timeoutMs,
      maxOutputChars: input.maxOutputChars,
    })
    if (failure !== null) return { ok: false, ran, failure }
  }
  return { ok: true, ran, failure: null }
}

/**
 * Second-run prompt: the original task stays first, the check output is an
 * appendix (same priority discipline as the data zone in the executor).
 */
export function buildRepairPrompt(
  originalPrompt: string,
  failure: VerifyCommandFailure,
): string {
  return [
    originalPrompt,
    '',
    '【写后验证失败，必须在当前工作区修复】',
    `命令：${failure.command}`,
    `退出码：${failure.exitCode === null ? 'unknown' : failure.exitCode}${failure.timedOut ? '（超时）' : ''}`,
    '输出（截断，仅作参考）：',
    failure.output === '' ? '（无输出）' : failure.output,
    '',
    '请修复上述问题后再结束；只做与任务相关的修改，不要改动无关文件。',
  ].join('\n')
}
