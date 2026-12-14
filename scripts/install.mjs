#!/usr/bin/env node
/**
 * One-command install (docs/31 §4.4).
 *
 *   ./install.sh [--env-file <path>] [--no-start] [--no-pair] [--dry-run] [--json]
 *
 * The user owns exactly one file: `~/.config/dsh-wfxm/deploy.env`
 * (template: `deploy/wfxm.env.example`). Directories, dsh profiles, Feishu
 * credentials, model roles, the background service and the first `/bind` code
 * are all derived from it, so the only commands a user needs are this one, and
 * this one again after editing the env file.
 *
 * No `export`, no `unset`, no PATH surgery: the shell wrapper
 * (`install.sh`) resolves Node >= 24 and drops `LD_LIBRARY_PATH` before exec.
 * Secrets are read from the env file and written to `0600` credential files;
 * they never appear on argv or in output.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  NODE_MIN_VERSION,
  describePlatform,
  isSupportedPlatform,
  nodeSatisfies,
} from './lib/compat.mjs'
import { loadEnvFile } from './lib/env-file.mjs'
import { resolveExecutable } from './lib/executable.mjs'
import { mergeRefSecret, readRefsFile, writePrivateFile } from './lib/feishu-config.mjs'
import { userConfigDir, userDataRoot } from './lib/paths.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'
import { readWfxmConfig } from './lib/wfxm-config.mjs'

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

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
    'usage: ./install.sh [options]        (or: node -- scripts/install.mjs)',
    '',
    'options:',
    '  --env-file <path>   你的配置文件（默认 ~/.config/dsh-wfxm/deploy.env）',
    '  --no-start          只安装配置，不启动常驻服务',
    '  --no-pair           启动后不生成首次 /bind 配对码',
    '  --dry-run           只校验配置并打印将要执行的步骤，不写任何文件',
    '  --json              输出一份机器可读结果',
    '  --home <dir>        HOME（隔离测试用）',
    '  --config <dir>      配置目录（默认 ~/.config/dsh-wfxm）',
    '  --data <dir>        数据目录（默认 ~/.local/share/dsh-wfxm/data）',
    '  --dsh-home <dir>    DSH_HOME（默认 ~/.dsh）',
    '  --root <dir>        仓库或 Release 解包根目录',
    '',
    '首次运行会创建配置文件并退出（退出码 2）：填好后再运行同一条命令。',
    '退出码：0 完成 · 1 环境或步骤失败 · 2 还缺用户输入（配置文件未填）。',
  ].join('\n')
}

const steps = []
function record(id, status, detail) {
  steps.push({ id, status, detail })
}

function fail(message, code = 1) {
  console.error(`install: ${message}`)
  process.exit(code)
}

/* --------------------------------------------------------------- context */

function homePath(env) {
  return env.HOME?.trim() || homedir()
}

function buildContext() {
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  const homeOption = option('home')
  const configOption = option('config')
  const dataOption = option('data')
  const dshHomeOption = option('dsh-home')
  const home = homeOption ? resolve(homeOption) : homePath(env)
  env.HOME = home
  if (homeOption) {
    delete env.XDG_CONFIG_HOME
    delete env.XDG_DATA_HOME
  }
  const configDir = resolve(configOption ?? env.DSH_WFXM_CONFIG_DIR ?? userConfigDir(env))
  const dataOptionValue = dataOption ?? env.DSH_WFXM_DATA_DIR ?? null
  const dshHome = resolve(dshHomeOption ?? env.DSH_HOME ?? join(home, '.dsh'))
  env.DSH_WFXM_CONFIG_DIR = configDir
  env.DSH_HOME = dshHome
  return {
    root: resolve(option('root', moduleRoot)),
    home,
    configDir,
    dataOption: dataOptionValue,
    dataRoot: null,
    dshHome,
    env,
    dryRun: has('dry-run'),
    json: has('json'),
    noStart: has('no-start'),
    noPair: has('no-pair'),
    only: { home: homeOption !== null, config: configOption !== null, data: dataOption !== null, dshHome: dshHomeOption !== null },
    deployEnv: resolve(option('env-file', join(configDir, 'deploy.env'))),
    serveEnv: join(configDir, 'serve.env'),
    values: {},
    injected: {},
  }
}

/**
 * A user-level install always writes outside the code directory: a source
 * checkout would otherwise default to `<repo>/.wfxm/serve`, which is the
 * development database, not the installed one.
 */
function resolveDataRoot(ctx) {
  const explicit = ctx.dataOption ?? (String(ctx.values.DSH_WFXM_DATA_DIR ?? '').trim() || null)
  if (explicit) return resolve(expandTilde(explicit, ctx.home))
  return join(userDataRoot(ctx.env), 'data')
}

/**
 * Only the values the child scripts actually consume are exported. Passing the
 * whole file would make `configFromEnv` believe optional groups (MiniMax,
 * speech) are configured just because their defaults are written out.
 */
function injectableEnv(ctx) {
  const values = ctx.values
  const injected = { DSH_WFXM_DATA_DIR: ctx.dataRoot }
  const optional = [
    'DSH_WFXM_FEISHU_APP_ID', 'DSH_WFXM_FEISHU_DOMAIN', 'FEISHU_APP_SECRET',
    'DSH_WFXM_FRONTDESK_PROVIDER', 'DSH_WFXM_FRONTDESK_MODEL', 'DSH_WFXM_FRONTDESK_BASE_URL',
    'DSH_WFXM_TASK_PROVIDER', 'DSH_WFXM_TASK_MODEL', 'DSH_WFXM_TASK_BASE_URL',
    'DSH_WFXM_NODE_BIN', 'DSH_WFXM_DSH_BIN',
  ]
  for (const key of optional) {
    const value = String(values[key] ?? '').trim()
    if (value !== '') injected[key] = value
  }
  if (String(values.MINIMAX_API_KEY ?? '').trim() !== '') {
    for (const key of ['MINIMAX_API_KEY', 'MINIMAX_BASE_URL', 'MINIMAX_IMAGE_MODEL', 'MINIMAX_UNDERSTAND_MODEL']) {
      const value = String(values[key] ?? '').trim()
      if (value !== '') injected[key] = value
    }
  }
  if (String(values.DSH_WFXM_ASR_BASE_URL ?? '').trim() !== '') {
    for (const key of ['DSH_WFXM_ASR_BASE_URL', 'DSH_WFXM_ASR_API_KEY_FILE', 'DSH_WFXM_ASR_MODEL', 'DSH_WFXM_ASR_LANGUAGE']) {
      const value = String(values[key] ?? '').trim()
      if (value !== '') injected[key] = expandTilde(value, ctx.home)
    }
  }
  return injected
}

/* ------------------------------------------------------------- utilities */

function runScript(ctx, script, scriptArgs, { timeout = 600_000 } = {}) {
  const result = spawnSync(process.execPath, [join(ctx.root, 'scripts', script), ...scriptArgs], {
    cwd: ctx.root,
    env: { ...ctx.env, ...ctx.injected, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? null,
  }
}

function tail(result, limit = 1200) {
  return `${result.stderr || ''}\n${result.stdout || ''}`.trim().slice(-limit)
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

function expandTilde(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

/* -------------------------------------------------------- env file shape */

const PLACEHOLDER_RE = /^(|replace[-_ ]?me|change[-_ ]?me|todo|tbd|xxx+|<.*>)$/i

function isPlaceholder(value) {
  return PLACEHOLDER_RE.test(String(value ?? '').trim())
}

const MODEL_KEY_REFS = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
}

function ensureDeployEnv(ctx) {
  if (existsSync(ctx.deployEnv)) {
    if ((statSync(ctx.deployEnv).mode & 0o077) !== 0) {
      chmodSync(ctx.deployEnv, 0o600)
      record('config-file', 'fixed', `${ctx.deployEnv}（权限收紧为 0600）`)
    } else {
      record('config-file', 'ok', ctx.deployEnv)
    }
    ctx.values = loadEnvFile(ctx.deployEnv)
    return true
  }

  const template = join(ctx.root, 'deploy', 'wfxm.env.example')
  if (!existsSync(template)) {
    record('config-file', 'fail', `找不到配置模板 ${template}`)
    return false
  }
  if (ctx.dryRun) {
    record('config-file', 'plan', `将创建 ${ctx.deployEnv}（从 deploy/wfxm.env.example，0600）`)
    return false
  }
  ensureDir(ctx.configDir)
  copyFileSync(template, ctx.deployEnv)
  chmodSync(ctx.deployEnv, 0o600)
  record('config-file', 'created', `${ctx.deployEnv}（模板，0600）`)
  return false
}

function validateValues(ctx) {
  const values = ctx.values
  const problems = []
  const required = (key, label) => {
    const value = String(values[key] ?? '').trim()
    if (isPlaceholder(value)) problems.push(`${key}（${label}）`)
    return value
  }

  const appId = required('DSH_WFXM_FEISHU_APP_ID', '飞书 App ID，cli_ 开头')
  if (appId !== '' && !isPlaceholder(appId) && !/^cli_[A-Za-z0-9]+$/.test(appId)) {
    problems.push('DSH_WFXM_FEISHU_APP_ID 格式不正确：必须是 cli_ 加字母数字')
  }
  required('FEISHU_APP_SECRET', '飞书应用 App Secret')
  const provider = required('DSH_WFXM_FRONTDESK_PROVIDER', '前台模型 provider')
  required('DSH_WFXM_FRONTDESK_MODEL', '前台模型 model')

  const taskProvider = String(values.DSH_WFXM_TASK_PROVIDER ?? '').trim()
  const taskModel = String(values.DSH_WFXM_TASK_MODEL ?? '').trim()
  if ((taskProvider === '') !== (taskModel === '')) {
    problems.push('DSH_WFXM_TASK_PROVIDER 与 DSH_WFXM_TASK_MODEL 需要同时填写或同时留空')
  }

  const domain = String(values.DSH_WFXM_FEISHU_DOMAIN ?? '').trim() || 'feishu'
  if (!['feishu', 'lark'].includes(domain)) {
    problems.push('DSH_WFXM_FEISHU_DOMAIN 只能是 feishu 或 lark')
  }

  const asrBase = String(values.DSH_WFXM_ASR_BASE_URL ?? '').trim()
  const asrKey = String(values.DSH_WFXM_ASR_API_KEY_FILE ?? '').trim()
  if ((asrBase === '') !== (asrKey === '')) {
    problems.push('DSH_WFXM_ASR_BASE_URL 与 DSH_WFXM_ASR_API_KEY_FILE 需要同时填写或同时留空')
  }

  const apiKey = String(values.DSH_WFXM_MODEL_API_KEY ?? '').trim()
  const apiKeyRef = String(values.DSH_WFXM_MODEL_API_KEY_REF ?? '').trim()
  if (apiKey !== '' && apiKeyRef === '' && MODEL_KEY_REFS[provider] === undefined) {
    problems.push(
      `provider ${provider} 没有已知的凭据 ref 名：请同时填写 DSH_WFXM_MODEL_API_KEY_REF`
      + `（常见 ${Object.values(MODEL_KEY_REFS).join(' / ')}）`,
    )
  }
  return problems
}

function roleValues(values, prefix) {
  const provider = String(values[`${prefix}_PROVIDER`] ?? '').trim()
  const model = String(values[`${prefix}_MODEL`] ?? '').trim()
  if (isPlaceholder(provider) || isPlaceholder(model)) return null
  const role = { provider, model }
  const baseUrl = String(values[`${prefix}_BASE_URL`] ?? '').trim()
  if (baseUrl !== '') role.baseUrl = baseUrl
  return role
}

/** serve.env answers for scripts/setup.mjs (docs/31 §4.4). No secret values. */
function buildAnswers(ctx) {
  const values = ctx.values
  const answers = {
    feishu: {
      appId: String(values.DSH_WFXM_FEISHU_APP_ID).trim(),
      appSecretEnv: 'FEISHU_APP_SECRET',
      domain: String(values.DSH_WFXM_FEISHU_DOMAIN ?? '').trim() || 'feishu',
    },
    models: { frontdesk: roleValues(values, 'DSH_WFXM_FRONTDESK') },
  }
  const task = roleValues(values, 'DSH_WFXM_TASK')
  if (task !== null) answers.models.task = task

  const asrBase = String(values.DSH_WFXM_ASR_BASE_URL ?? '').trim()
  if (asrBase !== '') {
    answers.models.speech = {
      baseUrl: asrBase,
      apiKeyFile: expandTilde(String(values.DSH_WFXM_ASR_API_KEY_FILE).trim(), ctx.home),
    }
    const asrModel = String(values.DSH_WFXM_ASR_MODEL ?? '').trim()
    const asrLanguage = String(values.DSH_WFXM_ASR_LANGUAGE ?? '').trim()
    if (asrModel !== '') answers.models.speech.model = asrModel
    if (asrLanguage !== '') answers.models.speech.language = asrLanguage
  }

  if (String(values.MINIMAX_API_KEY ?? '').trim() !== '') {
    const media = {}
    for (const [envKey, field] of [
      ['MINIMAX_BASE_URL', 'baseUrl'],
      ['MINIMAX_IMAGE_MODEL', 'imageModel'],
      ['MINIMAX_UNDERSTAND_MODEL', 'understandModel'],
    ]) {
      const value = String(values[envKey] ?? '').trim()
      if (value !== '') media[field] = value
    }
    answers.media = media
  }
  return answers
}

/* ------------------------------------------------------------ model keys */

function writeModelKey(ctx) {
  const values = ctx.values
  const key = String(values.DSH_WFXM_MODEL_API_KEY ?? '').trim()
  if (key === '') {
    record('model-key', 'skip', '未填模型 key；沿用 dsh 已有凭据')
    return true
  }
  const provider = String(values.DSH_WFXM_FRONTDESK_PROVIDER).trim()
  const ref = String(values.DSH_WFXM_MODEL_API_KEY_REF ?? '').trim() || MODEL_KEY_REFS[provider]
  const path = join(ctx.dshHome, '.credentials.yaml')
  let prior
  try {
    prior = existsSync(path) ? readRefsFile(path) : { text: '', refs: new Map() }
  } catch (error) {
    record('model-key', 'fail', `${path} 无法解析：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (prior.refs.get(ref) === key) {
    record('model-key', 'ok', `refs.${ref} 已存在`)
    return true
  }
  if (ctx.dryRun) {
    record('model-key', 'plan', `将写入 refs.${ref}（${path}，0600）`)
    return true
  }
  ensureDir(ctx.dshHome)
  writePrivateFile(path, mergeRefSecret(prior.text ?? '', ref, key), { mode: 0o600 })
  record('model-key', 'ok', `已写入 refs.${ref}（${path}，0600）`)
  return true
}

/* ------------------------------------------------------------- pipelines */

/**
 * `setup` skips an already-configured app, so a rotated App Secret would be
 * ignored. Compare the ref and merge the new value; this is the same merge
 * `setup-feishu` performs, without re-running the whole stage.
 */
function syncFeishuSecret(ctx) {
  const secret = String(ctx.values.FEISHU_APP_SECRET ?? '').trim()
  if (secret === '') return true
  const read = readWfxmConfig({ file: join(ctx.configDir, 'wfxm.yaml'), env: ctx.env })
  const configured = read.fileConfig?.feishu ?? {}
  if (typeof configured.credentialsPath !== 'string') {
    record('feishu-secret', 'skip', '还没有飞书凭据文件')
    return true
  }
  const file = resolve(expandTilde(configured.credentialsPath, ctx.home))
  if (!existsSync(file)) {
    record('feishu-secret', 'skip', '还没有飞书凭据文件')
    return true
  }
  const ref = typeof configured.secretRef === 'string' ? configured.secretRef : 'FEISHU_APP_SECRET'
  let prior
  try {
    prior = readRefsFile(file)
  } catch (error) {
    record('feishu-secret', 'fail', `${file} 无法解析：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (prior.refs.get(ref) === secret) {
    record('feishu-secret', 'ok', `refs.${ref} 已是最新`)
    return true
  }
  writePrivateFile(file, mergeRefSecret(prior.text ?? '', ref, secret), { mode: 0o600 })
  record('feishu-secret', 'ok', `已更新 refs.${ref}（${file}，0600）`)
  return true
}

function ensureSourceDeps(ctx) {
  const info = readReleaseInfo(ctx.root)
  if (info.kind === 'runtime') {
    record('deps', 'skip', 'runtime 包无需 pnpm install')
    return true
  }
  if (existsSync(join(ctx.root, 'node_modules'))) {
    record('deps', 'skip', 'node_modules 已存在')
    return true
  }
  if (ctx.dryRun) {
    record('deps', 'plan', '将执行 corepack pnpm install --frozen-lockfile')
    return true
  }
  const corepack = resolveExecutable('corepack', ctx.env)
  if (corepack === null) {
    record('deps', 'fail', '源码安装需要 corepack/pnpm；可改用 Release runtime 包')
    return false
  }
  process.stdout.write('  running corepack pnpm install --frozen-lockfile (first run only)\n')
  const run = spawnSync(corepack, ['pnpm', 'install', '--frozen-lockfile'], {
    cwd: ctx.root,
    env: { ...ctx.env, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 900_000,
  })
  if (run.status !== 0) {
    record('deps', 'fail', tail(run))
    return false
  }
  record('deps', 'ok', '依赖已安装')
  return true
}

function runSetup(ctx, answers) {
  ensureDir(ctx.configDir)
  // Node 24 itself understands `--env-file`, so the path must exist before the
  // child starts. `setup` renders the real values into it.
  if (!existsSync(ctx.serveEnv)) {
    writePrivateFile(ctx.serveEnv, '', { mode: 0o600 })
  }
  const answersPath = join(ctx.configDir, 'deploy.answers.json')
  writePrivateFile(answersPath, `${JSON.stringify(answers, null, 2)}\n`, { mode: 0o600 })
  const setupArgs = [
    '--non-interactive',
    '--answers', answersPath,
    '--env-file', ctx.serveEnv,
    '--root', ctx.root,
  ]
  if (ctx.only.home) setupArgs.push('--home', ctx.home)
  if (ctx.only.config) setupArgs.push('--config', ctx.configDir)
  if (ctx.only.data) setupArgs.push('--data', ctx.dataRoot)
  if (ctx.only.dshHome) setupArgs.push('--dsh-home', ctx.dshHome)
  if (ctx.dryRun) setupArgs.push('--dry-run')
  const result = runScript(ctx, 'setup.mjs', setupArgs)
  try {
    unlinkSync(answersPath)
  } catch {
    // The answers file holds no secret; leaving it behind is harmless.
  }
  return result
}

/** Doctor FAIL + remediation lines from a pending `setup`, shortened. */
function setupHints(text) {
  const lines = String(text).split('\n').map((line) => line.trim()).filter(Boolean)
  const failed = lines.find((line) => /^FAIL\s/.test(line)) ?? null
  const fixes = []
  const seen = new Set()
  for (const line of lines) {
    const match = line.match(/^→\s*(.+)$/)
    if (!match) continue
    const fix = match[1].trim()
    // Commands belong to the stopped pipeline, not to this fix list.
    if (/^(\.\/|node |dsh-wfxm )/.test(fix)) continue
    if (seen.has(fix)) continue
    seen.add(fix)
    fixes.push(fix)
  }
  if (text.includes('model-credential')) {
    fixes.push('也可以在 deploy.env 填 DSH_WFXM_MODEL_API_KEY 后重跑 ./install.sh')
  }
  return [failed, ...fixes].filter(Boolean).slice(0, 4)
}

function startService(ctx) {
  return runScript(ctx, 'service.mjs', ['start', '--supervise', '--env-file', ctx.serveEnv], {
    timeout: 180_000,
  })
}function pairCode(ctx) {
  const result = runScript(ctx, 'pair.mjs', ['code', '--ttl', '3600000', '--env-file', ctx.serveEnv], {
    timeout: 120_000,
  })
  const match = `${result.stdout}\n${result.stderr}`.match(/\/bind\s+([A-Za-z0-9_-]+)/)
  return { result, bind: match === null ? null : `/bind ${match[1]}` }
}

/* ---------------------------------------------------------------- output */

function label(status) {
  return {
    ok: 'ok',
    fixed: 'ok',
    skip: 'skip',
    plan: 'plan',
    created: 'new',
    pending: 'next',
    fail: 'FAIL',
  }[status] ?? status
}

function printSteps(ctx) {
  if (ctx.json) return
  for (const step of steps) console.log(`${label(step.status).padEnd(5)} ${step.id.padEnd(11)} ${step.detail}`)
}

function nextCommands(ctx) {
  const commands = []
  if (!existsSync(ctx.deployEnv) || steps.some((step) => step.id === 'config' && step.status === 'pending')) {
    commands.push(`编辑 ${ctx.deployEnv}（第 1、2 组必填），然后重跑 ./install.sh`)
    return commands
  }
  if (ctx.noStart) {
    commands.push(`./dsh-wfxm start --supervise --env-file ${ctx.serveEnv}`)
    commands.push(`./dsh-wfxm pair code --env-file ${ctx.serveEnv}`)
  } else {
    commands.push(`把安装末尾打印的 /bind <code> 发到机器人私聊，完成首次绑定`)
    commands.push(`./dsh-wfxm status --env-file ${ctx.serveEnv}`)
  }
  commands.push(`之后改配置只需编辑 ${ctx.deployEnv} 并重跑 ./install.sh`)
  return commands
}

/** Next steps for a stopped install: no "start the service" hints. */
function stoppedNext(ctx, extra) {
  const lines = [...(extra.next ?? nextCommands(ctx))]
  if (!lines.some((line) => line.includes('./install.sh'))) {
    lines.push('修好后重跑 ./install.sh')
  }
  return lines
}

function finish(ctx, exitCode, extra = {}) {
  const report = {
    ok: exitCode === 0,
    exitCode,
    root: ctx.root,
    home: ctx.home,
    configDir: ctx.configDir,
    envFile: ctx.deployEnv,
    serveEnv: ctx.serveEnv,
    dryRun: ctx.dryRun,
    steps,
    ...extra,
    // A stopped install must not suggest starting the service.
    next: exitCode === 0
      ? [...(extra.next ?? []), ...nextCommands(ctx)]
      : stoppedNext(ctx, extra),
  }
  if (ctx.json) {
    console.log(JSON.stringify(report, null, 2))
    return exitCode
  }
  console.log('')
  if (exitCode === 0) console.log(ctx.dryRun ? 'install dry-run complete (no file written)' : 'install complete')
  else if (exitCode === 2) console.log('install paused: 还差配置')
  else console.log('install stopped: 需要先修复上面的 FAIL')
  console.log(`config    ${ctx.deployEnv}`)
  console.log(`serve.env ${ctx.serveEnv}`)
  if (report.next.length > 0) {
    console.log('next:')
    for (const command of report.next) console.log(`  - ${command}`)
  }
  return exitCode
}

/* ------------------------------------------------------------------ main */

function main() {
  if (has('help') || has('h')) {
    console.log(usage())
    return 0
  }
  const ctx = buildContext()

  if (!nodeSatisfies(process.versions.node, NODE_MIN_VERSION)) {
    record('node', 'fail', `${process.versions.node}（要求 >= ${NODE_MIN_VERSION}）`)
    printSteps(ctx)
    fail(`需要 Node >= ${NODE_MIN_VERSION}；请用 ./install.sh，它会在 nvm 等目录里找可用版本。`)
  }
  record('node', 'ok', `${process.versions.node}`)
  record(
    'platform',
    isSupportedPlatform() ? 'ok' : 'warn',
    `${describePlatform()}${isSupportedPlatform() ? '' : '（未承诺支持，继续执行）'}`,
  )

  const ready = ensureDeployEnv(ctx)
  if (!ready) {
    const broken = steps.at(-1)?.status === 'fail'
    if (!broken) {
      record('config', 'pending', '填写配置文件后重跑；只有第 1、2 组必填，第 3、4 组可留空')
    }
    printSteps(ctx)
    return finish(ctx, broken ? 1 : 2)
  }

  ctx.dataRoot = resolveDataRoot(ctx)
  ctx.injected = injectableEnv(ctx)

  const problems = validateValues(ctx)
  if (problems.length > 0) {
    record('config', 'pending', `还缺 ${problems.length} 项：${problems.join('；')}`)
    printSteps(ctx)
    return finish(ctx, 2)
  }
  record('config', 'ok', '必填项齐全')

  const answers = buildAnswers(ctx)
  record(
    'roles',
    'ok',
    `前台 ${answers.models.frontdesk.provider}/${answers.models.frontdesk.model}`
    + (answers.models.task
      ? ` · 任务 ${answers.models.task.provider}/${answers.models.task.model}`
      : ' · 任务沿用前台')
    + (answers.media ? ' · 图片已启用' : ' · 图片未启用'),
  )

  if (ctx.dryRun) {
    record('deps', 'plan', '（dry-run 跳过 pnpm/setup/start）')
    printSteps(ctx)
    return finish(ctx, 0, { answers: redactAnswers(answers), roles: answers.models })
  }

  if (!ensureSourceDeps(ctx)) {
    printSteps(ctx)
    return finish(ctx, 1)
  }
  if (!writeModelKey(ctx)) {
    printSteps(ctx)
    return finish(ctx, 1)
  }

  const setup = runSetup(ctx, answers)
  if (setup.status !== 0) {
    const output = `${setup.stdout}\n${setup.stderr}`
    const hints = setup.status === 2 ? setupHints(output) : []
    record('setup', setup.status === 2 ? 'pending' : 'fail',
      hints.length > 0 ? hints.join(' · ') : tail(setup))
    printSteps(ctx)
    return finish(ctx, setup.status === 2 ? 2 : 1, { next: hints })
  }
  record('setup', 'ok', `profile、飞书、模型角色已就绪（${ctx.serveEnv}）`)
  if (!syncFeishuSecret(ctx)) {
    printSteps(ctx)
    return finish(ctx, 1)
  }

  if (ctx.noStart) {
    record('service', 'skip', '--no-start：未启动')
    printSteps(ctx)
    return finish(ctx, 0)
  }

  const started = startService(ctx)
  if (started.status !== 0) {
    record('service', 'fail', tail(started))
    printSteps(ctx)
    return finish(ctx, 1)
  }
  record('service', 'ok', `supervisor 已启动（${ctx.serveEnv}）`)

  if (ctx.noPair) {
    record('pair', 'skip', '--no-pair：未生成配对码')
    printSteps(ctx)
    return finish(ctx, 0)
  }

  const pair = pairCode(ctx)
  if (pair.bind === null) {
    record('pair', 'fail', tail(pair.result))
    printSteps(ctx)
    return finish(ctx, 1)
  }
  record('pair', 'ok', `${pair.bind}（60 分钟内有效，只保存哈希）`)
  printSteps(ctx)
  return finish(ctx, 0, { bindCommand: pair.bind })
}

function redactAnswers(answers) {
  return { ...answers, feishu: { ...answers.feishu, appSecretEnv: 'FEISHU_APP_SECRET（从 env 文件读取，不打印）' } }
}

process.exitCode = main()
