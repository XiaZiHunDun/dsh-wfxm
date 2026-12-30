/**
 * 启动序列（docs/16 §四）：八步，第一步失败就拒绝启动。
 *
 * 这里只有"顺序 + 失败语义 + 日志 + 单实例锁 + readiness"，业务装配留在
 * `scripts/serve.mjs`。拆出来的原因只有一个：`verify-serve.mjs` 要能逐条把
 * 某一步弄坏，并断言进程**拒绝启动**，而不是检查一个永远为真的常量。
 *
 * 退出码约定（systemd `Restart=on-failure` 会据此重试）：
 *   0  正常停止
 *   1  配置 / 自检失败（重试无意义，需人介入）
 *   3  已有实例在跑（不是故障，不重试）
 */

import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultDataDir, isReleaseCheckout } from './paths.mjs'

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export const EXIT_STARTUP_FAILED = 1
export const EXIT_ALREADY_RUNNING = 3

export class StartupError extends Error {
  constructor(step, stepName, message, options) {
    super(message, options)
    this.name = 'StartupError'
    this.step = step
    this.stepName = stepName
  }
}

export class AlreadyRunningError extends Error {
  constructor(lockPath, holder) {
    super(
      `another instance is running (pid ${holder?.pid ?? 'unknown'}, lock ${lockPath}); ` +
        'stop it first or remove a stale lock',
    )
    this.name = 'AlreadyRunningError'
    this.lockPath = lockPath
    this.holder = holder
  }
}

/** Steps 2–8 of docs/16 §四 (step 1 is config, validated before they run). */
export const STARTUP_STEPS = Object.freeze([
  'storage',
  'modules',
  'profile',
  'ports',
  'recovery',
  'channel',
  'readiness',
])

/** Core module APIs the composition root cannot start without. */
export const REQUIRED_MODULES = Object.freeze([
  'createMemoryStore',
  'createReminderStore',
  'createSnapshotStore',
  'createApprovalStore',
  'createGrantStore',
  'createWfxmHost',
  'createDshExecutor',
  'createDecisionRunner',
  'createResourceProbe',
])

/**
 * 能力 bundle：任务子进程（`dsh --profile headless`）必须全部挂上（docs/23 §5.2）。
 * 单一来源：doctor 的剖面检查与 install-profiles 的接线清单都从这里取。
 */
export const TASK_PROFILE = 'headless'
export const TASK_PROFILE_BUNDLES = Object.freeze([
  'governance',
  'svcops',
  'mail',
  'im',
  'knowledge',
  'media',
  'calendar',
  'home',
  'finance',
  'health',
])

function fail(step, stepName, message) {
  throw new StartupError(step, stepName, message)
}

function readString(env, key, fallback) {
  const value = env[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function readInt(env, key, fallback, problems, range) {
  const raw = readString(env, key, null)
  if (raw === null) return fallback
  if (!/^\d+$/.test(raw)) {
    problems.push(`${key} must be an integer (got ${JSON.stringify(raw)})`)
    return fallback
  }
  const value = Number(raw)
  if (value < range[0] || value > range[1]) {
    problems.push(`${key} must be within ${range[0]}..${range[1]} (got ${value})`)
    return fallback
  }
  return value
}

function readFloat(env, key, fallback, problems, range) {
  const raw = readString(env, key, null)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    problems.push(`${key} must be a number (got ${JSON.stringify(raw)})`)
    return fallback
  }
  if (value < range[0] || value > range[1]) {
    problems.push(`${key} must be within ${range[0]}..${range[1]} (got ${value})`)
    return fallback
  }
  return value
}

function readEnum(env, key, fallback, allowed, problems) {  const raw = readString(env, key, null)
  if (raw === null) return fallback
  if (!allowed.includes(raw)) {
    problems.push(`${key} must be one of ${allowed.join('|')} (got ${JSON.stringify(raw)})`)
    return fallback
  }
  return raw
}

/** `0|false|off|no` (any case) turns a flag off; empty/absent keeps the default. */
function readFlag(env, key, fallback) {
  const raw = readString(env, key, null)
  if (raw === null) return fallback
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase())
}

/**
 * Slice BW: which front-desk tool surfaces are live. The headless runner stays
 * tool-less, and `say` never turns on without the task surface (no half state).
 */
export function frontdeskSurfaces(config) {
  const tools = config.frontdeskTools === true && config.decideRunner !== 'headless'
  return { tools, write: tools && config.frontdeskWriteTools === true }
}

/** Comma-separated minutes (1..1440), deduplicated and ascending (Slice R). */
function readMinuteList(env, key, fallback, problems) {
  const raw = readString(env, key, null)
  if (raw === null) return fallback
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => !/^\d+$/.test(part))) {
    problems.push(`${key} must be comma-separated minutes (got ${JSON.stringify(raw)})`)
    return fallback
  }
  const values = []
  for (const part of parts) {
    const value = Number(part)
    if (value < 1 || value > 1440) {
      problems.push(`${key} minutes must be within 1..1440 (got ${value})`)
      return fallback
    }
    if (!values.includes(value)) values.push(value)
  }
  return values.sort((a, b) => a - b)
}

/**
 * Step 1 of the sequence: parse + validate, never guess a bad value.
 *
 * `DSH_WFXM_DATA_DIR` wins everywhere. A source checkout defaults to its own
 * `.wfxm/serve`; a prepared release defaults to the invoking user's data dir.
 * systemd always passes `/var/lib/dsh-wfxm` explicitly (docs/16 §1.1 and §三).
 */
export function parseServeConfig(env = process.env, options = {}) {
  const problems = []
  const root = options.root ?? moduleRoot
  const dataDir = defaultDataDir({
    release: isReleaseCheckout(root),
    repoRoot: root,
    env,
  })
  const config = {
    dataDir,
    dbPath: resolve(readString(env, 'DSH_WFXM_DB', join(dataDir, 'ops.sqlite'))),
    workdir: resolve(readString(env, 'DSH_WFXM_WORKDIR', join(dataDir, 'workspace'))),
    snapshotDir: resolve(readString(env, 'DSH_WFXM_SNAPSHOT_DIR', join(dataDir, 'snapshots'))),
    // Slice AS (A8/A4): inbound attachments and over-long receipts both land
    // under the data directory, never inside the workspace or git.
    attachmentDir: resolve(readString(env, 'DSH_WFXM_ATTACHMENT_DIR', join(dataDir, 'attachments'))),
    outboxFilesDir: resolve(readString(env, 'DSH_WFXM_OUTBOX_FILES', join(dataDir, 'outbox-files'))),
    // docs/25 H-5/H-6: generated images live outside the workspace, are
    // backed up, and are swept by `scripts/media.mjs`.
    mediaDir: resolve(readString(env, 'DSH_WFXM_MEDIA_DIR', join(dataDir, 'media'))),
    mediaDailyUnits: readInt(env, 'DSH_WFXM_MEDIA_DAILY_UNITS', 100, problems, [0, 1_000_000]),
    spillChars: readInt(env, 'DSH_WFXM_SPILL_CHARS', 600, problems, [0, 100_000]),
    readinessPath: resolve(readString(env, 'DSH_WFXM_READINESS', join(dataDir, 'readiness'))),
    lockPath: resolve(readString(env, 'DSH_WFXM_LOCK', join(dataDir, 'serve.lock'))),
    channel: readEnum(env, 'DSH_WFXM_CHANNEL', 'feishu', ['feishu', 'loopback'], problems),
    foreground: readEnum(env, 'DSH_WFXM_FOREGROUND', 'orchestrator', ['orchestrator', 'rule'], problems),
    decideRunner: readEnum(env, 'DSH_WFXM_DECIDE_RUNNER', 'sdk', ['sdk', 'headless'], problems),
    dshBin: readString(env, 'DSH_WFXM_DSH_BIN', 'dsh'),
    // The resident front-desk SDK runtime passes the route on its handshake;
    // without it `@deepseek-ai/dsh-sdk-client` defaults to deepseek-official and
    // the profile's `agent-default-model` never reaches a decision turn.
    modelProvider: readString(env, 'DSH_WFXM_MODEL_PROVIDER', null),
    modelName: readString(env, 'DSH_WFXM_MODEL', null),
    // Optional front-desk quota fallback route (docs/25 B-6): only the
    // resident SDK runtime can switch provider/model per turn.
    fallbackModelProvider: readString(env, 'DSH_WFXM_FALLBACK_MODEL_PROVIDER', null),
    fallbackModelName: readString(env, 'DSH_WFXM_FALLBACK_MODEL', null),
    // Credentials normally live under `$HOME/.dsh`; the unit sets ProtectHome=yes
    // (docs/16 §三), so production points these at /etc/dsh-wfxm/credentials.
    feishuConfigPath: readString(env, 'DSH_WFXM_FEISHU_CONFIG', null),
    feishuAppId: readString(env, 'DSH_WFXM_FEISHU_APP_ID', null),
    credentialsPath: readString(env, 'DSH_WFXM_CREDENTIALS', null),
    executorTimeoutMs: readInt(env, 'DSH_WFXM_EXECUTOR_TIMEOUT_MS', 600_000, problems, [1_000, 3_600_000]),
    // Slice S-BF：诊断任务（mode=diagnose）读多写零，2026-12-18 真机在 600s 被砍；
    // 单独给 30 分钟墙钟，其他模式仍用上面的默认值。
    diagnoseTimeoutMs: readInt(env, 'DSH_WFXM_DIAGNOSE_TIMEOUT_MS', 1_800_000, problems, [60_000, 7_200_000]),
    // docs/25 B-1: after a successful code-writing task, run the project's own
    // checks (verifyCmd, else package.json lint/typecheck/test) and give the
    // model one repair round. On by default; `0` keeps the pre-B-1 behaviour.
    postWriteVerify: readFlag(env, 'DSH_WFXM_POST_WRITE_VERIFY', true),
    verifyCmd: readString(env, 'DSH_WFXM_VERIFY_CMD', null),
    verifyTimeoutMs: readInt(env, 'DSH_WFXM_VERIFY_TIMEOUT_MS', 120_000, problems, [1_000, 1_800_000]),
    decideTimeoutMs: readInt(env, 'DSH_WFXM_DECIDE_TIMEOUT_MS', 60_000, problems, [1_000, 300_000]),
    workerIntervalMs: readInt(env, 'DSH_WFXM_WORKER_INTERVAL_MS', 1_000, problems, [100, 60_000]),
    pumpIntervalMs: readInt(env, 'DSH_WFXM_PUMP_INTERVAL_MS', 1_000, problems, [100, 60_000]),
    // Slice O: one bounded model turn for the daily conversation digest.
    // Default on; `DSH_WFXM_SEMANTIC_DIGEST=0` keeps the deterministic digest only.
    semanticDigest: readFlag(env, 'DSH_WFXM_SEMANTIC_DIGEST', true),
    // Slice R: long-task notices (2m / 10m milestones, 15m silence by default).
    taskProgress: readFlag(env, 'DSH_WFXM_TASK_PROGRESS', true),
    // Slice BT: outbound presentation (typed drafts + deterministic composition).
    // Default on; `0`/`false` keeps the pre-BT copy without a data rollback.
    presentation: readFlag(env, 'DSH_WFXM_PRESENTATION', true),
    // Slice BV: mount task_submit/task_status into the resident front desk.
    // Default off until the profile has the tasks bundle (install-profile-bundle).
    frontdeskTools: readFlag(env, 'DSH_WFXM_FRONTDESK_TOOLS', false),
    // Slice CB: front desk may pause/resume/cancel/rollback this thread's task
    // (write tools). Default off; requires FRONTDESK_TOOLS=1 as well.
    frontdeskWriteTools: readFlag(env, 'DSH_WFXM_FRONTDESK_WRITE_TOOLS', false),
    // docs/25 H-5: mount image_understand / image_generate into the front desk.
    // Default off; requires FRONTDESK_TOOLS=1 and the media bundle in the sdk profile.
    frontdeskMediaTools: readFlag(env, 'DSH_WFXM_FRONTDESK_MEDIA_TOOLS', false),
    // Slice S-U: 前台只读查询层（第 8 动作 `query`，5 个本地 R0 工具）。
    // 默认开启；`0`/`off` 时白名单为空，`query` 解析为 unknown-action。
    frontdeskQuery: readFlag(env, 'DSH_WFXM_FRONTDESK_QUERY', true),
    taskMilestonesMin: readMinuteList(env, 'DSH_WFXM_TASK_MILESTONES', [2, 10], problems),
    taskStallMinutes: readInt(env, 'DSH_WFXM_TASK_STALL_MINUTES', 15, problems, [0, 1440]),
    // Slice AO.1: identical plain-text message in one thread inside this window
    // is ignored instead of being steered into the live task. `0` disables.
    duplicateWindowSeconds: readInt(env, 'DSH_WFXM_DUPLICATE_WINDOW_SECONDS', 60, problems, [0, 3600]),
    // B3 v2: pause a stalled task and kill its child. Default on; `0`/`false`
    // leaves the v1 behaviour (notify only).
    watchdogPause: readFlag(env, 'DSH_WFXM_WATCHDOG_PAUSE', true),
    // Slice U: B4-b worktree isolation. Off by default (15 §10.8); the fields
    // and resolver exist either way, but no worktree is created until enabled.
    worktreeIsolation: readFlag(env, 'DSH_WFXM_WORKTREE_ISOLATION', false),
    // Slice Y: acquire plan-declared resource leases. Off by default; tasks
    // without the flag behave exactly as before.
    resourceLocks: readFlag(env, 'DSH_WFXM_RESOURCE_LOCKS', false),
  }
  // Slice CC (M8): 0 = unlimited. Tokens are input+output from `step_end`.
  config.taskTokenBudget = readInt(env, 'DSH_WFXM_TASK_TOKEN_BUDGET', 0, problems, [0, 1_000_000_000])
  config.dailyTokenBudget = readInt(env, 'DSH_WFXM_DAILY_TOKEN_BUDGET', 0, problems, [0, 1_000_000_000])
  // Slice AU: per-attempt tool-call ceiling; 0 = unlimited. Stops a child that
  // keeps exploring tools without converging.
  config.taskMaxToolCalls = readInt(env, 'DSH_WFXM_TASK_MAX_TOOL_CALLS', 80, problems, [0, 1_000])
  // Slice BI (A8): optional OpenAI-compatible ASR. The key is a *file path*
  // (docs/16 §二: secrets never go in env), readable by the service user.
  // Base URL and key file or neither; absent keeps the "转写未启用" note.
  const asrBaseUrl = readString(env, 'DSH_WFXM_ASR_BASE_URL', null)
  const asrKeyFile = readString(env, 'DSH_WFXM_ASR_API_KEY_FILE', null)
  let asrApiKey = null
  if (asrKeyFile !== null) {
    try {
      asrApiKey = readFileSync(asrKeyFile, 'utf8').trim()
      if (asrApiKey === '') problems.push('DSH_WFXM_ASR_API_KEY_FILE is empty')
    } catch (error) {
      problems.push(`DSH_WFXM_ASR_API_KEY_FILE unreadable: ${error.message}`)
    }
  }
  if ((asrBaseUrl === null) !== (asrApiKey === null)) {
    problems.push('DSH_WFXM_ASR_BASE_URL and DSH_WFXM_ASR_API_KEY_FILE must be set together')
  }
  config.asr = asrBaseUrl === null || asrApiKey === null
    ? null
    : {
        baseUrl: asrBaseUrl,
        apiKey: asrApiKey,
        model: readString(env, 'DSH_WFXM_ASR_MODEL', 'whisper-1'),
        language: readString(env, 'DSH_WFXM_ASR_LANGUAGE', 'zh'),
        timeoutMs: readInt(env, 'DSH_WFXM_ASR_TIMEOUT_MS', 30_000, problems, [1_000, 120_000]),
        maxBytes: readInt(env, 'DSH_WFXM_ASR_MAX_BYTES', 10 * 1024 * 1024, problems, [1_024, 100 * 1024 * 1024]),
      }
  if ((config.fallbackModelProvider === null) !== (config.fallbackModelName === null)) {
    problems.push('DSH_WFXM_FALLBACK_MODEL_PROVIDER and DSH_WFXM_FALLBACK_MODEL must be set together')
  }
  if (config.fallbackModelProvider !== null && config.fallbackModelName !== null
    && config.decideRunner !== 'sdk') {
    problems.push('DSH_WFXM_FALLBACK_MODEL_* requires DSH_WFXM_DECIDE_RUNNER=sdk')
  }
  if (problems.length > 0) fail(1, 'config', problems.join('; '))
  return config
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means it exists but belongs to someone else — still "alive".
    return error?.code === 'EPERM'
  }
}

function readLock(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
    return {
      pid: Number.isInteger(parsed?.pid) ? parsed.pid : null,
      startedAt: typeof parsed?.startedAt === 'string' ? parsed.startedAt : null,
    }
  } catch {
    return null
  }
}

function lockAgeMs(lockPath) {
  try {
    return Date.now() - statSync(lockPath).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Publish the holder's pid in one step: `link(2)` fails with EEXIST when the
 * lock is taken, and unlike `open('wx')` + `write` no reader can observe an
 * empty file and mistake it for a stale lock.
 */
function createLockFile(lockPath, payload) {
  const tmp = `${lockPath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, payload, { mode: 0o600 })
    try {
      linkSync(tmp, lockPath)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      // Filesystems without hard links fall back to O_EXCL.
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(error?.code)) throw error
    }
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, payload)
      } finally {
        closeSync(fd)
      }
      return true
    } catch (fallback) {
      if (fallback?.code === 'EEXIST') return false
      throw fallback
    }
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * Single instance (docs/16 §五): atomic create, stale lock reclaimed only when
 * the recorded pid is gone. A live holder is a refusal, never a takeover; a
 * lock whose content is not readable yet gets a grace period instead of being
 * deleted, so two instances cannot both "reclaim" the same file.
 */
export function acquireInstanceLock(lockPath, options = {}) {
  const now = options.now ?? (() => new Date())
  const graceMs = options.graceMs ?? 5_000
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: now().toISOString() })}\n`
  mkdirSync(dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createLockFile(lockPath, payload)) {
      return {
        path: lockPath,
        release() {
          rmSync(lockPath, { force: true })
        },
      }
    }
    const holder = readLock(lockPath)
    if (holder !== null && isProcessAlive(holder.pid)) {
      throw new AlreadyRunningError(lockPath, holder)
    }
    if (holder === null && lockAgeMs(lockPath) < graceMs) {
      throw new AlreadyRunningError(lockPath, { pid: null })
    }
    // Stale: the recorded process is gone (kill -9, power loss). Reclaim once.
    rmSync(lockPath, { force: true })
  }
  throw new AlreadyRunningError(lockPath, readLock(lockPath))
}

/** Run the plan in order; the first failure is fatal and carries its step. */
export async function runStartup(plan, options = {}) {
  const log = options.logger ?? ((line) => console.log(line))
  const total = options.total ?? plan.length
  for (let index = 0; index < plan.length; index += 1) {
    const step = plan[index]
    const id = step.id ?? index + 1
    const startedAt = Date.now()
    try {
      await step.run()
    } catch (error) {
      if (error instanceof StartupError) throw error
      throw new StartupError(
        id,
        step.name,
        error instanceof Error ? error.message : String(error),
        { cause: error },
      )
    }
    log(`[startup] ${id}/${total} ${step.name} ok (${Date.now() - startedAt}ms)`)
  }
}

export function writeReadiness(path, payload) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ ...payload, at: new Date().toISOString() })}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

export function removeReadiness(path) {
  try {
    rmSync(path, { force: true })
  } catch {
    // Best effort: a half-created parent must not block lock release/exit.
  }
}

/**
 * Step 3: every module the host composes must actually be there. dsh silently
 * skips a whole bundle on a peer mismatch (AGENTS.md §3), and a missing module
 * in a release would otherwise surface as a `undefined is not a function` deep
 * inside the first message instead of a refused start.
 */
export function assertModules(modules, required = REQUIRED_MODULES) {
  const missing = required.filter((key) => typeof modules?.[key] !== 'function')
  if (missing.length > 0) {
    fail(3, 'modules', `missing module API: ${missing.join(', ')}`)
  }
  return required.length
}

/**
 * Step 4: the front desk must stay tool-less (AR25 / #11). The overlay, not the
 * model's goodwill, is what guarantees it — so an enabled `tool-*` (or the
 * `plan-mode` plugin, which registers `exit_plan_mode`) refuses the start.
 */
export function assertZeroToolAsset(assetPath) {
  let text
  try {
    text = readFileSync(assetPath, 'utf8')
  } catch (error) {
    fail(4, 'profile', `cannot read ${assetPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const blocks = text
    .split(/^-\s+/m)
    .map((block) => block.split(/^-/m)[0])
    .filter((block) => /(^|\n)\s*id:\s*\S+/.test(block))
  const toolBlocks = blocks.filter((block) => {
    const id = /(^|\n)\s*id:\s*(\S+)/.exec(block)?.[2] ?? ''
    return id.startsWith('tool-') || id === 'plan-mode'
  })
  if (toolBlocks.length === 0) {
    fail(4, 'profile', `no tool entries found in ${assetPath}; the file is not the zero-tool overlay`)
  }
  const offenders = toolBlocks
    .filter((block) => !/(^|\n)\s*disabled:\s*true\s*($|\n)/.test(block))
    .map((block) => /(^|\n)\s*id:\s*(\S+)/.exec(block)?.[2] ?? '?')
  if (offenders.length > 0) {
    fail(4, 'profile', `tools left enabled in ${assetPath}: ${offenders.join(', ')}`)
  }
  return toolBlocks.length
}

/**
 * Step 4（装配面）：dsh 在 peer 不匹配时会**静默跳过整个 bundle**，被跳过的插件
 * 连自己的「三件套」注册自检都不会跑，表现为"工具消失但进程正常"。这里从宿主侧
 * 核对任务剖面的 bundle 清单：声明了就必须在，缺一拒绝启动。
 *
 * 剖面尚未初始化（没有 package.json，或没有 `dsh.profile.bundles` 数组）说明这台
 * 机器还没被 `dsh` 初始化过，返回 0 交给 doctor 报 WARN，不在开发机上阻断启动。
 */
export function assertTaskProfileBundles(dshHome, options = {}) {
  const profile = options.profile ?? TASK_PROFILE
  const required = options.required ?? TASK_PROFILE_BUNDLES
  const pkgPath = join(resolve(dshHome), 'profiles', profile, 'package.json')
  if (!existsSync(pkgPath)) return 0
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    fail(4, 'profile', `cannot parse ${pkgPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const bundles = pkg?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return 0
  const missing = required.filter((name) => !bundles.includes(`@dsh-wfxm/${name}`))
  if (missing.length > 0) {
    fail(
      4,
      'profile',
      `任务剖面 ${profile} 缺少能力 bundle：${missing.map((name) => `@dsh-wfxm/${name}`).join(', ')}`
        + `；修复：node scripts/install-profiles.mjs --fix --dsh-home ${resolve(dshHome)}`,
    )
  }
  return required.length
}
