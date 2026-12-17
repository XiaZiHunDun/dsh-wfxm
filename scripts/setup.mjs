#!/usr/bin/env node
/**
 * Staged first-install guide (docs/31 S3).
 *
 *   node scripts/setup.mjs [--stage <name>] [--manifest] [--json]
 *                          [--non-interactive] [--answers <file>] [--dry-run]
 *                          [--home <dir>] [--config <dir>] [--data <dir>]
 *                          [--dsh-home <dir>] [--env-file <path>] [--root <dir>]
 *
 * Stages run in order and reuse the existing scripts: `deploy-user`,
 * `install-profiles`, `setup-feishu`, `config render/validate` and `doctor`.
 * Every stage inspects first, so a second run skips what is already configured.
 * A pending stage means "needs input" (exit 2), a failed stage means the
 * environment is broken (exit 1). Secrets are read from a TTY or a file, never
 * from argv, and are never printed.
 */
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import {
  DSH_PINNED_VERSION,
  NODE_MIN_VERSION,
  describePlatform,
  isSupportedPlatform,
  nodeSatisfies,
} from './lib/compat.mjs'
import {
  FeishuConfigError,
  defaultFeishuPaths,
  inspectFeishuConfig,
  mergeRefSecret,
  readRefsFile,
  writePrivateFile,
} from './lib/feishu-config.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { resolveExecutable as resolveCommand } from './lib/executable.mjs'
import {
  CUSTOM_CHOICE,
  MEDIA_PROVIDERS,
  defaultModelFor,
  findMediaProvider,
  findModelProvider,
  keyRefFor,
  mediaModelMenuOptions,
  mediaNeedsBaseUrl,
  mediaProviderMenuOptions,
  modelMenuOptions,
  providerMenuOptions,
} from './lib/model-catalog.mjs'
import { userConfigDir, userDataRoot } from './lib/paths.mjs'
import { applyModelBlock } from './lib/profile-patch.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'
import {
  MEDIA_API_KEY_REF,
  backupPathFor,
  configFilePath,
  configFromEnv,
  parseYaml,
  readWfxmConfig,
  resolveWfxmConfig,
  stringifyWfxmConfig,
} from './lib/wfxm-config.mjs'

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STAGES = ['preflight', 'dirs', 'profiles', 'feishu', 'models', 'doctor', 'summary']

const args = process.argv.slice(2)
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
    'usage: node scripts/setup.mjs [--stage <name>] [options]',
    '',
    'stages (default: all):',
    '  preflight  Node/platform/dsh/(pnpm for source) and writable config dirs',
    '  dirs       create ~/.config/dsh-wfxm, data dirs and wfxm.yaml (deploy-user)',
    '  profiles   build (source only) and wire the dsh sdk/headless profiles',
    '  feishu     write Feishu app id + hidden secret (setup-feishu)',
    '  models     front-desk/task roles via profile patch; image and speech optional',
    '  doctor     run doctor --json and report what is still missing',
    '  summary    machine-readable result and the next commands',
    '',
    'options:',
    '  --manifest           print the stage list as JSON and exit',
    '  --json               one JSON result; child output is captured',
    '  --non-interactive    never prompt; missing answers become "pending"',
    '  --answers <file>     JSON/YAML answers (see docs/31 §4.4)',
    '  --dry-run            inspect and report, write nothing',
    '  --home <dir>         HOME to install into (isolated tests)',
    '  --config <dir>       DSH_WFXM_CONFIG_DIR (default ~/.config/dsh-wfxm)',
    '  --data <dir>         DSH_WFXM_DATA_DIR (default per install shape)',
    '  --dsh-home <dir>     DSH_HOME (default ~/.dsh)',
    '  --env-file <path>    serve.env to render/read (default <configDir>/serve.env)',
    '  --root <dir>         repository or extracted release root',
  ].join('\n')
}

function fail(message, code = 2) {
  console.error(`setup: ${message}`)
  process.exit(code)
}

/* --------------------------------------------------------------- context */

function parseAnswers(path) {
  if (!path) return {}
  const file = resolve(path)
  if (!existsSync(file)) fail(`--answers not found: ${file}`)
  const parsed = parseYaml(readFileSync(file, 'utf8'), { file })
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(`--answers must be a mapping: ${file}`)
  }
  return parsed
}

function buildContext() {
  const root = resolve(option('root', moduleRoot))
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  const homeOption = option('home')
  const home = homeOption ? resolve(homeOption) : (env.HOME?.trim() || homedir())
  env.HOME = home
  if (homeOption) {
    delete env.XDG_CONFIG_HOME
    delete env.XDG_DATA_HOME
  }
  const envFileOption = option('env-file')
  // serve.env always lives in the config dir, so the `--env-file` form every
  // printed next command uses also identifies the config dir.
  const envFileDir = envFileOption !== null && basename(resolve(envFileOption)) === 'serve.env'
    ? dirname(resolve(envFileOption))
    : null
  const configDir = resolve(option('config', env.DSH_WFXM_CONFIG_DIR ?? envFileDir ?? userConfigDir(env)))
  env.DSH_WFXM_CONFIG_DIR = configDir
  const envFile = resolve(envFileOption ?? join(configDir, 'serve.env'))
  env.DSH_WFXM_ENV_FILE = envFile
  const yamlFile = configFilePath(env)
  // An installed wfxm.yaml pins its data dir and DSH_HOME; a later manual
  // `setup --env-file …` must reuse them instead of falling back to the
  // defaults, or re-rendering would move the runtime data elsewhere.
  const pinned = readPinnedRuntime(yamlFile, env)
  const dataOption = option('data')
  const dataRoot = dataOption
    ? resolve(dataOption)
    : (env.DSH_WFXM_DATA_DIR ? resolve(env.DSH_WFXM_DATA_DIR)
      : (pinned.dataDir ? resolve(pinned.dataDir) : userDataRoot(env)))
  if (dataOption || (pinned.dataDir !== '' && !env.DSH_WFXM_DATA_DIR)) env.DSH_WFXM_DATA_DIR = dataRoot
  const dshHomeOption = option('dsh-home')
  if (dshHomeOption) env.DSH_HOME = resolve(dshHomeOption)
  const dshHome = env.DSH_HOME?.trim() || pinned.dshHome || join(env.HOME, '.dsh')
  env.DSH_HOME = dshHome
  // Pin the validated executable now; a bare `dsh` would be re-resolved by
  // cron/systemd later and could select a different installation.
  const dshResolved = resolveCommand(env.DSH_WFXM_DSH_BIN?.trim() || 'dsh', env)
  if (dshResolved !== null) env.DSH_WFXM_DSH_BIN = dshResolved
  return {
    root,
    home,
    configDir,
    dataRoot,
    dshHome,
    envFile,
    yamlFile,
    env,
    dryRun: has('dry-run'),
    json: has('json'),
    nonInteractive: has('non-interactive') || has('json') || !process.stdin.isTTY,
    answers: parseAnswers(option('answers')),
    command: process.argv.slice(0, 2).join(' '),
    embedded: process.env.DSH_WFXM_EMBEDDED === '1',
  }
}

/* ------------------------------------------------------------- utilities */

function runScript(ctx, script, scriptArgs, { input = null, inherit = false, timeout = 600_000 } = {}) {
  const result = spawnSync(process.execPath, [join(ctx.root, 'scripts', script), ...scriptArgs], {
    cwd: ctx.root,
    env: ctx.env,
    encoding: 'utf8',
    timeout,
    ...(inherit ? { stdio: 'inherit' } : {}),
    ...(input === null || inherit ? {} : { input }),
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? null,
  }
}

function tail(result, limit = 800) {
  return `${result.stderr || ''}\n${result.stdout || ''}`.trim().slice(-limit)
}

function expandPath(value, env) {
  if (typeof value !== 'string') return value
  if (value === '~') return env.HOME
  if (value.startsWith('~/')) return join(env.HOME, value.slice(2))
  return value
}

/**
 * Layout pinned by an existing wfxm.yaml. Best-effort: a broken file is
 * reported by the stage that reads it, not by the context builder.
 */
function readPinnedRuntime(file, env) {
  try {
    const { fileConfig } = readWfxmConfig({ file, env })
    const runtime = fileConfig?.runtime ?? {}
    const pick = (value) => (typeof value === 'string' && value.trim() !== ''
      ? expandPath(value.trim(), env)
      : '')
    return { dataDir: pick(runtime.dataDir), dshHome: pick(runtime.dshHome) }
  } catch {
    return { dataDir: '', dshHome: '' }
  }
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

function loadConfig(ctx) {
  const read = readWfxmConfig({ file: ctx.yamlFile, env: ctx.env })
  const resolved = resolveWfxmConfig(read.fileConfig, { env: ctx.env, repoRoot: ctx.root })
  return { ...read, resolved }
}

function baseFileConfig(ctx) {
  const read = readWfxmConfig({ file: ctx.yamlFile, env: ctx.env })
  if (read.exists) return JSON.parse(JSON.stringify(read.fileConfig))
  return resolveWfxmConfig({}, { env: ctx.env, repoRoot: ctx.root }).config
}

function saveYaml(ctx, config) {
  config.schemaVersion = 1
  // Pin DSH_HOME so the commands printed after install (doctor/status/pair)
  // resolve the same credentials store as the running service, even when the
  // install used a non-default --dsh-home.
  config.runtime = { ...(config.runtime ?? {}), dshHome: ctx.dshHome }
  const text = stringifyWfxmConfig(config)
  if (existsSync(ctx.yamlFile) && readFileSync(ctx.yamlFile, 'utf8') === text) return { written: false, unchanged: true }
  if (ctx.dryRun) return { written: false }
  if (existsSync(ctx.yamlFile)) {
    const backup = backupPathFor(ctx.yamlFile)
    copyFileSync(ctx.yamlFile, backup)
    chmodSync(backup, 0o600)
  }
  writePrivateFile(ctx.yamlFile, text, { mode: 0o600 })
  return { written: true }
}

function ensureEnvFile(ctx) {
  if (ctx.dryRun || existsSync(ctx.envFile)) return
  // Node 24 rejects a missing `--env-file` value before the script starts, so
  // the render target must exist even when it is still empty.
  writePrivateFile(ctx.envFile, '# dsh-wfxm runtime env (created by wfxm setup)\n', { mode: 0o600 })
}

function renderServeEnv(ctx) {
  ensureEnvFile(ctx)
  const run = runScript(ctx, 'config.mjs', [
    'render', '--file', ctx.yamlFile, '--env-file', ctx.envFile,
  ], { timeout: 60_000 })
  return { ok: run.status === 0, detail: run.status === 0 ? '' : tail(run) }
}

function validateYaml(ctx) {
  const run = runScript(ctx, 'config.mjs', [
    'validate', '--file', ctx.yamlFile, '--json',
  ], { timeout: 60_000 })
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch {
    return { ok: false, errors: [{ field: '$', message: tail(run) }], warnings: [] }
  }
  return { ...report, ok: report.ok === true }
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function feishuPaths(ctx, config) {
  const defaults = defaultFeishuPaths({ env: ctx.env })
  return {
    configPath: resolve(expandPath(config.feishu?.configPath ?? defaults.configPath, ctx.env)),
    credentialsPath: resolve(expandPath(config.feishu?.credentialsPath ?? defaults.credentialsPath, ctx.env)),
  }
}

function readBot(configPath, appId = null) {
  const parsed = readJsonFile(configPath)
  const bots = Array.isArray(parsed?.bots) ? parsed.bots : []
  if (appId) return bots.find((bot) => bot?.appId === appId) ?? null
  return bots[0] ?? null
}

function feishuReady(ctx, config) {
  const paths = feishuPaths(ctx, config)
  const appId = config.feishu?.appId ?? null
  const bot = readBot(paths.configPath, appId)
  if (bot === null) return { ready: false, paths, bot: null, refsReady: false }
  const refs = readRefsFile(paths.credentialsPath).refs
  return {
    ready: typeof bot.secretRef === 'string' && refs.has(bot.secretRef),
    paths,
    bot,
    refsReady: typeof bot.secretRef === 'string' && refs.has(bot.secretRef),
  }
}

// One shared reader for the whole run. A fresh readline interface per question
// loses every line that was already buffered (pasted or piped input) when the
// first interface closes: later questions wait for input that can never arrive
// and the process exits with 13 (unsettled top-level await).
const lineInput = { rl: null, lines: [], closed: false, waiters: [] }

function inputInterface() {
  if (lineInput.rl !== null) return lineInput
  lineInput.rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    // Prompts are written outside readline, so terminal mode would redraw the
    // line with its default `> ` marker after a backspace. Leave line editing
    // to the tty driver instead.
    terminal: false,
  })
  lineInput.rl.on('line', (line) => {
    const waiter = lineInput.waiters.shift()
    if (waiter) waiter(line)
    else lineInput.lines.push(line)
  })
  lineInput.rl.on('close', () => {
    lineInput.closed = true
    lineInput.rl = null
    for (const waiter of lineInput.waiters.splice(0)) waiter(null)
  })
  return lineInput
}

// Detach without marking the input as ended: used by askSecret, which needs
// raw stdin. Queued lines are kept for the next question.
function closeInputInterface() {
  const rl = lineInput.rl
  if (rl === null) return
  lineInput.rl = null
  rl.removeAllListeners('line')
  rl.removeAllListeners('close')
  rl.close()
}

function nextLine() {
  if (lineInput.lines.length > 0) return Promise.resolve(lineInput.lines.shift())
  if (lineInput.closed) return Promise.resolve(null)
  inputInterface()
  if (lineInput.lines.length > 0) return Promise.resolve(lineInput.lines.shift())
  if (lineInput.closed) return Promise.resolve(null)
  return new Promise((resolveAnswer) => lineInput.waiters.push(resolveAnswer))
}

async function ask(ctx, question, defaultValue = '') {
  if (ctx.nonInteractive) return defaultValue
  const suffix = defaultValue === '' ? '' : ` [${defaultValue}]`
  process.stdout.write(`${question}${suffix}: `)
  const raw = await nextLine()
  // EOF (Ctrl-D or closed pipe) keeps the default instead of hanging.
  if (raw === null) return defaultValue
  const answer = raw.trim()
  return answer === '' ? defaultValue : answer
}

async function askYesNo(ctx, question, defaultValue = true) {
  if (ctx.nonInteractive) return defaultValue
  for (;;) {
    const answer = (await ask(ctx, `${question} (y/n)`, defaultValue ? 'y' : 'n')).trim()
    if (/^y(es)?$/i.test(answer)) return true
    if (/^n(o)?$/i.test(answer)) return false
    // Anything else used to be read as "no" without a word; say so instead.
    process.stdout.write('  请输入 y 或 n\n')
  }
}

async function askSecret(ctx, label) {
  if (ctx.nonInteractive || !process.stdin.isTTY) return ''
  closeInputInterface()
  process.stdout.write(`${label}: `)
  return new Promise((resolveSecret) => {
    let value = ''
    const finish = () => {
      process.stdin.setRawMode?.(false)
      process.stdin.pause()
      process.stdin.removeListener('data', onData)
    }
    const onData = (chunk) => {
      const text = chunk.toString('utf8')
      for (const char of text) {
        if (char === '\u0003') {
          finish()
          process.stdout.write('\n')
          resolveSecret('')
          return
        }
        if (char === '\r' || char === '\n') {
          finish()
          process.stdout.write('\n')
          // Masked input still needs a receipt: users can confirm the length
          // and the last four characters without exposing the whole secret.
          if (value.trim() !== '') {
            const tail = value.trim().slice(-4)
            process.stdout.write(`  已接收 ${value.trim().length} 位，末 4 位 ****${tail}\n`)
          }
          resolveSecret(value.trim())
          return
        }
        if (char === '\u007f' || char === '\b') {
          if (value !== '') {
            value = value.slice(0, -1)
            process.stdout.write('\b \b')
          }
          continue
        }
        value += char
        process.stdout.write('*')
      }
    }
    process.stdin.setRawMode?.(true)
    process.stdin.resume()
    process.stdin.on('data', onData)
  })
}

/**
 * Numbered menu. An answer may be an index, a literal value (power users and
 * scripted tests type provider ids / model names directly) or empty for the
 * default; only `CUSTOM_CHOICE` switches to a free-text follow-up.
 */
async function askChoice(ctx, title, options, fallbackIndex = 0) {
  if (ctx.nonInteractive) return options[fallbackIndex]?.value ?? ''
  const lines = [title]
  options.forEach((choice, index) => {
    const hint = choice.hint ? `  — ${choice.hint}` : ''
    lines.push(`  ${index + 1}) ${choice.label}${hint}`)
  })
  process.stdout.write(`${lines.join('\n')}\n`)
  const answer = await ask(ctx, '选择编号，或直接输入', String(fallbackIndex + 1))
  const index = Number.parseInt(answer, 10)
  const picked = /^\d+$/.test(answer)
    ? options[index - 1] ?? null
    : options.find((option) => option.value === answer) ?? null
  // Echo what the answer resolved to: pressing Enter on a default otherwise
  // looks identical to having typed nothing at all.
  process.stdout.write(`  → ${picked?.label ?? answer}\n`)
  return picked?.value ?? answer
}

async function askModelChoice(ctx, title, options, fallback) {
  const found = options.findIndex((option) => option.value === fallback)
  const curated = options.some((option) => option.value !== CUSTOM_CHOICE)
  // A provider without curated models has nothing to choose: a one-item
  // "type it yourself" menu is just an extra step.
  const chosen = curated ? await askChoice(ctx, title, options, found >= 0 ? found : 0) : CUSTOM_CHOICE
  if (chosen === CUSTOM_CHOICE) return (await ask(ctx, title, fallback)).trim()
  return chosen
}

/**
 * Provider + model for one role. Known providers keep their built-in endpoint
 * and key ref; a custom provider is the only case that asks for a base URL and
 * a credential ref name, so both roles behave the same way.
 */
async function askRole(ctx, label, current) {
  const providers = providerMenuOptions(current.provider)
  const index = Math.max(0, providers.findIndex((option) => option.value === current.provider))
  let provider = String(await askChoice(ctx, `${label} provider`, providers, index))
  if (provider === CUSTOM_CHOICE) provider = (await ask(ctx, 'provider id', current.provider)).trim()
  const role = { provider }
  if (!findModelProvider(provider)) {
    const baseUrl = (await ask(ctx, `${label} baseUrl（留空用 provider 默认）`, '')).trim()
    if (baseUrl !== '') role.baseUrl = baseUrl
    role.apiKeyRef = (await ask(ctx, `${label} API key ref 名`, keyRefFor(provider))).trim() || keyRefFor(provider)
  }
  const fallbackModel = provider === current.provider ? current.model : ''
  role.model = await askModelChoice(ctx, `${label} model`, modelMenuOptions(provider), fallbackModel)
  return role
}

/**
 * Interactive image-provider answers. Base URL is only a question for a
 * gateway dsh does not know; known providers carry their endpoint already.
 * The key is collected separately (hidden) after the config is assembled.
 */
async function promptMedia(ctx) {
  const currentProvider = ctx.answers?.media?.provider ?? null
  const providers = mediaProviderMenuOptions(currentProvider ?? '')
  const providerIndex = Math.max(0, providers.findIndex((option) => option.value === (currentProvider ?? 'minimax')))
  const provider = String(await askChoice(ctx, '图片 provider', providers, providerIndex)).toLowerCase()
  const known = findMediaProvider(provider)
  const baseUrl = !known || mediaNeedsBaseUrl(provider)
    ? await ask(ctx, '图片 API baseUrl（自建网关必填）', known?.baseUrl ?? '')
    : known.baseUrl
  const imageModel = await askModelChoice(
    ctx,
    '图片生成模型',
    mediaModelMenuOptions(provider, 'image'),
    known?.imageModels?.[0] ?? 'gpt-image-1',
  )
  const understandModel = await askModelChoice(
    ctx,
    '图片理解模型',
    mediaModelMenuOptions(provider, 'understand'),
    known?.understandModels?.[0] ?? 'gpt-4.1-mini',
  )
  return { provider, ...(baseUrl === '' ? {} : { baseUrl }), imageModel, understandModel }
}

/** `next` is a command or a list of them; multi-line text is split for display. */
function toLines(value) {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  return list
    .flatMap((entry) => String(entry).split('\n'))
    .filter((line) => line.trim() !== '')
}

function result(status, detail, extra = {}) {
  const shape = { status, detail, ...extra }
  // A single string must not be iterated character by character when printed.
  if (extra.next !== undefined) shape.next = toLines(extra.next)
  return shape
}

/* ---------------------------------------------------------------- stages */

function preflight(ctx) {
  const items = []
  const add = (id, status, detail, remediation = null) => items.push({ id, status, detail, ...(remediation ? { remediation } : {}) })

  add(
    'node',
    nodeSatisfies(process.versions.node, NODE_MIN_VERSION) ? 'PASS' : 'FAIL',
    `${process.versions.node}（要求 >= ${NODE_MIN_VERSION}）`,
    nodeSatisfies(process.versions.node, NODE_MIN_VERSION)
      ? null
      : `把 Node ${NODE_MIN_VERSION}+ 放到 PATH 前，或在 serve.env 设置 DSH_WFXM_NODE_BIN。`,
  )
  add(
    'platform',
    isSupportedPlatform() ? 'PASS' : 'FAIL',
    describePlatform(),
    isSupportedPlatform() ? null : '当前发布只承诺 linux/x64；其他平台请从源码自行验证。',
  )

  const info = readReleaseInfo(ctx.root)
  add('release', 'PASS', `${info.version ?? 'unknown'} (${info.kind})`, info.manifestPath)

  const dshBin = ctx.env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const dsh = resolveCommand(dshBin, ctx.env)
  if (dsh === null) {
    add('dsh', 'FAIL', `找不到可执行的 dsh：${dshBin}`,
      `安装 @deepseek-ai/dsh@${DSH_PINNED_VERSION}，或设置 DSH_WFXM_DSH_BIN 为绝对路径。`)
  } else {
    const run = spawnSync(dsh, ['--version'], {
      env: ctx.env,
      encoding: 'utf8',
      timeout: 30_000,
    })
    const version = `${run.stdout ?? ''}${run.stderr ?? ''}`.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null
    add(
      'dsh',
      run.status === 0 && version !== null ? (version === DSH_PINNED_VERSION ? 'PASS' : 'WARN') : 'FAIL',
      run.status === 0 && version !== null ? `${version} (${dsh})` : `${dsh} 无法执行 --version`,
      run.status !== 0 || version === null
        ? `确认 dsh 使用 Node >= 24.9；当前基线 ${DSH_PINNED_VERSION}。`
        : version === DSH_PINNED_VERSION ? null : `验证基线为 ${DSH_PINNED_VERSION}，其他版本可能出现 profile 不兼容。`,
    )
  }

  if (info.kind === 'runtime') {
    add('source-toolchain', 'SKIP', 'runtime 包无需 pnpm install/build')
  } else {
    const missingLib = ['orchestrator', 'executor', 'feishu', 'media']
      .filter((name) => !existsSync(join(ctx.root, 'plugins', name, 'lib', 'index.js')))
    if (missingLib.length === 0) {
      add('source-toolchain', 'PASS', '已构建插件产物；无需 pnpm install')
    } else if (!existsSync(join(ctx.root, 'node_modules'))) {
      add('source-toolchain', 'FAIL', '缺少 node_modules 与插件产物',
        '在仓库根执行 corepack pnpm install --frozen-lockfile，然后重跑 wfxm setup。')
    } else {
      add('source-toolchain', 'WARN', `缺少插件产物：${missingLib.join(', ')}；profiles 阶段会构建`,
        null)
    }
  }

  const existingParent = (() => {
    let cursor = ctx.configDir
    while (!existsSync(cursor) && dirname(cursor) !== cursor) cursor = dirname(cursor)
    return cursor
  })()
  let writable = true
  try {
    accessSync(existingParent, constants.W_OK)
  } catch {
    writable = false
  }
  add('config-dir', writable ? 'PASS' : 'FAIL', `${ctx.configDir}${writable ? '' : '（父目录不可写）'}`,
    writable ? null : `让当前用户对 ${existingParent} 有写权限。`)

  const failed = items.filter((item) => item.status === 'FAIL')
  const warnings = items.filter((item) => item.status === 'WARN')
  return result(failed.length > 0 ? 'failed' : 'ok',
    failed.length > 0
      ? `${failed.length} 项前置条件未满足`
      : `${items.length} 项检查通过${warnings.length > 0 ? `（${warnings.length} 个警告）` : ''}`,
    { items })
}

function dirs(ctx) {
  if (!ctx.dryRun) {
    ensureDir(ctx.configDir)
    ensureDir(join(ctx.configDir, 'credentials'))
  }
  const run = runScript(ctx, 'deploy-user.mjs', [
    '--home', ctx.home,
    '--config', ctx.configDir,
    '--data', ctx.dataRoot,
    ...(ctx.dryRun ? ['--dry-run'] : []),
  ], { timeout: 60_000 })
  if (run.status !== 0) return result('failed', tail(run))

  const read = readWfxmConfig({ file: ctx.yamlFile, env: ctx.env })
  if (!read.exists && !ctx.dryRun) {
    const env = existsSync(ctx.envFile) ? { ...loadEnvFile(ctx.envFile), ...ctx.env } : ctx.env
    saveYaml(ctx, configFromEnv(env))
  }
  const created = read.exists ? 'wfxm.yaml 已存在' : (ctx.dryRun ? '将创建 wfxm.yaml' : '已创建 wfxm.yaml')
  return result('ok', `${ctx.configDir} · ${ctx.envFile} · ${created}`)
}

function profiles(ctx) {
  const info = readReleaseInfo(ctx.root)
  if (info.kind !== 'runtime') {
    const needsBuild = ['orchestrator', 'executor', 'feishu', 'media', 'governance', 'svcops', 'mail', 'im', 'knowledge']
      .some((name) => !existsSync(join(ctx.root, 'plugins', name, 'lib', 'index.js')))
    if (needsBuild && !ctx.dryRun) {
      const build = runScript(ctx, 'build.mjs', [], { timeout: 600_000 })
      if (build.status !== 0) return result('failed', `构建失败：${tail(build)}`)
    }
  }
  const run = runScript(ctx, 'install-profiles.mjs', [
    ...(ctx.dryRun ? [] : ['--fix']),
    ...(existsSync(ctx.envFile) ? ['--env-file', ctx.envFile] : []),
    '--dsh-home', ctx.dshHome,
  ], { timeout: 600_000 })
  if (run.status !== 0) return result('failed', tail(run))
  return result('ok', ctx.dryRun ? '将初始化/接线 sdk 与 headless' : 'sdk 与 headless 已接线')
}

async function feishu(ctx) {
  const read = readWfxmConfig({ file: ctx.yamlFile, env: ctx.env })
  const config = read.exists ? read.fileConfig : baseFileConfig(ctx)
  const paths = feishuPaths(ctx, config)
  const state = feishuReady(ctx, config)

  const answer = ctx.answers.feishu ?? {}
  let appId = answer.appId ?? config.feishu?.appId ?? ctx.env.DSH_WFXM_FEISHU_APP_ID?.trim() ?? state.bot?.appId ?? ''
  if (!appId) appId = await ask(ctx, '飞书 App ID (cli_...)')
  if (!/^cli_[A-Za-z0-9]+$/.test(appId)) {
    return result('pending',
      appId === '' ? '尚未提供飞书 App ID' : `App ID 格式不合法：${appId}`,
      { next: `${join(ctx.root, 'dsh-wfxm')} setup-feishu --app-id cli_... --env-file ${ctx.envFile}` })
  }

  if (state.ready && state.bot.appId === appId) {
    if (!ctx.dryRun) {
      const next = baseFileConfig(ctx)
      next.feishu = {
        ...next.feishu,
        appId,
        secretRef: state.bot.secretRef,
        domain: state.bot.domain ?? config.feishu?.domain ?? 'feishu',
        configPath: paths.configPath,
        credentialsPath: paths.credentialsPath,
      }
      const saved = saveYaml(ctx, next)
      if (saved.written || !existsSync(ctx.envFile)) renderServeEnv(ctx)
    }
    return result('skipped', `飞书已配置（appId ${appId}，secret 未输出）`)
  }

  const secretRef = answer.secretRef ?? state.bot?.secretRef ?? config.feishu?.secretRef ?? 'FEISHU_APP_SECRET'
  const domain = answer.domain ?? state.bot?.domain ?? config.feishu?.domain ?? 'feishu'
  const secretFile = answer.appSecretFile ? resolve(answer.appSecretFile) : null
  let secretInput = null
  if (secretFile !== null) {
    if (!existsSync(secretFile)) return result('failed', `--answers feishu.appSecretFile 不存在：${secretFile}`)
    secretInput = readFileSync(secretFile, 'utf8').trim()
    if (secretInput === '') return result('failed', `飞书 secret 文件为空：${secretFile}`)
  } else if (typeof answer.appSecretEnv === 'string' && answer.appSecretEnv.trim() !== '') {
    // `install.mjs` puts the value here from the user's deploy.env: the secret
    // stays out of argv and out of the answers file.
    const name = answer.appSecretEnv.trim()
    const value = ctx.env[name]
    if (typeof value !== 'string' || value.trim() === '') {
      return result('pending', `answers.feishu.appSecretEnv 指向的 ${name} 没有值`,
        { next: `在 env 文件或环境变量中提供 ${name}，或运行 ${join(ctx.root, 'dsh-wfxm')} setup-feishu --app-id ${appId} --env-file ${ctx.envFile}` })
    }
    secretInput = value.trim()
  } else if (ctx.nonInteractive) {
    return result('pending', '非交互模式缺少 feishu.appSecretFile',
      { next: `在 answers 文件提供 feishu.appSecretFile，或运行 ${join(ctx.root, 'dsh-wfxm')} setup-feishu --app-id ${appId} --env-file ${ctx.envFile}` })
  }

  if (ctx.dryRun) {
    return result('dry-run', `将写入 ${paths.configPath} 与 ${paths.credentialsPath}（secret 不输出）`)
  }
  ensureEnvFile(ctx)

  const run = runScript(ctx, 'setup-feishu.mjs', [
    '--app-id', appId,
    '--secret-ref', secretRef,
    '--domain', domain,
    '--config', paths.configPath,
    '--credentials', paths.credentialsPath,
    '--env-file', ctx.envFile,
    ...(state.bot === null ? [] : ['--replace']),
    ...(secretInput === null ? [] : ['--app-secret-stdin']),
  ], { input: secretInput, inherit: secretInput === null, timeout: 120_000 })
  if (run.status !== 0) return result('failed', secretInput === null ? 'setup-feishu 未完成' : tail(run))

  const next = baseFileConfig(ctx)
  next.feishu = {
    ...next.feishu,
    appId,
    secretRef,
    domain,
    configPath: paths.configPath,
    credentialsPath: paths.credentialsPath,
  }
  saveYaml(ctx, next)
  const rendered = renderServeEnv(ctx)
  if (!rendered.ok) return result('failed', `serve.env 渲染失败：${rendered.detail}`)
  try {
    inspectFeishuConfig({ configPath: paths.configPath, credentialsPath: paths.credentialsPath, appId })
  } catch (error) {
    if (error instanceof FeishuConfigError) return result('failed', `写入后校验失败：${error.message}`)
    throw error
  }
  return result('ok', `appId ${appId} 已写入 ${paths.configPath}`)
}

function detectDshModel(ctx) {
  // `dsh --profile <missing> --dump-config` initializes the profile on disk.
  // Detection is read-only: without an existing sdk profile, fall back instead.
  if (!existsSync(join(ctx.dshHome, 'profiles', 'sdk', 'package.json'))) return null
  const dshBin = ctx.env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const run = spawnSync(dshBin, ['--profile', 'sdk', '--dump-config'], {
    cwd: ctx.root,
    env: ctx.env,
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (run.status !== 0) return null
  try {
    const entries = parseYaml(run.stdout, { file: 'dsh --dump-config' })
    const entry = Array.isArray(entries)
      ? entries.find((item) => item?.id === 'agent-default-model')
      : null
    const provider = entry?.config?.provider
    const model = entry?.config?.model
    return typeof provider === 'string' && typeof model === 'string' ? { provider, model } : null
  } catch {
    return null
  }
}

function applyRolePatch(ctx, profile, role) {
  const dir = join(ctx.dshHome, 'profiles', profile)
  if (!existsSync(join(dir, 'package.json'))) return { missing: true }
  const file = join(dir, 'cordis.patch.yml')
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const next = applyModelBlock(previous, role)
  if (next === previous) return { unchanged: true }
  if (ctx.dryRun) return { planned: true }
  if (previous !== '') {
    const backup = backupPathFor(file)
    copyFileSync(file, backup)
    chmodSync(backup, 0o600)
  }
  writePrivateFile(file, next, { mode: 0o600 })
  return { written: true }
}

function credentialPath(ctx, config) {
  const paths = defaultFeishuPaths({ env: ctx.env })
  return resolve(expandPath(config.feishu?.credentialsPath ?? paths.credentialsPath, ctx.env))
}

function writeRef(ctx, path, key, value) {
  const prior = readRefsFile(path)
  if (prior.refs.get(key) === value) return { unchanged: true }
  if (ctx.dryRun) return { planned: true }
  if (existsSync(path)) {
    const backup = backupPathFor(path)
    copyFileSync(path, backup)
    chmodSync(backup, 0o600)
  }
  writePrivateFile(path, mergeRefSecret(prior.text, key, value), { mode: 0o600 })
  return { written: true }
}

async function models(ctx) {
  const read = readWfxmConfig({ file: ctx.yamlFile, env: ctx.env })
  const current = read.exists ? read.fileConfig : baseFileConfig(ctx)
  const config = JSON.parse(JSON.stringify(current))
  const answers = ctx.answers.models ?? {}
  const notes = []

  let frontdesk = answers.frontdesk ?? config.models?.frontdesk ?? null
  if (!frontdesk) {
    const detected = detectDshModel(ctx) ?? { provider: 'deepseek-official', model: defaultModelFor('deepseek-official') }
    if (ctx.nonInteractive) {
      frontdesk = detected
    } else {
      frontdesk = await askRole(ctx, '前台/管家模型', detected)
      if (!findModelProvider(frontdesk.provider)) {
        notes.push(`${frontdesk.provider} 为自定义 provider；模型名需与服务商文档一致`)
      } else if (!findModelProvider(frontdesk.provider).models.some((item) => item.id === frontdesk.model)) {
        notes.push(`${frontdesk.model} 不在 ${frontdesk.provider} 的推荐列表，按手填使用`)
      }
    }
  }
  if (!frontdesk?.provider || !frontdesk?.model) {
    return result('pending', '缺少 models.frontdesk（provider/model）')
  }

  let task = answers.task ?? config.models?.task ?? null
  if (!task) {
    const inherit = ctx.nonInteractive ? true : await askYesNo(ctx, '任务模型与前台相同？', true)
    if (!inherit) {
      task = await askRole(ctx, '任务模型', frontdesk)
      if (!task.provider || !task.model) return result('pending', '任务模型 provider/model 不完整')
    }
  }

  config.models = { ...config.models, frontdesk }
  if (task) config.models.task = task
  else delete config.models.task

  if (ctx.dryRun) {
    notes.push('将写入 profile 模型 patch')
  } else {
    const frontdeskPatch = applyRolePatch(ctx, 'sdk', frontdesk)
    const taskPatch = applyRolePatch(ctx, 'headless', task ?? frontdesk)
    if (frontdeskPatch.missing || taskPatch.missing) {
      return result('pending', 'dsh profile 尚未初始化；先运行 wfxm setup --stage profiles',
        { next: `${join(ctx.root, 'dsh-wfxm')} setup --stage profiles --env-file ${ctx.envFile}` })
    }
    notes.push(`frontdesk → sdk (${frontdesk.provider}/${frontdesk.model})`)
    notes.push(`task → headless (${(task ?? frontdesk).provider}/${(task ?? frontdesk).model})`)
  }

  // A role is unusable without its credential. Env mode writes the key in
  // install.mjs; the wizard has to ask here, otherwise the first run stops at
  // doctor with "missing credential".
  // Model keys belong to dsh's own credentials store. The wfxm credentials
  // file (`DSH_WFXM_CREDENTIALS`) is for the Feishu secret and the media key;
  // dsh resolves role credentials from $DSH_HOME/.credentials.yaml.
  const credentials = join(ctx.dshHome, '.credentials.yaml')
  const existingRefs = existsSync(credentials) ? readRefsFile(credentials).refs : new Map()
  const keyRoles = [
    { name: '前台', role: frontdesk, answer: answers.frontdesk, envKey: ctx.env.DSH_WFXM_MODEL_API_KEY },
    ...(task && task.provider !== frontdesk.provider
      ? [{ name: '任务', role: task, answer: answers.task, envKey: '' }]
      : []),
  ]
  const seenRefs = new Set()
  for (const item of keyRoles) {
    const ref = String(item.answer?.apiKeyRef ?? item.role.apiKeyRef ?? keyRefFor(item.role.provider))
    if (seenRefs.has(ref)) continue
    seenRefs.add(ref)
    const supplied = String(item.answer?.apiKey ?? item.envKey ?? '').trim()
    if (supplied !== '') {
      const written = writeRef(ctx, credentials, ref, supplied)
      notes.push(written.planned
        ? `将写入 refs.${ref}`
        : written.written ? `已写入 refs.${ref}` : `refs.${ref} 已存在`)
      continue
    }
    if (existingRefs.get(ref)) {
      notes.push(`refs.${ref} 已存在`)
      continue
    }
    if (ctx.nonInteractive || ctx.dryRun) {
      notes.push(`未提供 refs.${ref}；模型调用会失败`)
      continue
    }
    const known = findModelProvider(item.role.provider)
    if (known?.keyHint) process.stdout.write(`  key 获取：${known.keyHint}\n`)
    const key = await askSecret(ctx, `${known?.label ?? item.role.provider} API key`)
    if (key !== '') {
      writeRef(ctx, credentials, ref, key)
      notes.push(`已写入 refs.${ref}`)
    } else {
      notes.push(`未提供 refs.${ref}；模型调用会失败，补 key 后重跑 setup --stage models`)
    }
  }

  let mediaAnswer = ctx.answers.media ?? null
  if (mediaAnswer === null && !config.media && !ctx.nonInteractive && !ctx.dryRun) {
    if (await askYesNo(ctx, '启用图片生成/理解？', false)) {
      mediaAnswer = await promptMedia(ctx)
    }
  }
  if (mediaAnswer) {
    const provider = String(mediaAnswer.provider ?? config.media?.provider ?? 'minimax').trim()
    const providerIds = MEDIA_PROVIDERS.map((item) => item.id)
    if (!providerIds.includes(provider)) {
      return result('failed', `media.provider 只能是 ${providerIds.join(' / ')}`)
    }
    const defaults = findMediaProvider(provider)
    const baseUrl = String(mediaAnswer.baseUrl ?? config.media?.baseUrl ?? defaults?.baseUrl ?? '').trim()
    const media = {
      provider,
      ...(baseUrl === '' ? {} : { baseUrl }),
      imageModel: mediaAnswer.imageModel ?? config.media?.imageModel ?? defaults?.imageModels?.[0],
      understandModel: mediaAnswer.understandModel
        ?? config.media?.understandModel
        ?? defaults?.understandModels?.[0],
      apiKeyRef: mediaAnswer.apiKeyRef ?? config.media?.apiKeyRef ?? MEDIA_API_KEY_REF,
    }
    if (mediaNeedsBaseUrl(provider) && baseUrl === '') {
      return result('failed', 'openai-compatible 需要 media.baseUrl（自建网关地址）')
    }
    config.media = media
    let key = mediaAnswer.apiKey ?? null
    if (mediaAnswer.apiKeyFile) {
      const file = resolve(mediaAnswer.apiKeyFile)
      if (!existsSync(file)) return result('failed', `media.apiKeyFile 不存在：${file}`)
      key = readFileSync(file, 'utf8').trim()
    } else if (!key) {
      key = ctx.env.DSH_WFXM_IMAGE_API_KEY?.trim() || ctx.env.MINIMAX_API_KEY?.trim() || null
    }
    if (!key && !ctx.nonInteractive && !ctx.dryRun) {
      if (defaults?.keyHint) process.stdout.write(`  key 获取：${defaults.keyHint}\n`)
      key = await askSecret(ctx, `${defaults?.label ?? provider} 图片 API key`)
    }
    if (key) {
      const ref = writeRef(ctx, credentialPath(ctx, config), media.apiKeyRef, key)
      notes.push(ref.planned
        ? `将写入 refs.${media.apiKeyRef}`
        : ref.written ? `已写入 refs.${media.apiKeyRef}` : 'refs 已存在')
    } else {
      notes.push(`未提供 ${media.apiKeyRef}；图片工具会明确报未配置`)
    }
  } else if (!config.media) {
    notes.push('图片能力未配置（可选）')
  }

  const speechAnswer = ctx.answers.models?.speech ?? null
  if (speechAnswer) {
    const speech = {
      provider: speechAnswer.provider ?? 'openai-compatible',
      model: speechAnswer.model ?? 'whisper-1',
      ...(speechAnswer.baseUrl ? { baseUrl: speechAnswer.baseUrl } : {}),
      ...(speechAnswer.apiKeyFile ? { apiKeyFile: resolve(speechAnswer.apiKeyFile) } : {}),
      ...(speechAnswer.language ? { language: speechAnswer.language } : {}),
    }
    if (Boolean(speech.baseUrl) !== Boolean(speech.apiKeyFile)) {
      return result('failed', 'models.speech 的 baseUrl 与 apiKeyFile 必须同时提供')
    }
    config.models.speech = speech
    notes.push('语音转写已配置')
  } else if (!config.models?.speech) {
    notes.push('语音转写未配置（可选）')
  }

  const saved = saveYaml(ctx, config)
  const rendered = ctx.dryRun || (!saved.written && existsSync(ctx.envFile)) ? { ok: true } : renderServeEnv(ctx)
  if (!rendered.ok) return result('failed', `serve.env 渲染失败：${rendered.detail}`)
  const validation = ctx.dryRun ? { ok: true, errors: [] } : validateYaml(ctx)
  const blocking = (validation.errors ?? []).filter((error) => !error.field.startsWith('feishu.'))
  if (blocking.length > 0) {
    const fields = blocking.map((error) => `${error.field}: ${error.message}`).join('; ')
    return result('failed', `配置校验失败：${fields}`)
  }
  if ((validation.errors ?? []).length > 0) notes.push('飞书尚未配置；运行 wfxm setup --stage feishu')
  return result('ok', notes.join('；'), {
    roles: {
      frontdesk: { provider: frontdesk.provider, model: frontdesk.model },
      task: { provider: (task ?? frontdesk).provider, model: (task ?? frontdesk).model },
      inherited: task === null,
    },
  })
}

function doctor(ctx) {
  const run = runScript(ctx, 'doctor.mjs', [
    '--json',
    ...(existsSync(ctx.envFile) ? ['--env-file', ctx.envFile] : []),
    ...(ctx.dryRun ? [] : ['--fix']),
  ], { timeout: 600_000 })
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch {
    return result('failed', `doctor 输出无法解析（exit ${run.status ?? 'null'}）：${tail(run)}`)
  }
  const failed = (report.checks ?? []).filter((check) => check.status === 'FAIL')
  const warnings = (report.checks ?? []).filter((check) => check.status === 'WARN')
  const next = failed
    .map((check) => check.remediation)
    .filter((item) => typeof item === 'string' && item !== '')
  // Local checks cannot tell a working app from a deleted one: a real install
  // reported "0 FAIL" and then every message failed with `app has been deleted`.
  // Probe the live credential for interactive installs; a failure means "needs
  // you", never a silent success.
  let probeNote = ''
  const feishuWritten = existsSync(join(ctx.configDir, 'credentials', 'feishu.json'))
  if (!ctx.nonInteractive && !ctx.dryRun && failed.length === 0 && feishuWritten) {
    const probe = runScript(ctx, 'doctor.mjs', [
      '--json',
      '--probe-feishu',
      ...(existsSync(ctx.envFile) ? ['--env-file', ctx.envFile] : []),
    ], { timeout: 120_000 })
    let probeReport = null
    try {
      probeReport = JSON.parse(probe.stdout)
    } catch {
      probeReport = null
    }
    const check = (probeReport?.checks ?? []).find((item) => item.id === 'feishu-probe')
    if (check && check.status !== 'PASS') {
      probeNote = check.detail
      if (typeof check.remediation === 'string' && check.remediation !== '') next.push(check.remediation)
    }
  }
  const summary = `${failed.length} FAIL · ${warnings.length} WARN${probeNote === '' ? '' : ' · 飞书在线鉴权未通过'}`
  const status = failed.length > 0
    ? (run.status === 0 ? 'ok' : run.status === 1 ? 'pending' : 'failed')
    : probeNote === '' ? 'ok' : 'pending'
  return {
    ...result(status, summary, {
      checks: [...(report.checks ?? []), ...(probeNote === '' ? [] : [{ id: 'feishu-probe', status: 'FAIL', detail: probeNote }])],
      next,
    }),
    reportOk: report.ok === true && probeNote === '',
  }
}

function summary(ctx, results) {
  const config = baseFileConfig(ctx)
  const state = feishuReady(ctx, config)
  const cli = join(ctx.root, 'dsh-wfxm')
  const next = []
  if (!state.ready) {
    next.push(`${cli} setup-feishu --app-id cli_... --env-file ${ctx.envFile}`)
  }
  if (!config.models?.frontdesk) {
    next.push(`${cli} setup --stage models --env-file ${ctx.envFile}`)
  }
  if (state.ready && config.models?.frontdesk) {
    next.push(`${cli} doctor --probe-feishu --env-file ${ctx.envFile}`)
    next.push(`${cli} pair code --env-file ${ctx.envFile}`)
    next.push(`${cli} start --supervise --env-file ${ctx.envFile}`)
  }
  if (next.length === 0) next.push(`${cli} doctor --env-file ${ctx.envFile}`)
  const pending = results.some((item) => item.status === 'pending')
  const failed = results.some((item) => item.status === 'failed')
  return result(failed ? 'failed' : pending ? 'pending' : 'ok',
    failed ? '流水线在某一步失败，请先修复' : pending ? '还差上面的下一步' : '可以绑定飞书并启动',
    { next })
}

/* ---------------------------------------------------------------- output */

function printStage(ctx, item) {
  if (ctx.json) return
  const label = {
    ok: 'ok',
    skipped: 'skip',
    pending: 'next',
    failed: 'FAIL',
    'dry-run': 'plan',
  }[item.status] ?? item.status
  console.log(`${label.padEnd(5)} ${item.name.padEnd(9)} ${item.detail ?? ''}`)
  for (const check of item.items ?? []) {
    if (check.status === 'FAIL' || check.status === 'WARN') {
      console.log(`      ${check.status.padEnd(4)} ${check.id}: ${check.detail}`)
      if (check.remediation) console.log(`           → ${check.remediation}`)
    }
  }
  for (const check of (item.checks ?? []).filter((entry) => entry.status === 'FAIL')) {
    console.log(`      FAIL ${check.id}: ${check.detail}`)
    if (check.remediation) console.log(`           → ${check.remediation}`)
  }
  // install.mjs prints the next commands once; repeating them under the
  // summary stage would show every command twice.
  if (!(ctx.embedded === true && item.name === 'summary')) {
    for (const step of toLines(item.next)) console.log(`      → ${step}`)
  }
}

function emit(ctx, results, exitCode) {
  const lastSummary = results.find((item) => item.name === 'summary')
  const nextCommands = toLines(lastSummary?.next)
  if (ctx.json) {
    const body = {
      ok: !results.some((item) => item.status === 'failed'),
      complete: !results.some((item) => item.status === 'failed' || item.status === 'pending'),
      exitCode,
      root: ctx.root,
      home: ctx.home,
      configFile: ctx.yamlFile,
      envFile: ctx.envFile,
      dryRun: ctx.dryRun,
      stages: results,
      next: nextCommands,
    }
    console.log(JSON.stringify(body, null, 2))
    return
  }
  const failed = results.filter((item) => item.status === 'failed')
  const pending = results.filter((item) => item.status === 'pending')
  console.log('')
  if (failed.length > 0) {
    console.log(`setup stopped: ${failed.map((item) => item.name).join(', ')}`)
  } else if (pending.length > 0) {
    console.log(`setup incomplete: ${pending.map((item) => item.name).join(', ')}`)
  } else {
    console.log('setup complete')
  }
  // When install.mjs drives setup, it prints one consolidated summary and the
  // next steps, so repeating paths/commands here only adds noise.
  if (ctx.embedded === true) return
  console.log(`config ${ctx.yamlFile}`)
  console.log(`env    ${ctx.envFile}`)
  if (nextCommands.length > 0) {
    console.log('next:')
    for (const command of nextCommands) console.log(`  ${command}`)
  }
}

/* ------------------------------------------------------------------ main */

async function main() {
  if (has('help') || has('h')) {
    console.log(usage())
    return 0
  }
  if (has('manifest')) {
    const manifest = {
      schemaVersion: 1,
      stages: [
        { name: 'preflight', description: 'Node/platform/dsh/pnpm and writable config dirs' },
        { name: 'dirs', description: 'create config, credentials and data dirs; seed wfxm.yaml' },
        { name: 'profiles', description: 'build source plugins and wire dsh sdk/headless profiles' },
        { name: 'feishu', description: 'write Feishu app id and hidden app secret' },
        { name: 'models', description: 'front-desk/task model roles and optional image/speech' },
        { name: 'doctor', description: 'run doctor --json and report remaining gaps' },
        { name: 'summary', description: 'machine-readable result and next commands' },
      ],
    }
    console.log(JSON.stringify(manifest, null, 2))
    return 0
  }

  const stage = option('stage', 'all')
  if (stage !== 'all' && !STAGES.includes(stage)) {
    fail(`unknown --stage ${stage}; expected all|${STAGES.join('|')}`)
  }
  const ctx = buildContext()
  if (!ctx.dryRun) {
    ensureDir(ctx.configDir)
    ensureDir(join(ctx.configDir, 'credentials'))
  }

  const handlers = { preflight, dirs, profiles, feishu, models, doctor, summary }
  const requested = stage === 'all' ? [...STAGES] : [stage]
  const results = []
  for (const name of requested) {
    if (name === 'summary') continue
    let item
    try {
      item = await handlers[name](ctx)
    } catch (error) {
      item = result('failed', error instanceof Error ? error.message : String(error))
    }
    results.push({ name, ...item })
    printStage(ctx, results.at(-1))
    if (item.status === 'failed') break
  }
  if (stage === 'all' || stage === 'summary') {
    const item = summary(ctx, results)
    results.push({ name: 'summary', ...item })
    printStage(ctx, results.at(-1))
  }

  const failed = results.some((item) => item.status === 'failed')
  const pending = results.some((item) => item.status === 'pending')
  const exitCode = failed ? 1 : pending ? 2 : 0
  emit(ctx, results, exitCode)
  return exitCode
}

try {
  process.exitCode = await main()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
} finally {
  closeInputInterface()
}
