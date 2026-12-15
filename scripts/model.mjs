#!/usr/bin/env node
/**
 * Model role switching for an installed wfxm (docs/16 §2.3).
 *
 *   node scripts/model.mjs status [--json]
 *   node scripts/model.mjs use --model <id> [--role frontdesk|task|both]
 *        [--provider <id>] [--base-url <url>] [--api-key-stdin]
 *        [--no-restart] [--dry-run] [--json] [--timeout <ms>]
 *        [--env-file <serve.env>] [--file <wfxm.yaml>] [--dsh-home <dir>]
 *
 * `use` is the small counterpart of `setup --stage models`: it edits
 * `wfxm.yaml`, the managed `agent-default-model` block in the dsh
 * `sdk`/`headless` profile patches and, when a key arrives on stdin, the dsh
 * credentials store. Model roles are not part of `serve.env`, so a running
 * service keeps the old model until it restarts: `use` restarts it and waits
 * for readiness (plus the Feishu long connection) before reporting success.
 * Any failure restores the previous files and restarts the old configuration.
 *
 * `--no-restart` only writes and validates; `status` never writes.
 * Exit codes: 0 ok, 1 failed/rolled back, 2 pending (missing input or profile).
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import {
  mergeRefSecret,
  readRefsFile,
  writePrivateFile,
} from './lib/feishu-config.mjs'
import { keyRefFor } from './lib/model-catalog.mjs'
import { userConfigDir } from './lib/paths.mjs'
import { applyModelBlock, readModelBlock } from './lib/profile-patch.mjs'
import {
  backupPathFor,
  configFilePath,
  readWfxmConfig,
  resolveWfxmConfig,
  stringifyWfxmConfig,
  validateWfxmConfig,
} from './lib/wfxm-config.mjs'

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const command = args[0] ?? 'status'
const ROLE_CHOICES = ['frontdesk', 'task', 'both']

function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
function has(name) {
  return args.includes(`--${name}`)
}
function usage() {
  return [
    'usage: node scripts/model.mjs <status|use> [options]',
    '',
    'status                show the configured roles, profile patches and key refs',
    'use --model <id>      switch a role and restart/verify the service',
    '',
    '  --role <name>        frontdesk (default) | task | both',
    '  --provider <id>      change provider as well (default: keep current)',
    '  --base-url <url>     gateway base URL; empty string removes it',
    '  --api-key-stdin      read the provider key from stdin (never argv)',
    '  --no-restart         write only; the running service keeps the old model',
    '  --dry-run            print the plan, write nothing',
    '  --timeout <ms>       readiness/health timeout (default 90000)',
    '  --env-file <path>    serve.env used for render/restart (default <config>/serve.env)',
    '  --file <path>        wfxm.yaml (default DSH_WFXM_CONFIG_FILE or <config>/wfxm.yaml)',
    '  --dsh-home <dir>     DSH_HOME holding profiles/ and .credentials.yaml',
    '  --json               machine-readable result',
    '',
    'Roles live in wfxm.yaml + dsh profile patches, not in serve.env.',
    'A failed restart restores the previous files and restarts the old model.',
  ].join('\n')
}

if (command === 'help' || command === '--help' || command === '-h') {
  console.log(usage())
  process.exit(0)
}
if (!['status', 'use'].includes(command)) {
  console.error(`model: unknown command ${command}; run --help`)
  process.exit(2)
}

function fail(message, code = 1) {
  console.error(`model: ${message}`)
  process.exit(code)
}
function expandHome(value, env) {
  if (typeof value !== 'string') return value
  if (value === '~') return env.HOME?.trim() || value
  if (value.startsWith('~/')) return join(env.HOME?.trim() || '~', value.slice(2))
  return value
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
function tail(result, limit = 1200) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-limit)
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/* --------------------------------------------------------------- context */

function buildContext() {
  const baseEnv = { ...process.env }
  delete baseEnv.LD_LIBRARY_PATH
  delete baseEnv.LD_PRELOAD
  const envFileOption = option('env-file', null)
  const envFile = resolve(envFileOption
    ?? baseEnv.DSH_WFXM_ENV_FILE?.trim()
    ?? join(baseEnv.DSH_WFXM_CONFIG_DIR?.trim() || userConfigDir(baseEnv), 'serve.env'))
  // The env file carries the runtime paths; process env still wins, matching
  // service.mjs, so an operator can override one value for a single run.
  const env = { ...loadEnvFile(envFile), ...baseEnv }
  const envFileDir = envFileOption === null ? null : dirname(envFile)
  const configDir = resolve(env.DSH_WFXM_CONFIG_DIR ?? envFileDir ?? userConfigDir(env))
  env.DSH_WFXM_CONFIG_DIR = configDir
  const yamlFile = resolve(expandHome(option('file', configFilePath(env)), env))
  env.DSH_WFXM_CONFIG_FILE = yamlFile
  const read = readWfxmConfig({ file: yamlFile, env })
  const resolved = resolveWfxmConfig(read.exists ? read.fileConfig : {}, { env, repoRoot: moduleRoot })
  const dshHome = resolve(expandHome(
    option('dsh-home', null)
      ?? env.DSH_HOME
      ?? resolved.config.runtime?.dshHome
      ?? join(env.HOME?.trim() || homedir(), '.dsh'),
    env,
  ))
  env.DSH_HOME = dshHome
  const dataDir = resolve(expandHome(resolved.config.runtime?.dataDir ?? '', env))
  const timeoutRaw = option('timeout', '90000')
  const timeoutMs = Number(timeoutRaw)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) throw new Error('--timeout must be >= 5000ms')
  return {
    env,
    envFile,
    configDir,
    yamlFile,
    read,
    fileConfig: read.exists ? read.fileConfig : {},
    resolved,
    dshHome,
    dataDir,
    credentialsPath: join(dshHome, '.credentials.yaml'),
    timeoutMs,
    json: has('json'),
    dryRun: has('dry-run'),
  }
}

function lockPath(ctx) {
  return resolve(ctx.env.DSH_WFXM_LOCK ?? join(ctx.dataDir, 'serve.lock'))
}
function readinessPath(ctx) {
  return resolve(ctx.env.DSH_WFXM_READINESS ?? join(ctx.dataDir, 'readiness'))
}
function supervisorPath(ctx) {
  return resolve(ctx.env.DSH_WFXM_SUPERVISOR_STATE ?? join(ctx.dataDir, 'supervisor.json'))
}
function logPath(ctx) {
  return resolve(ctx.env.DSH_WFXM_SERVICE_LOG ?? join(ctx.dataDir, 'serve.log'))
}

function serviceState(ctx) {
  const supervisor = readJson(supervisorPath(ctx))
  const supervised = supervisor !== null && processAlive(supervisor.pid)
  const lock = readJson(lockPath(ctx))
  const direct = !supervised && lock !== null && processAlive(lock.pid)
  const ready = readJson(readinessPath(ctx))
  return {
    running: supervised || direct,
    supervised,
    pid: supervised ? supervisor.pid : direct ? lock.pid : null,
    readyAt: typeof ready?.at === 'string' ? ready.at : null,
  }
}

/* ---------------------------------------------------------------- status */

function profileState(ctx, name) {
  const dir = join(ctx.dshHome, 'profiles', name)
  const file = join(dir, 'cordis.patch.yml')
  if (!existsSync(join(dir, 'package.json'))) return { profile: name, missing: true, file, role: null }
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  return { profile: name, missing: false, file, role: readModelBlock(text) }
}

function credentialState(ctx, roles) {
  const refs = readRefsFile(ctx.credentialsPath).refs
  const seen = new Map()
  for (const role of roles) {
    if (!role || typeof role.provider !== 'string') continue
    const ref = String(role.apiKeyRef ?? keyRefFor(role.provider))
    if (seen.has(ref)) continue
    seen.set(ref, { ref, present: refs.has(ref) })
  }
  return [...seen.values()]
}

function statusReport(ctx) {
  const { roles } = ctx.resolved
  const profiles = { sdk: profileState(ctx, 'sdk'), headless: profileState(ctx, 'headless') }
  return {
    ok: true,
    command: 'status',
    config: { file: ctx.yamlFile, exists: ctx.read.exists },
    dshHome: ctx.dshHome,
    roles: {
      frontdesk: roles.frontdesk,
      task: roles.task,
      taskInherited: roles.taskInherited,
    },
    profiles,
    credentials: credentialState(ctx, [roles.frontdesk, roles.task]),
    service: serviceState(ctx),
  }
}

function printStatus(report) {
  const line = (label, value) => console.log(`${label.padEnd(10)}${value}`)
  line('config', `${report.config.file}${report.config.exists ? '' : '（不存在，运行 setup --stage models）'}`)
  if (report.roles.frontdesk) {
    const key = report.credentials.find((item) => item.ref === keyRefOf(report.roles.frontdesk))
    line('frontdesk', `${report.roles.frontdesk.provider}/${report.roles.frontdesk.model}`
      + `  key ${key?.ref ?? '-'}（${key?.present ? '已存在' : '缺失'}）`)
  } else {
    line('frontdesk', '未配置')
  }
  if (report.roles.task) {
    const inherited = report.roles.taskInherited ? '（继承前台）' : ''
    line('task', `${report.roles.task.provider}/${report.roles.task.model}${inherited}`)
  } else {
    line('task', '未配置')
  }
  for (const name of ['sdk', 'headless']) {
    const state = report.profiles[name]
    line(`profile`, `${name}: ${state.role === null
      ? (state.missing ? 'profile 未初始化' : '无托管模型块')
      : `${state.role.provider}/${state.role.model}`}`)
  }
  line('service', report.service.running
    ? `running pid ${report.service.pid}${report.service.supervised ? ' (supervisor)' : ''}`
    : 'not running')
}

function keyRefOf(role) {
  return String(role?.apiKeyRef ?? keyRefFor(role?.provider ?? ''))
}

/* ------------------------------------------------------------------- use */

function parseUse() {
  const model = option('model', null)
  if (model === null || model.trim() === '') fail('use needs --model <id>', 2)
  const role = option('role', 'frontdesk')
  if (!ROLE_CHOICES.includes(role)) fail(`--role 只能是 ${ROLE_CHOICES.join(' / ')}`, 2)
  const provider = option('provider', null)
  const baseUrl = option('base-url', undefined)
  let apiKey = null
  if (has('api-key-stdin')) {
    if (process.stdin.isTTY) fail('--api-key-stdin 需要管道输入，避免明文出现在终端历史', 2)
    apiKey = readFileSync(0, 'utf8').trim()
    if (apiKey === '') fail('标准输入为空，未写入任何 key', 2)
  }
  return { role, model: model.trim(), provider, baseUrl, apiKey }
}

function nextRole(existing, { provider, model, baseUrl }) {
  const nextProvider = provider ?? existing?.provider ?? 'deepseek-official'
  const role = { provider: nextProvider, model }
  // An explicit apiKeyRef belongs to the provider it was written for; a
  // provider switch derives the new ref instead of reusing the old one.
  if (existing?.apiKeyRef && existing.provider === nextProvider) role.apiKeyRef = existing.apiKeyRef
  const resolvedBase = baseUrl !== undefined
    ? baseUrl
    : (existing?.provider === nextProvider ? existing?.baseUrl : undefined)
  if (typeof resolvedBase === 'string' && resolvedBase.trim() !== '') role.baseUrl = resolvedBase.trim()
  return role
}

function buildPlan(ctx, input) {
  const config = JSON.parse(JSON.stringify(ctx.fileConfig))
  config.schemaVersion = config.schemaVersion ?? 1
  config.models = { ...(config.models ?? {}) }
  // A task role without an explicit `models.task` inherits the front desk, so
  // switching only the model must keep the inherited provider.
  const baseRole = input.role === 'task'
    ? config.models.task ?? config.models.frontdesk ?? null
    : config.models.frontdesk ?? null
  const role = nextRole(baseRole, input)
  if (input.role === 'frontdesk' || input.role === 'both') config.models.frontdesk = role
  if (input.role === 'task' || input.role === 'both') config.models.task = role
  // Pin DSH_HOME like setup does, so later manual commands resolve the store
  // the service actually reads.
  config.runtime = { ...(config.runtime ?? {}), dshHome: ctx.dshHome }

  const targets = []
  if (input.role !== 'task') targets.push('sdk')
  if (input.role !== 'frontdesk' || config.models.task === undefined) targets.push('headless')
  const profileRoles = {}
  for (const name of targets) {
    profileRoles[name] = name === 'sdk'
      ? config.models.frontdesk
      : config.models.task ?? config.models.frontdesk
  }
  const keyRole = input.role === 'task' ? role : config.models.frontdesk
  return { config, role, targets, profileRoles, keyRef: keyRefOf(keyRole) }
}

function validatePlan(ctx, config) {
  const report = validateWfxmConfig(config, { env: ctx.env, credentialsPath: ctx.credentialsPath })
  const blocking = (report.errors ?? []).filter((error) => !String(error.field ?? '').startsWith('feishu.'))
  if (blocking.length > 0) {
    fail(`配置校验失败：${blocking.map((error) => `${error.field}: ${error.message}`).join('; ')}`, 2)
  }
  return report
}

function snapshot(path) {
  return { path, text: existsSync(path) ? readFileSync(path, 'utf8') : null }
}

function writeFile(path, text) {
  if (existsSync(path)) {
    const backup = backupPathFor(path)
    copyFileSync(path, backup)
    chmodSync(backup, 0o600)
  }
  writePrivateFile(path, text, { mode: 0o600 })
}

function restore(snapshots) {
  for (const item of snapshots) {
    try {
      if (item.text === null) {
        // The file did not exist before this run; leave no half-configured one.
        rmSync(item.path, { force: true })
      } else {
        writePrivateFile(item.path, item.text, { mode: 0o600 })
      }
    } catch {
      // Best effort: one locked file must not hide the rest of the rollback.
    }
  }
}

function renderServeEnv(ctx) {
  if (!existsSync(ctx.envFile)) return { ok: true, skipped: true }
  const result = spawnSync(process.execPath, [
    join(moduleRoot, 'scripts', 'config.mjs'), 'render',
    '--file', ctx.yamlFile, '--env-file', ctx.envFile,
  ], { cwd: moduleRoot, env: ctx.env, encoding: 'utf8', timeout: 60_000 })
  if (result.status !== 0) throw new Error(`serve.env 渲染失败：${tail(result)}`)
  return { ok: true, skipped: false }
}

function runService(ctx, action) {
  if (!existsSync(ctx.envFile)) {
    throw new Error(`找不到 ${ctx.envFile}；重启服务需要 --env-file`)
  }
  const result = spawnSync(process.execPath, [
    join(moduleRoot, 'scripts', 'service.mjs'), action, '--env-file', ctx.envFile,
  ], { cwd: moduleRoot, env: ctx.env, encoding: 'utf8', timeout: ctx.timeoutMs + 90_000 })
  if (result.status !== 0) throw new Error(`service ${action} 失败：${tail(result)}`)
  return `${result.stdout ?? ''}`.trim().split('\n').slice(-1)[0] ?? action
}

function tailLog(ctx, bytes = 128 * 1024) {
  try {
    return readFileSync(logPath(ctx), 'utf8').slice(-bytes)
  } catch {
    return ''
  }
}

async function waitForReady(ctx, since) {
  const channel = String(ctx.resolved.config.runtime?.channel ?? 'feishu').trim()
  const deadline = Date.now() + ctx.timeoutMs
  let reason = 'no readiness'
  while (Date.now() < deadline) {
    const state = serviceState(ctx)
    if (!state.running) {
      reason = 'service is not running'
    } else {
      let fresh = false
      try {
        fresh = statSync(readinessPath(ctx)).mtimeMs >= since
      } catch {
        reason = `no readiness file at ${readinessPath(ctx)}`
      }
      if (fresh) {
        if (channel !== 'loopback' && !tailLog(ctx).includes('long connection ready')) {
          reason = 'waiting for "long connection ready" in the service log'
        } else {
          return { ok: true, readyAt: state.readyAt, ms: Date.now() - since }
        }
      } else if (reason === 'no readiness') {
        reason = 'readiness not refreshed after restart'
      }
    }
    await sleep(500)
  }
  throw new Error(`健康检查超时（${ctx.timeoutMs}ms）：${reason}；日志 ${logPath(ctx)}`)
}

async function use() {
  const input = parseUse()
  const ctx = buildContext()
  const before = statusReport(ctx)
  const plan = buildPlan(ctx, input)
  validatePlan(ctx, plan.config)

  const profileStates = plan.targets.map((name) => profileState(ctx, name))
  const missing = profileStates.filter((state) => state.missing)
  if (missing.length > 0) {
    fail(`dsh profile 未初始化：${missing.map((state) => state.profile).join(', ')}；`
      + `先运行 wfxm setup --stage profiles --env-file ${ctx.envFile}`, 2)
  }
  const patches = plan.targets.map((name) => ({
    name,
    path: join(ctx.dshHome, 'profiles', name, 'cordis.patch.yml'),
    role: plan.profileRoles[name],
  }))

  const changed = []
  if (plan.config.models.frontdesk !== ctx.fileConfig.models?.frontdesk) changed.push('models.frontdesk')
  if (plan.config.models.task !== ctx.fileConfig.models?.task) changed.push('models.task')
  const keyState = credentialState(ctx, [plan.role]).find((item) => item.ref === plan.keyRef)
  const summary = {
    ok: true,
    command: 'use',
    role: input.role,
    model: input.model,
    provider: plan.role.provider,
    roles: {
      frontdesk: plan.config.models.frontdesk ?? null,
      task: plan.config.models.task ?? null,
      taskInherited: plan.config.models.task === undefined,
    },
    changed,
    profiles: patches.map((item) => item.name),
    key: { ref: plan.keyRef, present: keyState?.present === true, written: false },
    dryRun: ctx.dryRun,
    service: { restart: false, ready: false, rolledBack: false },
  }

  if (ctx.dryRun) {
    printPlan(ctx, plan, patches, summary)
    if (ctx.json) console.log(JSON.stringify({ ...summary, dryRun: true }, null, 2))
    else console.log('\ndry-run：未写入任何文件')
    return 0
  }

  const snapshots = [snapshot(ctx.yamlFile), ...patches.map((item) => snapshot(item.path))]
  if (input.apiKey !== null) snapshots.push(snapshot(ctx.credentialsPath))
  let restarted = false
  try {
    writeFile(ctx.yamlFile, stringifyWfxmConfig(plan.config))
    for (const patch of patches) {
      const previous = existsSync(patch.path) ? readFileSync(patch.path, 'utf8') : ''
      writeFile(patch.path, applyModelBlock(previous, patch.role))
    }
    if (input.apiKey !== null) {
      const prior = readRefsFile(ctx.credentialsPath)
      writeFile(ctx.credentialsPath, mergeRefSecret(prior.text, plan.keyRef, input.apiKey))
      summary.key.written = true
      summary.key.present = true
    }
    renderServeEnv(ctx)

    const service = serviceState(ctx)
    if (service.running && !has('no-restart')) {
      if (!existsSync(ctx.envFile)) {
        throw new Error(`服务在运行但找不到 ${ctx.envFile}；用 --env-file 指定后重试`)
      }
      restarted = true
      const since = Date.now()
      runService(ctx, 'restart')
      const ready = await waitForReady(ctx, since)
      summary.service = { restart: true, ready: true, readyAt: ready.readyAt, ms: ready.ms, rolledBack: false }
    } else if (service.running) {
      summary.service = { restart: false, ready: false, note: '--no-restart：服务仍使用旧模型' }
    } else {
      summary.service = { restart: false, ready: false, note: '服务未运行；下次启动即使用新模型' }
    }
    if (ctx.json) console.log(JSON.stringify(summary, null, 2))
    else printUseResult(ctx, plan, patches, summary)
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`model: ${message}`)
    restore(snapshots)
    let rollbackNote = '配置已恢复到修改前'
    if (restarted) {
      try {
        runService(ctx, 'restart')
        rollbackNote += '，服务已用旧模型重启'
        summary.service.rolledBack = true
      } catch (restartError) {
        rollbackNote += `，但旧配置重启失败：${restartError instanceof Error ? restartError.message : String(restartError)}`
      }
    }
    try {
      renderServeEnv(ctx)
    } catch {
      // The yaml/patch rollback is what matters; a stale serve.env block would
      // be reported by the next `status`.
    }
    console.error(`model: ${rollbackNote}`)
    if (ctx.json) console.log(JSON.stringify({ ...summary, ok: false, error: message, rolledBack: summary.service.rolledBack }, null, 2))
    return 1
  }
}

function printPlan(ctx, plan, patches, summary) {
  console.log(`plan: ${summary.role} → ${plan.role.provider}/${plan.role.model}`)
  console.log(`  yaml    ${ctx.yamlFile}`)
  for (const patch of patches) console.log(`  patch   ${patch.name}: ${patch.path}`)
  if (plan.keyRef) console.log(`  key     ${plan.keyRef}（${summary.key.present ? '已存在' : '缺失'}）`)
}

function printUseResult(ctx, plan, patches, summary) {
  console.log(`model: ${summary.role} → ${plan.role.provider}/${plan.role.model}`)
  console.log(`  yaml    ${ctx.yamlFile}`)
  for (const patch of patches) console.log(`  patch   ${patch.name} 已更新`)
  console.log(`  key     ${plan.keyRef}（${summary.key.written ? '已写入' : summary.key.present ? '已存在' : '缺失，模型调用会失败'}）`)
  if (summary.service.restart) {
    console.log(`  service 已重启，${summary.service.ms}ms 内就绪`)
  } else {
    console.log(`  service ${summary.service.note}`)
  }
}

/* ----------------------------------------------------------------- main */

try {
  if (command === 'status') {
    const ctx = buildContext()
    const report = statusReport(ctx)
    if (ctx.json) console.log(JSON.stringify(report, null, 2))
    else printStatus(report)
    process.exitCode = 0
  } else {
    process.exitCode = await use()
  }
} catch (error) {
  console.error(`model: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
