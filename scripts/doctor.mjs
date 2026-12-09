#!/usr/bin/env node
/**
 * Open-source first-install checks (docs/30, P0).
 *
 *   node scripts/doctor.mjs [--fix] [--json] [--root <dir>]
 *                           [--env-file <path>] [--skip-startup-check]
 *
 * Checks local prerequisites only: no model call, no Feishu message, and no
 * credential contents are printed. `--fix` only performs reversible local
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
import { ensureWorkspaceLinks } from './lib/packages.mjs'
import { defaultDataDir, isReleaseCheckout, userConfigDir } from './lib/paths.mjs'
import { parseServeConfig } from './lib/startup.mjs'

const REQUIRED_NODE_MAJOR = 24
const REQUIRED_NODE_MINOR = 9
const PINNED_DSH = '0.2.1-rc.2'
const CORE_BUNDLES = ['@dsh-wfxm/governance', '@dsh-wfxm/svcops', '@dsh-wfxm/mail', '@dsh-wfxm/knowledge', '@dsh-wfxm/media']

function parseArgs(argv) {
  const options = {
    fix: false,
    json: false,
    help: false,
    root: null,
    envFile: null,
    skipStartupCheck: false,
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
  const local = join(root, '.wfxm', 'serve.env')
  if (existsSync(local)) return local
  const user = join(userConfigDir(process.env), 'serve.env')
  return existsSync(user) ? user : null
}

export class DoctorReport {
  constructor() {
    this.checks = []
  }

  add(id, status, detail, remediation = null) {
    if (!['PASS', 'WARN', 'FAIL', 'SKIP'].includes(status)) {
      throw new Error(`invalid doctor status: ${status}`)
    }
    this.checks.push({ id, status, detail, ...(remediation === null ? {} : { remediation }) })
  }

  get failed() {
    return this.checks.some((check) => check.status === 'FAIL')
  }

  get warnings() {
    return this.checks.filter((check) => check.status === 'WARN').length
  }
}

function checkNode(report) {
  const major = Number(process.versions.node.split('.')[0])
  const minor = Number(process.versions.node.split('.')[1])
  const supported = major > REQUIRED_NODE_MAJOR
    || (major === REQUIRED_NODE_MAJOR && minor >= REQUIRED_NODE_MINOR)
  report.add(
    'node',
    supported ? 'PASS' : 'FAIL',
    `${process.versions.node} (${process.execPath})`,
    supported ? null : `使用 Node >= ${REQUIRED_NODE_MAJOR}.${REQUIRED_NODE_MINOR}；可用 DSH_WFXM_NODE_BIN 指定 Node 24。`,
  )
}

function checkPlatform(report) {
  const supported = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
  report.add(
    'platform',
    supported ? 'PASS' : 'WARN',
    `${process.platform}/${process.arch}`,
    supported
      ? null
      : '当前仅对 Linux x86_64 提供较完整验证；其他平台请先跑完整 verify-all，systemd/svcops 能力可能不可用。',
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

function checkDsh(report, env) {
  const bin = env.DSH_WFXM_DSH_BIN?.trim() || 'dsh'
  const resolved = resolveCommand(bin, env)
  if (resolved === null) {
    report.add('dsh', 'FAIL', `找不到可执行的 dsh：${bin}`,
      `安装 @deepseek-ai/dsh@${PINNED_DSH}，或设置 DSH_WFXM_DSH_BIN 为绝对路径。`)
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
    version === PINNED_DSH ? 'PASS' : 'WARN',
    `${version} (${resolved})`,
    version === PINNED_DSH ? null : `当前验证基线为 ${PINNED_DSH}；其他版本可能出现 profile/API 不兼容。`,
  )
  return { path: resolved, version }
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
    && dshVersion === PINNED_DSH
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

function checkFeishu(report, env, config) {
  if (config.channel !== 'feishu') {
    report.add('feishu', 'SKIP', `channel=${config.channel}；本地模式不验证飞书`)
    return
  }
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const configPath = config.feishuConfigPath
    ?? env.DSH_WFXM_FEISHU_CONFIG?.trim()
    ?? join(dshHome, 'integrations', 'dsh-feishu', 'config.json')
  const credentialsPath = config.credentialsPath
    ?? env.DSH_WFXM_CREDENTIALS?.trim()
    ?? join(dshHome, '.credentials.yaml')
  const missing = [configPath, credentialsPath].filter((path) => !existsSync(path))
  report.add(
    'feishu-credentials',
    missing.length === 0 ? 'PASS' : 'FAIL',
    missing.length === 0 ? `配置文件存在：${configPath}` : `缺少：${missing.join(', ')}`,
    missing.length === 0
      ? '文件存在不代表 appId/secretRef/网络可用；首次启动后再做真实收发验收。'
      : '按 docs/14 创建飞书自建应用与凭据；不要把 app_secret 写进仓库或 serve.env。',
  )
}

function checkModelCredential(report, env) {
  const configured = Boolean(
    env.DEEPSEEK_API_KEY?.trim()
    || env.OPENAI_API_KEY?.trim()
    || env.ANTHROPIC_API_KEY?.trim(),
  )
  const home = env.HOME?.trim() || homedir()
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  const credentialFile = join(dshHome, '.credentials.yaml')
  const hasFile = existsSync(credentialFile)
  report.add(
    'model-credential',
    configured || hasFile ? 'PASS' : 'WARN',
    configured ? '检测到模型供应商环境变量（值不输出）' : hasFile ? `发现 ${credentialFile}` : '未发现常见模型 API key 或 dsh credentials.yaml',
    configured || hasFile ? '凭据存在不等于模型调用成功；安装后必须跑一次最小任务。' : '按所选模型供应商文档配置凭据，然后执行一次最小任务；loopback/rule 冒烟不需要模型。',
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
    console.log(`${check.status.padEnd(4)} ${check.id}: ${check.detail}`)
    if (check.remediation) console.log(`     → ${check.remediation}`)
  }
  console.log('')
  console.log(`doctor: ${report.failed ? 'FAIL' : 'OK'} (${report.warnings} warnings; root=${root})`)
  if (!report.failed && report.warnings > 0) {
    console.log('提示：WARN 不阻止本地冒烟，但可能影响真实模型、完整任务或生产部署。')
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log([
      'usage: node scripts/doctor.mjs [--fix] [--json] [--root <dir>] [--env-file <path>]',
      '',
      '  --fix                 create missing data dirs and root @dsh-wfxm links',
      '  --json                machine-readable report; never includes credential values',
      '  --skip-startup-check  skip the real `serve.mjs --check` child process',
      '  --env-file <path>     defaults to .wfxm/serve.env then ~/.config/dsh-wfxm/serve.env',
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
  const dsh = checkDsh(report, env)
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
  if (config.dataDir) {
    checkDataDirs(report, config, options.fix)
    checkFeishu(report, env, config)
  }
  checkProfiles(report, root, env, config.decideRunner ?? 'sdk', options, dsh.version)
  checkModelCredential(report, env)
  // The disposable startup check is independent of missing real Feishu/model
  // credentials (it forces loopback/rule), so run it even when production
  // readiness has a FAIL. The final exit code still reflects that FAIL.
  runStartupCheck(report, root, env, !options.skipStartupCheck)

  if (options.json) {
    console.log(JSON.stringify({
      ok: !report.failed,
      root,
      envFile,
      warnings: report.warnings,
      checks: report.checks,
    }, null, 2))
  } else {
    printText(report, root)
  }
  return report.failed ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`doctor: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
