#!/usr/bin/env node
/**
 * User configuration entry (docs/31 S2).
 *
 *   node scripts/config.mjs show [--json] [--file <yaml>] [--env-file <serve.env>]
 *   node scripts/config.mjs validate [--json] [--file <yaml>]
 *   node scripts/config.mjs render [--file <yaml>] [--out <path|->]
 *   node scripts/config.mjs apply [--file <yaml>] [--env-file <serve.env>]
 *   node scripts/config.mjs migrate [--from-env <serve.env>] [--file <yaml>] [--out <path|->]
 *
 * `serve.env` is a rendered compatibility layer: render merges managed keys into
 * the existing file, keeps unrelated keys, backs up first and writes 0600.
 * No secret value is read into yaml, printed, or written to serve.env.
 *
 * `apply` is the one command an operator needs after editing wfxm.yaml:
 * validate → render → re-link profile bundles → restart (when the service runs)
 * → readiness/health → doctor. A failed restart or doctor restores the previous
 * serve.env and restarts the old configuration. `--no-restart` stops after render.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import { updateServeEnvValues, writePrivateFile } from './lib/feishu-config.mjs'
import { applyModelRoles, modelRoleWarnings } from './lib/model-roles.mjs'
import { defaultConfigFile, defaultEnvFile, userConfigDir } from './lib/paths.mjs'
import { guardEpipe } from './lib/stdio.mjs'
import {
  WfxmConfigError,
  backupPathFor,
  configFromEnv,
  maskWfxmConfig,
  readWfxmConfig,
  renderWfxmEnv,
  resolveWfxmConfig,
  stringifyWfxmConfig,
  validateWfxmConfig,
  envForRender,
} from './lib/wfxm-config.mjs'

const args = process.argv.slice(2)
const command = args[0]
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
guardEpipe()

function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined) throw new Error(`--${name} needs a value`)
  return value
}
function has(name) {
  return args.includes(`--${name}`)
}

function usage() {
  return [
    'usage: node scripts/config.mjs <show|validate|render|apply|migrate> [options]',
    '',
    '  show       print the effective config (env > wfxm.yaml > defaults), masked',
    '  validate   schema + cross checks with field-level errors',
    '  render     write serve.env from wfxm.yaml (merges unrelated keys, 0600, backup)',
    '  apply      validate → render → re-link profile bundles → restart if running → readiness → doctor (rollback on failure)',
    '  migrate    create wfxm.yaml from an existing serve.env',
    '',
    'options:',
    '  --file <path>       wfxm.yaml (default DSH_WFXM_CONFIG_FILE or <configDir>/wfxm.yaml)',
    '  --env-file <path>   serve.env: read for show, write for render/apply, source for migrate',
    '  --out <path|->      render/migrate target; - prints to stdout',
    '  --json              machine-readable output (show/validate/apply)',
    '  --from-env <path>   migrate source (default <configDir>/serve.env)',
    '  --force             migrate: overwrite an existing wfxm.yaml',
    '  --dry-run           migrate/apply: print the plan without writing',
    '  --no-restart        apply: write serve.env only; the service keeps old values',
    '  --skip-doctor       apply: do not run doctor after the health check',
    '  --doctor-strict     apply: roll back when doctor reports failures (default: warn)',
    '  --timeout <ms>      apply: readiness/health timeout (default 90000)',
  ].join('\n')
}

function fail(message, code = 1) {
  console.error(`config: ${message}`)
  process.exit(code)
}

function flatten(object, prefix = '', out = []) {
  for (const [key, value] of Object.entries(object ?? {})) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value, path, out)
    } else if (value !== null && value !== undefined) {
      out.push([path, value])
    }
  }
  return out
}

function formatValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function discoveredEnvFile(env = process.env) {
  return defaultEnvFile({
    env,
    roots: [moduleRoot, dirname(moduleRoot), dirname(dirname(moduleRoot))],
  })
}

function resolveYaml(file, env, envFile) {
  return file ?? defaultConfigFile({ env, envFile })
}

function loadConfig(file, env, envFile = null) {
  const read = readWfxmConfig({ file: resolveYaml(file, env, envFile), env })
  const resolved = resolveWfxmConfig(read.fileConfig, { env })
  return { ...read, resolved }
}

/** Same, but fields written in the yaml win over the matching env keys. */
function loadConfigForRender(file, env, envFile = null) {
  const read = readWfxmConfig({ file: resolveYaml(file, env, envFile), env })
  const resolved = resolveWfxmConfig(read.fileConfig, { env: envForRender(read.fileConfig, env) })
  return { ...read, resolved }
}

function show() {
  const envFileOption = option('env-file', null)
  const envFile = envFileOption !== null ? resolve(envFileOption) : discoveredEnvFile()
  const env = { ...(envFile ? loadEnvFile(envFile) : {}), ...process.env }
  const { path, exists, resolved } = loadConfig(option('file'), env, envFile)
  const { config, sources, roles, deprecated = [] } = resolved
  const masked = maskWfxmConfig(config)

  if (has('json')) {
    console.log(JSON.stringify({
      ok: true,
      file: path,
      exists,
      schemaVersion: masked.schemaVersion ?? null,
      sources,
      deprecated,
      config: masked,
      roles: {
        frontdesk: roles.frontdesk,
        task: roles.task,
        taskInherited: roles.taskInherited,
        vision: roles.vision,
        speech: roles.speech,
      },
    }, null, 2))
    return
  }

  console.log(`config  ${path}${exists ? '' : ' (missing; using defaults + env)'}`)
  for (const [key, value] of flatten(masked)) {
    const source = sources[key] ?? (exists ? 'wfxm.yaml' : 'default')
    console.log(`  ${key.padEnd(32)} ${formatValue(value)}  [${source}]`)
  }
  if (roles.taskInherited) console.log('  roles.task                        (inherits models.frontdesk)')
  for (const item of deprecated) {
    console.log(`  warn  ${item.key} 已弃用，请改用 ${item.replacement}`)
  }
}

function validate() {
  const env = { ...process.env }
  const read = readWfxmConfig({
    file: resolveYaml(option('file'), env, discoveredEnvFile(env)),
    env,
  })
  if (!read.exists) {
    const report = {
      ok: false,
      file: read.path,
      errors: [{ field: '$', message: `未找到配置文件 ${read.path}；先运行 wfxm setup 或按 docs/31 手写 schema 1 的 wfxm.yaml` }],
      warnings: [],
      notes: [],
    }
    return emitValidation(report)
  }
  let result
  try {
    result = validateWfxmConfig(read.fileConfig, { env })
  } catch (error) {
    if (error instanceof WfxmConfigError) {
      return emitValidation({
        ok: false,
        file: read.path,
        errors: [{ field: '$', message: error.message }],
        warnings: [],
        notes: [],
      })
    }
    throw error
  }
  return emitValidation({ ...result, file: read.path })
}

function emitValidation(report) {
  if (has('json')) {
    console.log(JSON.stringify(report, null, 2))
  } else if (report.ok) {
    console.log(`config ok  ${report.file}`)
    for (const warning of report.warnings) console.log(`  warn  ${warning.field}: ${warning.message}`)
    for (const note of report.notes) console.log(`  note  ${note}`)
  } else {
    console.error(`config FAILED  ${report.file} (${report.errors.length} problem${report.errors.length === 1 ? '' : 's'})`)
    for (const error of report.errors) console.error(`  ${error.field}: ${error.message}`)
    for (const warning of report.warnings) console.error(`  warn  ${warning.field}: ${warning.message}`)
  }
  process.exitCode = report.ok ? 0 : 1
}

function render() {
  const envFileOption = option('env-file', null)
  const envFile = envFileOption !== null ? resolve(envFileOption) : discoveredEnvFile()
  const out = option('out', envFile ?? join(userConfigDir(process.env), 'serve.env'))
  // Fields the yaml sets win; the rest keep what serve.env already holds, so a
  // partial yaml does not reset dataDir/channel to their defaults.
  const env = { ...(envFile ? loadEnvFile(envFile) : {}), ...process.env }
  const { resolved } = loadConfigForRender(option('file'), env, envFile)
  const values = renderWfxmEnv(resolved.config, { sources: resolved.sources })
  const keys = Object.keys(values)

  if (out === '-') {
    const body = keys.map((key) => `${key}=${values[key]}`).join('\n')
    console.log(`${SERVE_ENV_HEADER}\n${body}`)
    return
  }

  const written = writeServeEnv(option('file'), env, resolve(out), envFile)
  if (written.backup !== null) console.log(`backup ${written.backup}`)
  console.log(`wrote  ${written.target} (0600)`)
  console.log(`keys   ${written.keys.join(', ')}`)
  console.log(`source ${written.configPath}`)
}

const SERVE_ENV_HEADER = [
  '# dsh-wfxm runtime env — generated from wfxm.yaml by `wfxm config render`.',
  '# Edit wfxm.yaml, then re-run render; unrelated keys are preserved.',
].join('\n')

/** Render managed keys into `target`, keeping unrelated keys and a backup. */
function writeServeEnv(file, env, target, envFileForYaml = target) {
  const { path, resolved } = loadConfigForRender(file, env, envFileForYaml)
  if (!existsSync(path)) {
    fail(`未找到配置文件 ${path}；先运行 wfxm setup 或按 docs/31 手写 wfxm.yaml`, 2)
  }
  const values = renderWfxmEnv(resolved.config, { sources: resolved.sources })
  const keys = Object.keys(values)
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const withoutHeader = previous.includes('`wfxm config render`')
    ? previous
    : `${SERVE_ENV_HEADER}\n${previous}`
  const text = updateServeEnvValues(withoutHeader, values)
  let backup = null
  if (existsSync(target)) {
    backup = backupPathFor(target)
    copyFileSync(target, backup)
    chmodSync(backup, 0o600)
  }
  writePrivateFile(target, text, { mode: 0o600 })
  return { configPath: path, target, keys, resolved, backup }
}

/* ------------------------------------------------------------------ apply */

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
function tailFile(path, bytes = 128 * 1024) {
  try {
    return readFileSync(path, 'utf8').slice(-bytes)
  } catch {
    return ''
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function runtimePaths(env, resolved) {
  const dataDir = resolve(resolved.config.runtime?.dataDir ?? join(moduleRoot, '.wfxm', 'serve'))
  return {
    dataDir,
    lock: resolve(env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock')),
    readiness: resolve(env.DSH_WFXM_READINESS ?? join(dataDir, 'readiness')),
    supervisor: resolve(env.DSH_WFXM_SUPERVISOR_STATE ?? join(dataDir, 'supervisor.json')),
    log: resolve(env.DSH_WFXM_SERVICE_LOG ?? join(dataDir, 'serve.log')),
  }
}

function serviceState(env, resolved) {
  const paths = runtimePaths(env, resolved)
  const supervisor = readJson(paths.supervisor)
  const supervised = supervisor !== null && processAlive(supervisor.pid)
  const lock = readJson(paths.lock)
  const direct = lock !== null && processAlive(lock.pid)
  return { running: supervised || direct, supervised, paths }
}

async function waitForReady(env, resolved, paths, since, timeoutMs) {
  const channel = String(resolved.config.runtime?.channel ?? 'feishu').trim()
  const deadline = Date.now() + timeoutMs
  let reason = 'no readiness'
  while (Date.now() < deadline) {
    const state = serviceState(env, resolved)
    if (!state.running) {
      reason = 'service is not running'
    } else {
      let fresh = false
      try {
        fresh = statSync(paths.readiness).mtimeMs >= since
      } catch {
        reason = `no readiness file at ${paths.readiness}`
      }
      if (fresh) {
        if (channel !== 'loopback' && !tailFile(paths.log).includes('long connection ready')) {
          reason = 'waiting for "long connection ready" in the service log'
        } else {
          return Date.now() - since
        }
      } else if (reason === 'no readiness') {
        reason = 'readiness not refreshed after restart'
      }
    }
    await sleep(500)
  }
  throw new Error(`健康检查超时（${timeoutMs}ms）：${reason}；日志 ${paths.log}`)
}

function restartService(env, envFile, timeoutMs, { supervise = false } = {}) {
  const result = spawnSync(process.execPath, [
    join(moduleRoot, 'scripts', 'service.mjs'), 'restart', '--no-config',
    ...(supervise ? ['--supervise'] : []),
    '--env-file', envFile,
  ], { cwd: moduleRoot, env, encoding: 'utf8', timeout: timeoutMs + 90_000 })
  if (result.status !== 0) throw new Error(`service restart 失败：${tail(result)}`)
}

/**
 * Stop the instance still bound to the pre-render data dir. `service restart`
 * resolves locks from the freshly rendered serve.env, so after a dataDir change
 * it would start a second instance and leave the old one running.
 */
function stopPreviousInstance(env, envFile, dataDir, timeoutMs) {
  const result = spawnSync(process.execPath, [
    join(moduleRoot, 'scripts', 'service.mjs'), 'stop', '--env-file', envFile,
  ], {
    cwd: moduleRoot,
    env: { ...env, DSH_WFXM_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: timeoutMs + 60_000,
  })
  if (result.status !== 0) throw new Error(`旧配置实例停止失败：${tail(result)}`)
}

/**
 * Profile bundles are `link:<packageDir>` dependencies, and every release is a
 * new directory. After an upgrade the old target is gone, dsh skips the bundle
 * silently and the task child loses those tools — so `apply` re-points them
 * before the restart (docs/16).
 */
function relinkProfileBundles(env, dshHome) {
  const result = spawnSync(process.execPath, [
    join(moduleRoot, 'scripts', 'install-profiles.mjs'),
    '--fix', '--dsh-home', dshHome, '--profile', 'all',
  ], {
    cwd: moduleRoot,
    env: { ...env, DSH_HOME: dshHome, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 300_000,
  })
  if (result.status === 0) return { ok: true, detail: 'profile 的 @dsh-wfxm/* 链接已指向当前版本' }
  return { ok: false, detail: tail(result, 300).replace(/\s+/g, ' ') }
}

function emitApply(summary) {
  if (has('json')) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  console.log(`config ok  ${summary.file}`)
  console.log(`wrote      ${summary.envFile} (0600)`)
  console.log(`keys       ${summary.keys.join(', ')}`)
  if (summary.models?.applied?.length > 0) {
    console.log(`models     ${summary.models.applied.join(', ')} 已应用`)
  }
  for (const warning of summary.warnings ?? []) console.log(`warn       ${warning}`)
  if (summary.profiles?.ok === false) console.log(`profiles   warn: ${summary.profiles.detail}`)
  else if (summary.profiles !== null && summary.profiles !== undefined) {
    console.log(`profiles   ${summary.profiles.detail}`)
  }
  if (summary.service.restart) {
    if (summary.service.ready) console.log(`service    已重启，${summary.service.ms}ms 内就绪`)
    else console.log(`service    ${summary.error ?? '重启失败'}`)
  } else {
    console.log(`service    ${summary.service.note}`)
  }
  if (summary.doctor !== null) console.log(`doctor     ${summary.doctor}`)
  if (summary.rolledBack) console.log('rollback   serve.env 已恢复，服务已用旧配置重启')
}

async function apply() {
  const timeoutRaw = option('timeout', '90000')
  const timeoutMs = Number(timeoutRaw)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) throw new Error('--timeout must be >= 5000ms')
  const envFile = resolve(option('env-file',
    discoveredEnvFile() ?? join(userConfigDir(process.env), 'serve.env')))
  const env = { ...loadEnvFile(envFile), ...process.env }
  const read = readWfxmConfig({ file: resolveYaml(option('file'), env, envFile), env })
  if (!read.exists) {
    fail(`未找到配置文件 ${read.path}；先运行 wfxm setup 或按 docs/31 手写 wfxm.yaml`, 2)
  }
  // `serve.env` is the output, not an input: a managed key it still holds must
  // not pin the field the yaml now sets. Untouched fields keep their env value
  // so things like dataDir still resolve for the running instance.
  const renderEnv = envForRender(read.fileConfig, env)
  let report
  try {
    report = validateWfxmConfig(read.fileConfig, { env })
  } catch (error) {
    if (error instanceof WfxmConfigError) fail(error.message, 2)
    throw error
  }
  if (!report.ok) {
    for (const error of report.errors) console.error(`  ${error.field}: ${error.message}`)
    fail(`配置校验失败（${report.errors.length} 项），未写入 serve.env`, 2)
  }
  const { resolved } = loadConfig(option('file'), renderEnv, envFile)
  // Running instance and its paths come from the pre-render env; the new
  // resolved config only describes what the service will look like.
  const previousResolved = loadConfig(option('file'), env, envFile).resolved
  const state = serviceState(env, previousResolved)
  const newPaths = runtimePaths(renderEnv, resolved)
  const movesData = resolve(state.paths.dataDir) !== resolve(newPaths.dataDir)
  const noRestart = has('no-restart')
  const keys = Object.keys(renderWfxmEnv(resolved.config, { sources: resolved.sources }))
  const plan = {
    file: read.path,
    envFile,
    keys,
    service: { running: state.running, supervised: state.supervised, restart: state.running && !noRestart },
  }
  if (has('dry-run')) {
    if (has('json')) {
      console.log(JSON.stringify({ ok: true, command: 'apply', dryRun: true, ...plan }, null, 2))
    } else {
      console.log(`plan   ${plan.file} → ${plan.envFile}`)
      console.log(`keys   ${keys.join(', ')}`)
      console.log(`service ${state.running
        ? `running${state.supervised ? ' (supervisor)' : ''}${noRestart ? '；--no-restart 只写配置' : '；将重启并验证'}`
        : 'not running；只写配置，下次启动生效'}`)
      console.log('dry-run：未写入任何文件')
    }
    return
  }

  const previous = existsSync(envFile) ? readFileSync(envFile, 'utf8') : null
  const written = writeServeEnv(option('file'), renderEnv, envFile)
  // Models are part of wfxm.yaml; applying them here keeps "edit config +
  // restart" as the only supported change path.
  const dshHome = resolve(renderEnv.DSH_HOME?.trim()
    || written.resolved.config.runtime?.dshHome
    || join(renderEnv.HOME?.trim() || homedir(), '.dsh'))
  let models
  try {
    models = applyModelRoles(written.resolved.config, { dshHome })
  } catch (error) {
    if (previous !== null) writePrivateFile(envFile, previous, { mode: 0o600 })
    fail(`应用模型配置失败：${error instanceof Error ? error.message : String(error)}`, 1)
  }
  const warnings = modelRoleWarnings(models)
  // A release upgrade moves the code directory, so the profile `link:` deps
  // still point at the previous version and dsh skips those bundles silently
  // (2026-12-17: Task 里 image_understand 消失). Re-point them for the version
  // this apply will run; doctor's profile-bundles-resolve check judges success.
  const profiles = relinkProfileBundles(renderEnv, dshHome)
  const summary = {
    ok: true,
    command: 'apply',
    file: read.path,
    envFile,
    keys: written.keys,
    dryRun: false,
    models: models.configured
      ? {
          applied: models.applied,
          unchanged: models.unchanged,
          missingProfiles: models.missingProfiles,
        }
      : null,
    warnings,
    profiles,
    service: { ...plan.service, ready: false, ms: null },
    doctor: null,
    rolledBack: false,
  }
  if (!state.running || noRestart) {
    summary.service.note = state.running ? '--no-restart：服务仍使用旧配置' : '服务未运行；下次启动生效'
    emitApply(summary)
    return
  }

  const since = Date.now()
  const supervise = movesData && state.supervised
  try {
    if (movesData) stopPreviousInstance(env, envFile, state.paths.dataDir, timeoutMs)
    restartService(renderEnv, envFile, timeoutMs, { supervise })
    summary.service.ms = await waitForReady(renderEnv, resolved, newPaths, since, timeoutMs)
    summary.service.ready = true
    if (!has('skip-doctor')) {
      const doctor = spawnSync(process.execPath, [
        join(moduleRoot, 'scripts', 'doctor.mjs'), '--json', '--env-file', envFile,
      ], { cwd: moduleRoot, env: renderEnv, encoding: 'utf8', timeout: 600_000 })
      let doctorReport = null
      try {
        doctorReport = JSON.parse(doctor.stdout)
      } catch {
        // reported as a failure below
      }
      const failed = doctor.status !== 0 || doctorReport?.ok === false
      if (failed && has('doctor-strict')) {
        // Opt-in: treat unrelated environment failures as a reason to go back.
        throw new Error(`doctor 失败：${tail(doctor)}`)
      }
      summary.doctor = failed
        ? `warn: ${tail(doctor, 300).replace(/\s+/g, ' ')}`
        : 'ok'
    }
    emitApply(summary)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    summary.ok = false
    summary.error = message
    summary.service.ready = false
    if (previous !== null) writePrivateFile(envFile, previous, { mode: 0o600 })
    try {
      restartService(renderEnv, envFile, timeoutMs, { supervise })
      summary.rolledBack = true
    } catch (restartError) {
      summary.error += `；旧配置重启失败：${restartError instanceof Error ? restartError.message : String(restartError)}`
    }
    emitApply(summary)
    process.exitCode = 1
  }
}

function renderYaml() {
  const fromEnvRaw = option('from-env', option('env-file',
    discoveredEnvFile() ?? join(userConfigDir(process.env), 'serve.env')))
  const targetRaw = option('out', null)
  const fromEnv = resolve(fromEnvRaw)
  const file = resolve(option('file', targetRaw ?? defaultConfigFile({
    env: process.env,
    envFile: fromEnv,
  })))
  const dryRun = has('dry-run')
  const force = has('force')

  if (!existsSync(fromEnv)) fail(`--from-env not found: ${fromEnv}`)
  const env = { ...loadEnvFile(fromEnv), ...process.env }
  const existing = readWfxmConfig({ file, env })
  if (existing.exists && !force) {
    fail(`${file} already exists; use --force to overwrite (a .bak copy is written)`)
  }
  const config = configFromEnv(env, { fileConfig: existing.fileConfig })
  const text = stringifyWfxmConfig(config)

  if (dryRun || targetRaw === '-' || option('out') === '-') {
    process.stdout.write(text)
    return
  }
  if (existing.exists) {
    const backup = backupPathFor(file)
    copyFileSync(file, backup)
    chmodSync(backup, 0o600)
    console.log(`backup ${backup}`)
  }
  writePrivateFile(file, text, { mode: 0o600 })
  console.log(`wrote  ${file} (0600)`)
  console.log(`source ${fromEnv}`)
  console.log('next: review the file, then run `node scripts/config.mjs validate` and `render`')
}

try {
  if (!command || command === 'help' || has('help') || has('h')) {
    console.log(usage())
    process.exit(command ? 0 : 2)
  }
  if (command === 'show') show()
  else if (command === 'validate') validate()
  else if (command === 'render') render()
  else if (command === 'apply') await apply()
  else if (command === 'migrate') renderYaml()
  else fail(`unknown command ${command}; run --help`, 2)
} catch (error) {
  if (error instanceof WfxmConfigError) fail(error.message)
  fail(error?.message ?? String(error))
}
