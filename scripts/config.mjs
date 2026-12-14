#!/usr/bin/env node
/**
 * User configuration entry (docs/31 S2).
 *
 *   node scripts/config.mjs show [--json] [--file <yaml>] [--env-file <serve.env>]
 *   node scripts/config.mjs validate [--json] [--file <yaml>]
 *   node scripts/config.mjs render [--file <yaml>] [--out <path|->]
 *   node scripts/config.mjs migrate [--from-env <serve.env>] [--file <yaml>] [--out <path|->]
 *
 * `serve.env` is a rendered compatibility layer: render merges managed keys into
 * the existing file, keeps unrelated keys, backs up first and writes 0600.
 * No secret value is read into yaml, printed, or written to serve.env.
 */
import { copyFileSync, chmodSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { loadEnvFile } from './lib/env-file.mjs'
import { updateServeEnvValues, writePrivateFile } from './lib/feishu-config.mjs'
import { userConfigDir } from './lib/paths.mjs'
import {
  WfxmConfigError,
  backupPathFor,
  configFilePath,
  configFromEnv,
  maskWfxmConfig,
  readWfxmConfig,
  renderWfxmEnv,
  resolveWfxmConfig,
  stringifyWfxmConfig,
  validateWfxmConfig,
} from './lib/wfxm-config.mjs'

const args = process.argv.slice(2)
const command = args[0]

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
    'usage: node scripts/config.mjs <show|validate|render|migrate> [options]',
    '',
    '  show       print the effective config (env > wfxm.yaml > defaults), masked',
    '  validate   schema + cross checks with field-level errors',
    '  render     write serve.env from wfxm.yaml (merges unrelated keys, 0600, backup)',
    '  migrate    create wfxm.yaml from an existing serve.env',
    '',
    'options:',
    '  --file <path>       wfxm.yaml (default DSH_WFXM_CONFIG_FILE or <configDir>/wfxm.yaml)',
    '  --env-file <path>   serve.env: read for show, write for render, source for migrate',
    '  --out <path|->      render/migrate target; - prints to stdout',
    '  --json              machine-readable output (show/validate)',
    '  --from-env <path>   migrate source (default <configDir>/serve.env)',
    '  --force             migrate: overwrite an existing wfxm.yaml',
    '  --dry-run           migrate: print the yaml without writing',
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

function loadConfig(file, env) {
  const read = readWfxmConfig({ file, env })
  const resolved = resolveWfxmConfig(read.fileConfig, { env })
  return { ...read, resolved }
}

function show() {
  const envFile = option('env-file')
  const env = { ...(envFile ? loadEnvFile(envFile) : {}), ...process.env }
  const { path, exists, resolved } = loadConfig(option('file'), env)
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
  const read = readWfxmConfig({ file: option('file'), env })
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
  const out = option('out', option('env-file', join(userConfigDir(process.env), 'serve.env')))
  const { path, resolved } = loadConfig(option('file'), process.env)
  const values = renderWfxmEnv(resolved.config, { sources: resolved.sources })
  const keys = Object.keys(values)

  const header = [
    '# dsh-wfxm runtime env — generated from wfxm.yaml by `wfxm config render`.',
    '# Edit wfxm.yaml, then re-run render; unrelated keys are preserved.',
  ].join('\n')

  if (out === '-') {
    const body = keys.map((key) => `${key}=${values[key]}`).join('\n')
    console.log(`${header}\n${body}`)
    return
  }

  const target = out
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const withoutHeader = previous.includes('`wfxm config render`')
    ? previous
    : `${header}\n${previous}`
  const text = updateServeEnvValues(withoutHeader, values)

  if (existsSync(target)) {
    const backup = backupPathFor(target)
    copyFileSync(target, backup)
    chmodSync(backup, 0o600)
    console.log(`backup ${backup}`)
  }
  writePrivateFile(target, text, { mode: 0o600 })
  console.log(`wrote  ${target} (0600)`)
  console.log(`keys   ${keys.join(', ')}`)
  console.log(`source ${path}`)
}

function renderYaml() {
  const fromEnvRaw = option('from-env', option('env-file', join(userConfigDir(process.env), 'serve.env')))
  const targetRaw = option('out', null)
  const file = resolve(option('file', targetRaw ?? configFilePath(process.env)))
  const dryRun = has('dry-run')
  const force = has('force')
  const fromEnv = resolve(fromEnvRaw)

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
  else if (command === 'migrate') renderYaml()
  else fail(`unknown command ${command}; run --help`, 2)
} catch (error) {
  if (error instanceof WfxmConfigError) fail(error.message)
  fail(error?.message ?? String(error))
}
