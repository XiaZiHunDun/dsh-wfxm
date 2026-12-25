#!/usr/bin/env node
/**
 * Open-source first-install checks (docs/30, P0).
 *
 *   node scripts/doctor.mjs [--fix] [--json] [--root <dir>]
 *                           [--env-file <path>] [--skip-startup-check]
 *                           [--probe-feishu]
 *
 * By default checks local prerequisites only: no model call, no Feishu
 * message/long connection, and no credential contents are printed.
 * `--probe-feishu` additionally makes two read-only HTTPS requests to verify
 * app credentials and bot info; it never starts WSClient.
 * `--fix` only performs reversible local
 * setup: root workspace links and private data directories. It never installs
 * global packages, edits shell profiles, writes credentials, or starts a
 * long-running service.
 *
 * Exit codes: 0 = no FAIL (warnings allowed), 1 = at least one FAIL,
 *             2 = invalid command line / unexpected doctor error.
 */
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import {
  DSH_PINNED_VERSION,
  NODE_MIN_VERSION,
  checkManifestCompat,
  describePlatform,
  isSupportedPlatform,
  nodeSatisfies,
} from './lib/compat.mjs'
import {
  FeishuConfigError,
  inspectFeishuConfig,
  readRefsFile,
} from './lib/feishu-config.mjs'
import { probeFeishuBot } from './lib/feishu-probe.mjs'
import { applyModelRoles, isVerifyPlaceholderModelRole } from './lib/model-roles.mjs'
import { ensureWorkspaceLinks } from './lib/packages.mjs'
import { defaultDataDir, defaultEnvFile, isReleaseCheckout, userConfigDir } from './lib/paths.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'
import { parseServeConfig, TASK_PROFILE_BUNDLES } from './lib/startup.mjs'
import { readWfxmConfig, resolveWfxmConfig } from './lib/wfxm-config.mjs'

/** 任务剖面必须挂上的能力 bundle（全名形式，供 profile 检查直接比较）。 */
const CORE_BUNDLES = TASK_PROFILE_BUNDLES.map((name) => `@dsh-wfxm/${name}`)

function parseArgs(argv) {
  const options = {
    fix: false,
    json: false,
    help: false,
    root: null,
    envFile: null,
    skipStartupCheck: false,
    probeFeishu: false,
  }
  const value = (index, arg) => {
    if (argv[index + 1] === undefined) throw new Error(`${arg} needs a value`)
    return argv[index + 1]
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--fix') options.fix = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--skip-startup-check') options.skipStartupCheck = true
    else if (arg === '--probe-feishu') options.probeFeishu = true
    else if (arg === '--root') {
      options.root = resolve(value(index, arg))
      index += 1
    } else if (arg.startsWith('--root=')) options.root = resolve(arg.slice('--root='.length))
    else if (arg === '--env-file') {
      options.envFile = resolve(value(index, arg))
      index += 1
    } else if (arg.startsWith('--env-file=')) {
      options.envFile = resolve(arg.slice('--env-file='.length))
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function resolveEnvFile(options, root) {
  if (options.envFile !== null) return options.envFile
  // Same discovery order as update/service/config: an install layout keeps
  // serve.env outside the code dir (`<app>/../config/serve.env`), so `doctor`
  // must not fall back to ~/.config and misreport a healthy deployment.
  return defaultEnvFile({ roots: [root, dirname(root), dirname(dirname(root))] })
}

export class DoctorReport {
  constructor() {
    this.checks = []
  }

  add(id, status, detail, remediation = null) {
    if (!['PASS', 'WARN', 'FAIL', 'SKIP'].includes(status)) {
      throw new Error(`invalid doctor status: ${status}`)
    }
    const level = OPTIONAL_CHECKS.has(id) ? 'optional' : 'required'
    this.checks.push({ id, level, status, detail, ...(remediation === null ? {} : { remediation }) })
  }

  get failed() {
    return this.checks.some((check) => check.status === 'FAIL')
  }

  get warnings() {
    return this.checks.filter((check) => check.status === 'WARN').length
  }

  get exitCode() {
    if (this.checks.some((check) => check.status === 'FAIL' && PRECONDITION_CHECKS.has(check.id))) return 2
    return this.failed ? 1 : 0
  }
}

/** Optional capabilities never block the core path (docs/31 §4.5). */
const OPTIONAL_CHECKS = new Set(['vision', 'speech', 'mail', 'agent-rag', 'systemd'])

/** Missing preconditions are an environment problem, not an app failure. */
const PRECONDITION_CHECKS = new Set(['node', 'platform', 'source', 'dsh'])

function checkNode(report) {
  const supported = nodeSatisfies(process.versions.node)
  report.add(
    'node',
    supported ? 'PASS' : 'FAIL',
    `${process.versions.node} (${process.execPath})`,
    supported ? null : `使用 Node >= ${NODE_MIN_VERSION}；可用 DSH_WFXM_NODE_BIN 指定 Node 24。`,
  )
}

function checkPlatform(report) {
  const supported = isSupportedPlatform()
  report.add(
    'platform',
    supported ? 'PASS' : 'WARN',
    describePlatform(),
    supported
      ? null
      : '当前仅承诺 Linux x86_64；其他平台请先跑完整 verify-all，systemd/svcops 能力可能不可用。',
  )
}

function checkSourceTree(report, root) {
  const runtime = existsSync(join(root, 'runtime-manifest.json'))
  const required = runtime
    ? ['package.json', 'scripts/serve.mjs', 'runtime-manifest.json', 'release.json']
    : ['package.json', 'scripts/serve.mjs', 'scripts/build.mjs']
  const missing = required.filter((path) => !existsSync(join(root, path)))
  report.add(
    'source',
    missing.length === 0 ? 'PASS' : 'FAIL',
    missing.length === 0 ? `${root}${runtime ? ' (runtime artifact)' : ''}` : `missing ${missing.join(', ')}`,
    missing.length === 0 ? null : '请从完整源码 checkout 或版本化 release 包运行。',
  )
}

function checkWorkspace(report, root, fix) {
  try {
    const links = ensureWorkspaceLinks(root, { dryRun: !fix })
    const created = links.filter((link) => link.state === 'created').length
    const wouldCreate = links.filter((link) => link.state === 'would-create').length
    report.add(
      'workspace-links',
      wouldCreate > 0 ? 'WARN' : 'PASS',
      wouldCreate > 0
        ? `${wouldCreate} 个根级 @dsh-wfxm 链接缺失`
        : `${links.length} 个根级 workspace 链接正常${created > 0 ? `，已修复 ${created} 个` : ''}`,
      wouldCreate > 0 ? '运行 node scripts/doctor.mjs --fix。' : null,
    )
  } catch (error) {
    report.add('workspace-links', 'FAIL', error instanceof Error ? error.message : String(error),
      '检查 node_modules/@dsh-wfxm；不要删除指向其他项目的真实目录或链接。')
  }
}

function checkBuild(report, root) {
  const pkgDirs = ['host', 'gateway', 'tasks', 'feishu', 'orchestrator']
  const missing = pkgDirs.filter((name) => !existsSync(join(root, 'plugins', name, 'lib', 'index.js')))
  report.add(
    'build',
    missing.length === 0 ? 'PASS' : 'WARN',
    missing.length === 0 ? '插件 lib/ 入口存在' : `缺少已编译插件入口：${missing.join(', ')}`,
    missing.length === 0
      ? null
      : existsSync(join(root, 'runtime-manifest.json'))
        ? '运行时制品不完整或解压损坏；请重新校验并解包，不要在生产目录安装 TypeScript 后现场构建。'
        : '运行 node scripts/build.mjs（或 pnpm build）。',
  )
}

function resolveCommand(bin, env) {
  if (bin.includes('/')) return existsSync(bin) ? bin : null
  for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, bin)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // continue searching
    }
  }
  return null
}

/**
 * L4-D4（docs/23 §4.18）：`config/policy.yaml` 是工具闸门、审批与审计的唯一开关。
 * 缺件时 governance 插件只打一条 warn 就整体关闭（fail-open），所以部署检查必须
 * 把"没有策略文件"当缺件（FAIL），而不是等真机发现 R2 任务不再要审批。
 */
function checkPolicy(report, env, root) {
  const path = env.DSH_WFXM_POLICY ?? join(root, 'config', 'policy.yaml')
  if (!existsSync(path)) {
    report.add(
      'policy',
      'FAIL',
      `找不到治理策略文件：${path}（缺件时工具闸门、审批与审计整体关闭）`,
      '从源码 checkout 或发布包恢复 config/policy.yaml，或用 DSH_WFXM_POLICY 指向有效文件。',
    )
    return
  }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    report.add(
      'policy',
      'FAIL',
      `治理策略文件不可读：${path}（${error instanceof Error ? error.message : String(error)}）`,
      '检查文件属主与权限；读不到策略时治理层同样会整体关闭。',
    )
    return
  }
  if (text.trim() === '') {
    report.add('policy', 'FAIL', `治理策略文件是空文件：${path}`, '恢复策略内容，或重跑 `dsh-wfxm setup`。')
    return
  }
  // 只读顶层 version 作标识；完整 schema 校验留在 governance 自身（malformed 即拒绝挂载）。
  const version = /^version:\s*(\S+)\s*$/m.exec(text)?.[1] ?? null
  report.add('policy', 'PASS', `${path}${version === null ? '' : ` (version ${version})`}`)
}

function checkDsh(report, env) {
  const bin = env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const resolved = resolveCommand(bin, env)
  if (resolved === null) {
    report.add('dsh', 'FAIL', `找不到可执行的 dsh：${bin}`,
      `安装 @deepseek-ai/dsh@${DSH_PINNED_VERSION}，或设置 DSH_WFXM_DSH_BIN 为绝对路径。`)
    return { path: null, version: null }
  }
  const run = spawnSync(resolved, ['--version'], {
    env: { ...env, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 20_000,
  })
  const version = `${run.stdout ?? ''}${run.stderr ?? ''}`.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0]
  if (run.status !== 0 || !version) {
    report.add('dsh', 'FAIL', `${resolved} 无法执行 --version（exit ${run.status ?? 'null'}）`,
      '确认 dsh 使用 Node >= 24.9，并检查其依赖安装；doctor 不打印可能含敏感环境的完整子进程输出。')
    return { path: resolved, version: null }
  }
  report.add(
    'dsh',
    version === DSH_PINNED_VERSION ? 'PASS' : 'WARN',
    `${version} (${resolved})`,
    version === DSH_PINNED_VERSION ? null : `当前验证基线为 ${DSH_PINNED_VERSION}；其他版本可能出现 profile/API 不兼容。`,
  )
  return { path: resolved, version }
}

function checkRelease(report, root, dshVersion) {
  const info = readReleaseInfo(root)
  const commit = info.commit ? `, ${info.commit.slice(0, 12)}` : ''
  if (info.kind === 'checkout' && info.version === null) {
    report.add('release', 'WARN', `源码 checkout，未找到版本标签或 manifest：${root}`,
      '从 Release 包运行或 git fetch --tags；源码 checkout 可继续开发，但升级预检无法比较版本。')
  } else {
    report.add('release', 'PASS',
      `${info.version ?? 'unknown'} (${info.kind}${commit})`, info.manifestPath)
  }
  if (info.artifactSchema === null && info.platform === null && info.node === null) {
    report.add('compat', 'SKIP', '源码 checkout 无发布 manifest，跳过制品兼容声明',
      '从 GitHub Release 安装时 manifest 会声明 platform/Node/dsh/artifactSchema。')
    return info
  }
  const compat = checkManifestCompat({
    artifactSchema: info.artifactSchema,
    platform: info.platform,
    node: info.node,
    dsh: info.dsh,
  }, { dshVersion })
  for (const problem of compat.problems) {
    report.add(`compat-${problem.id}`, problem.level, problem.message,
      problem.level === 'FAIL' ? '使用与当前平台/Node/dsh 匹配的 Release 制品，或升级 Node/dsh。' : null)
  }
  if (compat.problems.length === 0) {
    report.add('compat', 'PASS',
      `artifact schema ${info.artifactSchema ?? 'n/a'} 与当前平台/Node/dsh 兼容`)
  }
  return info
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function checkProfiles(report, root, env, decideRunner, options, dshVersion) {
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const names = [...new Set(['headless', decideRunner === 'headless' ? 'headless' : 'sdk'])]
  const canFix = options.fix && env.DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX !== '1'
    && dshVersion === DSH_PINNED_VERSION
  if (canFix) {
    const run = spawnSync(process.execPath, [
      join(root, 'scripts', 'install-profiles.mjs'), '--fix', '--dsh-home', dshHome,
      '--profile', names.length === 2 ? 'all' : names[0],
    ], {
      cwd: root,
      env: { ...env, DSH_HOME: dshHome, LD_LIBRARY_PATH: '' },
      encoding: 'utf8',
      timeout: 180_000,
    })
    if (run.status !== 0) {
      report.add('profile-fix', 'WARN',
        `profile 自动接线未全部完成（exit ${run.status ?? 'null'}）`,
        (run.stderr || run.stdout || '').trim().slice(-600))
    }
  }
  for (const name of names) {
    const dir = join(dshHome, 'profiles', name)
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) {
      report.add(`profile-${name}`, 'WARN', `尚未初始化：${dir}`,
        '运行 node scripts/install-profiles.mjs --fix；它会调用 dsh 初始化缺失 profile 并接入已构建的 WFXM bundles。')
      continue
    }
    const pkg = readJson(pkgPath)
    const bundles = pkg?.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) {
      report.add(`profile-${name}`, 'FAIL', `缺少 dsh.profile.bundles：${pkgPath}`)
      continue
    }
    const expected = name === 'headless'
      ? CORE_BUNDLES
      : ['@dsh-wfxm/media']
    const missing = expected.filter((bundle) => !bundles.includes(bundle))
    report.add(
      `profile-${name}`,
      missing.length === 0 ? 'PASS' : 'WARN',
      missing.length === 0 ? `${bundles.length} bundles` : `缺少推荐 WFXM bundles：${missing.join(', ')}`,
      missing.length === 0 ? null : '先运行 node scripts/build.mjs，再运行 node scripts/install-profiles.mjs --fix。',
    )
  }
  checkProfileBundleLinks(report, dshHome, names)
}

/**
 * A profile lists `@dsh-wfxm/*` in `dsh.profile.bundles`, but dsh resolves it
 * through the profile's own `node_modules` link. After a version upgrade that
 * link still points at the previous release directory; dsh then skips the
 * bundle silently, so the task child loses its tools (2026-12-17: `image_understand`
 * missing → the executor wrote its own script against `plugins/media/lib`).
 * Presence in `bundles` is not enough, the link must resolve.
 */
function checkProfileBundleLinks(report, dshHome, names) {
  const broken = []
  for (const name of names) {
    const profileDir = join(dshHome, 'profiles', name)
    const bundles = readJson(join(profileDir, 'package.json'))?.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) continue
    for (const bundle of bundles.filter((item) => typeof item === 'string' && item.startsWith('@dsh-wfxm/'))) {
      const linked = readJson(join(profileDir, 'node_modules', bundle, 'package.json'))
      if (linked === null) broken.push(`${name}: ${bundle}（链接不可解析）`)
      else if (linked.name !== bundle) broken.push(`${name}: ${bundle}（指向 ${String(linked.name)}）`)
    }
  }
  report.add(
    'profile-bundles-resolve',
    broken.length === 0 ? 'PASS' : 'FAIL',
    broken.length === 0
      ? `${names.join('/')} profile 的 @dsh-wfxm/* 链接均可解析`
      : `dsh 会静默跳过以下 bundle，任务将缺少对应工具：${broken.join('; ')}`,
    broken.length === 0
      ? null
      : '运行 node scripts/install-profiles.mjs --fix --profile all 把 link: 依赖重指到当前版本，然后重启服务。',
  )
}

function checkDataDirs(report, config, fix) {
  const paths = [
    config.dataDir,
    config.workdir,
    config.snapshotDir,
    config.attachmentDir,
    config.outboxFilesDir,
    config.mediaDir,
  ]
  const missing = paths.filter((path) => !existsSync(path))
  if (missing.length > 0 && fix) {
    for (const path of missing) {
      try {
        mkdirSync(path, { recursive: true, mode: 0o700 })
      } catch (error) {
        report.add('data-dirs', 'FAIL', `无法创建 ${path}: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
  }
  const inaccessible = []
  const stillMissing = []
  for (const path of paths) {
    if (!existsSync(path)) {
      stillMissing.push(path)
      continue
    }
    try {
      accessSync(path, constants.W_OK)
      if (!statSync(path).isDirectory()) inaccessible.push(`${path} (not a directory)`)
    } catch {
      inaccessible.push(`${path} (not writable)`)
    }
  }
  const status = inaccessible.length > 0 ? 'FAIL' : stillMissing.length > 0 ? 'WARN' : 'PASS'
  const detail = inaccessible.length > 0
    ? inaccessible.join('; ')
    : stillMissing.length > 0
      ? `${stillMissing.length} 个数据目录尚未创建（根目录 ${config.dataDir}）`
      : config.dataDir
  report.add(
    'data-dirs',
    status,
    detail,
    status === 'PASS' ? null : '运行 node scripts/doctor.mjs --fix 创建缺失目录；已有目录属主/权限需手工修正，--fix 不会夺权。',
  )
}

function feishuPaths(report, env, config) {
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const configDir = userConfigDir(env)
  const configured = config.feishuConfigPath ?? env.DSH_WFXM_FEISHU_CONFIG?.trim()
  const credentials = config.credentialsPath ?? env.DSH_WFXM_CREDENTIALS?.trim()
  return {
    configPath: configured
      ?? (existsSync(join(configDir, 'credentials', 'feishu.json'))
        ? join(configDir, 'credentials', 'feishu.json')
        : join(dshHome, 'integrations', 'dsh-feishu', 'config.json')),
    credentialsPath: credentials
      ?? (existsSync(join(configDir, 'credentials', 'credentials.yaml'))
        ? join(configDir, 'credentials', 'credentials.yaml')
        : join(dshHome, '.credentials.yaml')),
  }
}

function checkFeishu(report, env, config, { probe = false } = {}) {
  if (config.channel !== 'feishu' && !probe) {
    report.add('feishu', 'SKIP', `channel=${config.channel}；本地模式不验证飞书`)
    return null
  }
  const paths = feishuPaths(report, env, config)
  const appId = config.feishuAppId ?? env.DSH_WFXM_FEISHU_APP_ID ?? null
  try {
    const summary = inspectFeishuConfig({ ...paths, appId })
    const modeWarning = [summary.configMode, summary.credentialsMode]
      .some((mode) => mode !== null && (mode & 0o077) !== 0)
    report.add(
      'feishu-config',
      modeWarning ? 'WARN' : 'PASS',
      `bot=${summary.appIdMasked}，secretRef=${summary.secretRef}，bots=${summary.botCount}`
        + (modeWarning ? '，配置或凭据文件对组/其他用户可读' : ''),
      modeWarning ? '执行 chmod 600 飞书配置和凭据文件；不要在日志中输出 secret。' : null,
    )
    if (summary.botCount > 1 && !appId) {
      report.add('feishu-bot-selector', 'WARN', '配置中有多个 bot，当前隐式选择第一个',
        '在 serve.env 设置 DSH_WFXM_FEISHU_APP_ID，避免误连测试/生产机器人。')
    }
    if (!probe) {
      report.add('feishu-probe', 'SKIP', '未请求飞书；--probe-feishu 可做只读 App ID/Secret/bot info 校验',
        '鉴权成功不代表长连接、事件订阅、卡片回调或收发权限正确。')
    }
    return summary
  } catch (error) {
    if (!(error instanceof FeishuConfigError)) throw error
    report.add('feishu-config', 'FAIL', error.message, error.remediation
      ?? '运行 node scripts/setup-feishu.mjs --help，或按 docs/14 的最小示例修复。')
    if (!probe) report.add('feishu-probe', 'SKIP', '未请求飞书；本地配置未通过')
    return null
  }
}

async function probeFeishu(report, summary, credentialsPath) {
  if (summary === null) {
    report.add('feishu-probe', 'SKIP', '本地飞书配置未通过，跳过网络探测')
    return
  }
  let appSecret
  try {
    appSecret = readRefsFile(credentialsPath).refs.get(summary.secretRef)
  } catch (error) {
    report.add('feishu-probe', 'FAIL', `读取 secretRef 失败：${error.message}`)
    return
  }
  const result = await probeFeishuBot({
    appId: summary.appId,
    appSecret,
    domain: summary.domain,
  })
  if (!result.ok) {
    report.add('feishu-probe', 'FAIL', result.message,
      result.kind === 'network'
        ? '检查服务器出网、HTTP(S)_PROXY 和域名；不要通过启动长连接代替网络诊断。'
        : '核对 App ID/App Secret、应用是否发布、机器人能力和应用可用范围。')
    return
  }
  report.add(
    'feishu-probe',
    'PASS',
    `只读鉴权与 bot info 成功：${result.botName ?? 'bot name unavailable'} (${result.appIdMasked})`,
    result.note,
  )
}

const MODEL_KEY_REFS = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  minimax: 'MINIMAX_API_KEY',
  'minimax-cn': 'MINIMAX_CN_API_KEY',
}
const STRICT_MODEL_PROVIDERS = new Set(['deepseek-official', 'deepseek'])

function readHeadlessDump(dshBin, dshHome, env) {
  const run = spawnSync(dshBin, ['--profile', 'headless', '--dump-config'], {
    env: { ...env, DSH_HOME: dshHome, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (run.status !== 0 || !run.stdout) return null
  const lines = String(run.stdout).split(/\r?\n/)
  const block = (id) => {
    const start = lines.findIndex((line) => new RegExp(`^\\s*-\\s+id:\\s*${id}\\s*$`).test(line))
    if (start === -1) return null
    const body = []
    for (const line of lines.slice(start + 1)) {
      if (/^\s*-\s+id:/.test(line)) break
      body.push(line)
    }
    return body.join('\n')
  }
  const model = block('agent-default-model')
  const credentials = block('credentials')
  return {
    provider: model?.match(/provider:\s*(\S+)/)?.[1] ?? null,
    model: model?.match(/model:\s*(\S+)/)?.[1] ?? null,
    credentialsDisabled: credentials === null ? null : /disabled:\s*true/.test(credentials),
  }
}

function resolveWfxmConfigFile(env, envFile) {
  const explicit = env.DSH_WFXM_CONFIG_FILE?.trim()
  if (explicit) return explicit
  if (envFile) {
    const sibling = join(dirname(envFile), 'wfxm.yaml')
    if (existsSync(sibling)) return sibling
  }
  return join(userConfigDir(env), 'wfxm.yaml')
}

function checkHeadlessModelRole(report, env, { fix, envFile, root }) {
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const dshBin = env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const resolved = resolveCommand(dshBin, env)
  const readDump = () => (resolved === null ? null : readHeadlessDump(resolved, dshHome, env))

  let headless = readDump()
  const placeholder = headless !== null
    && isVerifyPlaceholderModelRole({ provider: headless.provider, model: headless.model })

  if (fix && placeholder) {
    const configFile = resolveWfxmConfigFile(env, envFile)
    try {
      const read = readWfxmConfig({ file: configFile, env })
      const { config } = resolveWfxmConfig(read.fileConfig, { env, repoRoot: root })
      const result = applyModelRoles(config, { dshHome })
      if (result.applied.length > 0) {
        report.add('headless-model-fix', 'PASS',
          `已从 ${configFile} 写回 profile：${result.applied.join(', ')}`)
        headless = readDump()
      } else if (result.missingProfiles.length > 0) {
        report.add('headless-model-fix', 'WARN',
          `wfxm.yaml 未应用：profile 缺失 ${result.missingProfiles.join(', ')}`)
      }
    } catch (error) {
      report.add('headless-model-fix', 'WARN',
        `未能从 wfxm.yaml 修复 headless：${error instanceof Error ? error.message : String(error)}`,
        envFile
          ? `运行 node scripts/config.mjs apply --env-file ${envFile}`
          : '运行 wfxm config apply')
    }
  }

  const stillPlaceholder = headless !== null
    && isVerifyPlaceholderModelRole({ provider: headless.provider, model: headless.model })
  if (stillPlaceholder) {
    report.add(
      'headless-model-role',
      'FAIL',
      `headless 仍为占位 provider=${headless.provider} model=${headless.model}（任务子进程 NO_ADAPTER）`,
      envFile
        ? `编辑 wfxm.yaml 后运行 node scripts/config.mjs apply --env-file ${envFile}`
        : '编辑 wfxm.yaml 后运行 wfxm config apply',
    )
    return
  }
  if (headless?.provider) {
    report.add('headless-model-role', 'PASS',
      `headless ${headless.provider}/${headless.model ?? '?'}`)
  } else {
    report.add('headless-model-role', 'WARN',
      '未读到 headless agent-default-model',
      '先 wfxm setup --stage profiles，再 wfxm config apply')
  }
}

function checkModelCredential(report, env) {
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  let refs = new Map()
  let refsNote = ''
  let credentialsVersioned = true
  try {
    const store = readRefsFile(join(dshHome, '.credentials.yaml'))
    refs = store.refs
    // dsh 0.2.1 rejects a flat `refs:` file; the store then reads as empty and
    // every model call fails with MISSING_CREDENTIAL even though the key is there.
    credentialsVersioned = store.hasVersion || store.refs.size === 0
  } catch (error) {
    refsNote = `凭据文件无法解析：${error instanceof Error ? error.message : String(error)}`
  }

  const envKeys = [
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'MINIMAX_API_KEY',
    'MINIMAX_CN_API_KEY',
  ]
  const present = envKeys.filter((key) => Boolean(env[key]?.trim()))
  for (const key of envKeys) {
    if (refs.get(key)) present.push(key)
  }
  const unique = [...new Set(present)]

  const dshBin = env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const resolved = resolveCommand(dshBin, env)
  const headless = resolved === null ? null : readHeadlessDump(resolved, dshHome, env)
  const provider = headless?.provider ?? null
  const expected = provider ? MODEL_KEY_REFS[provider] ?? null : null
  const keyPresent = expected ? unique.includes(expected) : unique.length > 0
  const parts = [
    headless
      ? `headless ${provider ?? '未设置'}/${headless.model ?? '?'}`
      : 'headless 配置未读取',
    headless?.credentialsDisabled === true
      ? '本地凭据服务未启用'
      : headless?.credentialsDisabled === false
        ? '本地凭据服务已启用'
        : '本地凭据服务状态未知',
    expected
      ? `${expected} ${keyPresent ? '已配置' : '未找到'}`
      : unique.length > 0
        ? `已发现 ${unique.join(', ')}`
        : '未发现常见模型 API key',
  ]
  const detail = parts.join('；')

  if (headless?.credentialsDisabled === true) {
    report.add(
      'model-credential',
      'FAIL',
      detail,
      '运行 `dsh-wfxm doctor --fix`（或 install-profiles --fix）为 headless 启用 credentials；-6 起全新安装会自动写入。',
    )
    return
  }
  if (!credentialsVersioned) {
    report.add(
      'model-credential',
      'FAIL',
      `${detail}；凭据文件缺少 version: 1（dsh 0.2.1 会拒绝加载整份凭据）`,
      `在 ${join(dshHome, '.credentials.yaml')} 顶部加一行 \`version: 1\`（旧版 dsh-wfxm 写的扁平格式），或重跑 \`dsh-wfxm setup --stage models\` 重写。`,
    )
    return
  }
  if (expected && !keyPresent && STRICT_MODEL_PROVIDERS.has(provider)) {
    report.add(
      'model-credential',
      'FAIL',
      detail,
      `在 dsh 的 Models 页面配置 ${provider} 的 API key（写入 $DSH_HOME/.credentials.yaml 的 ${expected} ref），然后重新运行 doctor。`,
    )
    return
  }
  if (keyPresent) {
    report.add('model-credential', 'PASS', detail,
      '凭据存在不等于模型调用成功；安装后仍应跑一次最小任务。')
    return
  }
  report.add(
    'model-credential',
    'WARN',
    [detail, refsNote].filter(Boolean).join('；'),
    '按所选模型供应商文档配置凭据，然后执行一次最小任务；loopback/rule 冒烟不需要模型。',
  )
}


function checkOptionalCapabilities(report, env, config) {
  const paths = feishuPaths(report, env, config)
  let refs = new Map()
  try {
    refs = readRefsFile(paths.credentialsPath).refs
  } catch {
    // A broken credentials file is reported by the required Feishu check.
  }

  const mediaRefs = ['IMAGE_API_KEY', 'MINIMAX_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']
  const mediaKey = Boolean(
    env.DSH_WFXM_IMAGE_API_KEY?.trim()
    || env.MINIMAX_API_KEY?.trim()
    || mediaRefs.some((ref) => refs.has(ref)),
  )
  report.add(
    'vision',
    mediaKey ? 'PASS' : 'SKIP',
    mediaKey ? '图片 API key 已配置（图片理解/生成可用）' : '未配置图片/视觉能力（可选）',
    mediaKey ? null : '需要时在 wfxm.yaml 配 media，并把图片 API key 写入 credentials refs。',
  )

  const asrFile = env.DSH_WFXM_ASR_API_KEY_FILE?.trim()
  const speechConfigured = Boolean(env.DSH_WFXM_ASR_BASE_URL?.trim() && asrFile)
  report.add(
    'speech',
    speechConfigured ? (existsSync(asrFile) ? 'PASS' : 'WARN') : 'SKIP',
    speechConfigured
      ? (existsSync(asrFile) ? 'ASR baseUrl 与 key 文件已配置' : `ASR key 文件不存在：${asrFile}`)
      : '未配置语音转写（可选；飞书转文字仍可直接使用）',
    speechConfigured && !existsSync(asrFile) ? '修正 DSH_WFXM_ASR_API_KEY_FILE，或删除 ASR 配置。' : null,
  )

  const memory = env.DSH_WFXM_MEMORY_PROVIDER?.trim() || 'local'
  report.add(
    'agent-rag',
    memory === 'agent-rag' ? 'WARN' : 'SKIP',
    memory === 'agent-rag'
      ? 'DSH_WFXM_MEMORY_PROVIDER=agent-rag；外部记忆服务不在本仓安装范围'
      : 'local 记忆（默认，无需外部服务）',
    memory === 'agent-rag' ? '确认 agent-rag 可用；否则改回 local。' : null,
  )

  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const mailConfig = join(dshHome, 'integrations', 'dsh-mail', 'config.json')
  const mailConfigured = existsSync(mailConfig) || Boolean(env.DSH_WFXM_MAIL_DIGEST_AT?.trim())
  report.add(
    'mail',
    mailConfigured ? 'PASS' : 'SKIP',
    mailConfigured ? '邮件集成已配置' : '未配置邮件（可选）',
    mailConfigured ? null : '需要时按 docs/16 配置 dsh-mail。',
  )
}

function runStartupCheck(report, root, env, enabled) {
  if (!enabled) {
    report.add('startup-check', 'SKIP', '--skip-startup-check')
    return
  }
  // Never run `serve --check` against a real user database: step 6 performs
  // recovery, and Feishu mode opens a long connection. Use a fresh disposable
  // data tree and the inbound-free/rule-only smoke path instead.
  const sandbox = mkdtempSync(join(tmpdir(), 'wfxm-doctor-startup-'))
  const dataDir = join(sandbox, 'data')
  const startupEnv = {
    ...env,
    LD_LIBRARY_PATH: '',
    DSH_WFXM_DATA_DIR: dataDir,
    DSH_WFXM_DB: join(dataDir, 'ops.sqlite'),
    DSH_WFXM_WORKDIR: join(dataDir, 'workspace'),
    DSH_WFXM_SNAPSHOT_DIR: join(dataDir, 'snapshots'),
    DSH_WFXM_ATTACHMENT_DIR: join(dataDir, 'attachments'),
    DSH_WFXM_OUTBOX_FILES: join(dataDir, 'outbox-files'),
    DSH_WFXM_MEDIA_DIR: join(dataDir, 'media'),
    DSH_WFXM_READINESS: join(dataDir, 'readiness'),
    DSH_WFXM_LOCK: join(dataDir, 'serve.lock'),
    DSH_WFXM_CHANNEL: 'loopback',
    DSH_WFXM_FOREGROUND: 'rule',
    DSH_WFXM_SEMANTIC_DIGEST: '0',
    DSH_WFXM_PATROL_INTERVAL_MINUTES: '0',
    DSH_WFXM_DIGEST_HOUR: '-1',
  }
  // Step 5 of serve rejects configured-but-missing Feishu paths even in
  // loopback mode, so the disposable smoke must not inherit them: it proves
  // modules/dirs/db/dsh wiring, not Feishu readiness (which checkFeishu owns).
  delete startupEnv.DSH_WFXM_FEISHU_CONFIG
  delete startupEnv.DSH_WFXM_CREDENTIALS
  delete startupEnv.DSH_WFXM_FEISHU_APP_ID
  try {
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'serve.mjs'), '--check'], {
      cwd: root,
      env: startupEnv,
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (run.status === 0) {
      report.add('startup-check', 'PASS', '全新临时库 + loopback/rule 八步通过；未触碰正式数据或飞书')
      return
    }
    const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    const safeLines = output.split('\n').map((line) => line.trim()).filter(Boolean)
    const tail = safeLines.slice(-8).join(' | ').slice(-1200)
    report.add('startup-check', 'FAIL', `serve --check exit ${run.status ?? 'null'}${tail ? `：${tail}` : ''}`,
      '先修复第一个失败步骤；这是隔离临时库，不代表真实模型/飞书已验收。')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

function printText(report, root) {
  for (const check of report.checks) {
    const tag = check.level === 'optional' ? '可选' : '必需'
    console.log(`${check.status.padEnd(4)} [${tag}] ${check.id}: ${check.detail}`)
    if (check.remediation) console.log(`     → ${check.remediation}`)
  }
  console.log('')
  console.log(`doctor: ${report.failed ? 'FAIL' : 'OK'} (${report.warnings} warnings; root=${root})`)
  if (!report.failed && report.warnings > 0) {
    console.log('提示：WARN 不阻止本地冒烟，但可能影响真实模型、完整任务或生产部署。')
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log([
      'usage: node scripts/doctor.mjs [--fix] [--json] [--root <dir>] [--env-file <path>]',
      '                            [--skip-startup-check] [--probe-feishu]',
      '',
      '  --fix                 create missing data dirs and root @dsh-wfxm links',
      '  --json                machine-readable report; never includes credential values',
      '  --skip-startup-check  skip the real `serve.mjs --check` child process',
      '  --probe-feishu        read-only tenant token + bot info; no WS connection or messages',
      '  --env-file <path>     defaults to the install layout, .wfxm/serve.env, then ~/.config/dsh-wfxm/serve.env',
    ].join('\n'))
    return 0
  }
  const root = options.root ?? resolve(fileURLToPath(new URL('..', import.meta.url)))
  const envFile = resolveEnvFile(options, root)
  const fileEnv = loadEnvFile(envFile)
  const env = { ...fileEnv, ...process.env }
  delete env.LD_LIBRARY_PATH
  const report = new DoctorReport()

  checkNode(report)
  checkPlatform(report)
  checkSourceTree(report, root)
  checkWorkspace(report, root, options.fix)
  checkBuild(report, root)
  checkPolicy(report, env, root)
  const dsh = checkDsh(report, env)
  const release = checkRelease(report, root, dsh.version)
  let config
  try {
    config = parseServeConfig(env, { root })
  } catch (error) {
    report.add('config', 'FAIL', error instanceof Error ? error.message : String(error))
    config = {
      dataDir: defaultDataDir({ release: isReleaseCheckout(root), repoRoot: root, env }),
      workdir: join(env.DSH_WFXM_DATA_DIR ?? defaultDataDir({ repoRoot: root }), 'workspace'),
      snapshotDir: join(env.DSH_WFXM_DATA_DIR ?? defaultDataDir({ repoRoot: root }), 'snapshots'),
      attachmentDir: join(env.DSH_WFXM_DATA_DIR ?? defaultDataDir({ repoRoot: root }), 'attachments'),
      outboxFilesDir: join(env.DSH_WFXM_DATA_DIR ?? defaultDataDir({ repoRoot: root }), 'outbox-files'),
      mediaDir: join(env.DSH_WFXM_DATA_DIR ?? defaultDataDir({ repoRoot: root }), 'media'),
      channel: env.DSH_WFXM_CHANNEL ?? 'feishu',
      decideRunner: env.DSH_WFXM_DECIDE_RUNNER ?? 'sdk',
    }
  }
  let feishuSummary = null
  if (config.dataDir) {
    checkDataDirs(report, config, options.fix)
    feishuSummary = checkFeishu(report, env, config, { probe: options.probeFeishu })
  }
  if (options.probeFeishu) {
    const paths = feishuPaths(report, env, config)
    await probeFeishu(report, feishuSummary, paths.credentialsPath)
  }
  checkProfiles(report, root, env, config.decideRunner ?? 'sdk', options, dsh.version)
  checkHeadlessModelRole(report, env, { fix: options.fix, envFile, root })
  checkModelCredential(report, env)
  checkOptionalCapabilities(report, env, config)
  // The disposable startup check is independent of missing real Feishu/model
  // credentials (it forces loopback/rule), so run it even when production
  // readiness has a FAIL. The final exit code still reflects that FAIL.
  runStartupCheck(report, root, env, !options.skipStartupCheck)

  if (options.json) {
    console.log(JSON.stringify({
      ok: !report.failed,
      root,
      envFile,
      version: release.version,
      kind: release.kind,
      commit: release.commit,
      warnings: report.warnings,
      exitCode: report.exitCode,
      checks: report.checks,
    }, null, 2))
  } else {
    printText(report, root)
  }
  return report.exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(`doctor: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
