#!/usr/bin/env node
/**
 * Upgrade orchestration for a plain directory replacement (docs/16 §六).
 *
 *   node scripts/upgrade.mjs --env-file ... [--target-dir /path/new-release]
 *   node scripts/upgrade.mjs --apply --target-dir /path/new-release --yes
 *   node scripts/upgrade.mjs --apply --stop-after-backup --yes --target-dir ...
 *
 * `--apply` now runs the whole switch: stop the old service, create and drill a
 * consistent backup, run `doctor --fix` from the target directory, start the
 * target code and wait for readiness plus the Feishu long connection. Any
 * failure stops the new instance and restarts the old code directory. The
 * database is never rolled back automatically: if the target already applied
 * migrations, restore the pre-upgrade backup before starting the old code.
 *
 * `--stop-after-backup` keeps the older behaviour (stop + backup + checklist)
 * for operators who migrate and start by hand.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import { checkManifestCompat } from './lib/compat.mjs'
import { defaultBackupDir, defaultDataDir, isReleaseCheckout, userConfigDir } from './lib/paths.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
function has(name) { return args.includes(`--${name}`) }

if (has('help') || has('h')) {
  console.log([
    'usage: node scripts/upgrade.mjs [--apply] [--yes] [options]',
    '',
    '  default             read-only preflight; no service stop, DB write or backup',
    '  --apply             stop, backup, drill, doctor --fix, start target, health check',
    '  --yes               required with --apply (non-interactive safety gate)',
    '  --target-dir <dir>  new source/Release directory to run after the switch',
    '  --stop-after-backup stop after the verified backup (manual migration/start)',
    '  --env-file <path>   current serve.env',
    '  --backup-dir <dir>  override backup destination',
    '  --skip-backup-drill do not run restore-drill after backup (not recommended)',
    '  --ack-external-data acknowledge separate backup of custom DB/workspace/attachments',
    '  --timeout <ms>      readiness/health timeout (default 90000)',
    '  --json              machine-readable preflight/result',
    '',
    'On failure the new instance is stopped and the old directory restarted; the',
    'database is never rolled back automatically (restore the backup first when the',
    'target already applied migrations).',
  ].join('\n'))
  process.exit(0)
}

const envFile = option('env-file', null) ? resolve(option('env-file')) : null
const fileEnv = loadEnvFile(envFile)
const env = { ...fileEnv, ...process.env }
const dataDir = defaultDataDir({ release: isReleaseCheckout(root), repoRoot: root, env })
const dbPath = resolve(env.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite'))
const workdir = resolve(env.DSH_WFXM_WORKDIR ?? join(dataDir, 'workspace'))
const attachmentDir = resolve(env.DSH_WFXM_ATTACHMENT_DIR ?? join(dataDir, 'attachments'))
const snapshotDir = resolve(env.DSH_WFXM_SNAPSHOT_DIR ?? join(dataDir, 'snapshots'))
const outboxFilesDir = resolve(env.DSH_WFXM_OUTBOX_FILES ?? join(dataDir, 'outbox-files'))
const mediaDir = resolve(env.DSH_WFXM_MEDIA_DIR ?? join(dataDir, 'media'))
const configDir = userConfigDir(env)
const backupDir = resolve(option('backup-dir', defaultBackupDir({
  release: isReleaseCheckout(root), repoRoot: root, env,
})))
const targetDir = option('target-dir', null) ? resolve(option('target-dir')) : null
/**
 * docs/16 §12.280（F19）：扁平与嵌套 Release 布局都用 `current` 软链当「当前版本」，
 * 而 cron（@reboot / 巡检 / 备份）都以 `realpath current` 解析脚本路径。升级只把
 * 服务起到新目录却不切软链，机器一重启就回到旧代码——所以这里要把软链一并认出来。
 */
const currentLink = targetDir === null ? null : currentLinkOf(targetDir)
const apply = has('apply')
const yes = has('yes')
const json = has('json')
const skipDrill = has('skip-backup-drill')
const ackExternalData = has('ack-external-data')
const stopAfterBackup = has('stop-after-backup')
const timeoutMs = Number(option('timeout', '90000'))
if (!Number.isFinite(timeoutMs) || timeoutMs < 5_000) throw new Error('--timeout must be >= 5000ms')
const checks = []
function add(id, status, detail, remediation = null) {
  checks.push({ id, status, detail, remediation })
}
function runNode(script, scriptArgs, { timeout = 600_000 } = {}) {
  const result = spawnSync(process.execPath, [script, ...scriptArgs], {
    cwd: root,
    env: { ...env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' },
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return result
}
function releaseInfo(dir) {
  return readReleaseInfo(dir)
}
function describeRelease(info) {
  const commit = info.commit ? `, commit ${info.commit.slice(0, 12)}` : ''
  return `${info.version ?? 'unknown'} (${info.kind}${commit})`
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

/**
 * `current` 软链可能在版本目录的上一层（扁平：`app/dsh-wfxm-<v>`）或上两层
 * （嵌套：`<prefix>/releases/<v>`）。只认「确实是指向目录的符号链接」，
 * 普通文件或不存在的路径都返回 null，交回给调用方按「无布局」处理。
 */
function currentLinkOf(dir) {
  for (const candidate of [dirname(dir), dirname(dirname(dir))]) {
    const link = join(candidate, 'current')
    try {
      if (lstatSync(link).isSymbolicLink()) return link
    } catch { /* 这一层没有 current */ }
  }
  return null
}
function linkTargetOf(link) {
  try { return realpathSync(link) } catch { return null }
}
/** 同目录建临时链接再 rename 覆盖：`current` 不会出现「半切换」的中间态。 */
function switchCurrentLink(link, target) {
  const name = basename(target)
  const tmp = `${link}.tmp-${process.pid}`
  try { unlinkSync(tmp) } catch { /* 上次残留 */ }
  symlinkSync(name, tmp)
  renameSync(tmp, link)
  return `${link} -> ${name}`
}

const currentRelease = releaseInfo(root)
const lockPath = resolve(env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock'))
const readinessPath = resolve(env.DSH_WFXM_READINESS ?? join(dataDir, 'readiness'))
const supervisorPath = resolve(env.DSH_WFXM_SUPERVISOR_STATE ?? join(dataDir, 'supervisor.json'))
const serviceLog = resolve(env.DSH_WFXM_SERVICE_LOG ?? join(dataDir, 'serve.log'))
const channel = String(env.DSH_WFXM_CHANNEL ?? 'feishu').trim()
let servicePid = null
try {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  if (typeof lock.pid === 'number' && processAlive(lock.pid)) servicePid = lock.pid
} catch { /* no live lock */ }
const supervisedBefore = (() => {
  try {
    const state = JSON.parse(readFileSync(supervisorPath, 'utf8'))
    return typeof state.pid === 'number' && processAlive(state.pid)
  } catch {
    return false
  }
})()

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
function tail(result, limit = 1200) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-limit)
}
function serviceArgs(action, dir) {
  return [
    join(dir, 'scripts', 'service.mjs'), action,
    ...(envFile === null ? [] : ['--env-file', envFile]),
  ]
}
function runService(action, dir, { timeout = 180_000 } = {}) {
  const script = join(dir, 'scripts', 'service.mjs')
  if (!existsSync(script)) throw new Error(`${dir} 没有 scripts/service.mjs`)
  const result = spawnSync(process.execPath, serviceArgs(action, dir), {
    cwd: dir,
    env: { ...env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' },
    encoding: 'utf8',
    timeout,
  })
  if (result.status !== 0) throw new Error(`service ${action} failed: ${tail(result)}`)
  return (result.stdout ?? '').trim().split('\n').slice(-1)[0] ?? action
}
function stopService(dir) {
  return runService('stop', dir)
}
function startService(dir, supervised) {
  const args = ['start', ...(supervised ? ['--supervise'] : []),
    ...(envFile === null ? [] : ['--env-file', envFile])]
  const script = join(dir, 'scripts', 'service.mjs')
  if (!existsSync(script)) throw new Error(`${dir} 没有 scripts/service.mjs`)
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    env: { ...env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' },
    encoding: 'utf8',
    timeout: Math.max(timeoutMs, 60_000),
  })
  if (result.status !== 0) throw new Error(`service start failed: ${tail(result)}`)
  return (result.stdout ?? '').trim().split('\n').slice(-1)[0] ?? 'started'
}
function doctorFix(dir) {
  const script = join(dir, 'scripts', 'doctor.mjs')
  if (!existsSync(script)) throw new Error(`${dir} 没有 scripts/doctor.mjs`)
  const result = spawnSync(process.execPath, [
    script, '--json', '--fix', ...(envFile === null ? [] : ['--env-file', envFile]),
  ], {
    cwd: dir,
    env: { ...env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' },
    encoding: 'utf8',
    timeout: 600_000,
  })
  let report = null
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // Non-JSON output is a failure even when the exit code is 0.
  }
  if (result.status !== 0 || report?.ok === false) {
    throw new Error(`doctor failed on the target directory: ${tail(result)}`)
  }
  const required = (report?.checks ?? []).filter((check) => check.status === 'FAIL')
  if (required.length > 0) {
    throw new Error(`doctor reported FAIL: ${required.map((check) => check.id).join(', ')}`)
  }
  return 'doctor ok'
}
function serviceRunning() {
  const supervisor = readJson(supervisorPath)
  if (supervisor !== null && processAlive(supervisor.pid)) return true
  const lock = readJson(lockPath)
  return lock !== null && processAlive(lock.pid)
}
function tailFile(path, bytes = 128 * 1024) {
  try {
    return readFileSync(path, 'utf8').slice(-bytes)
  } catch {
    return ''
  }
}
async function waitForHealth(since) {
  const deadline = Date.now() + timeoutMs
  let reason = 'no readiness'
  while (Date.now() < deadline) {
    if (!serviceRunning()) {
      reason = 'service is not running'
    } else {
      let fresh = false
      try {
        fresh = statSync(readinessPath).mtimeMs >= since
      } catch {
        reason = `no readiness file at ${readinessPath}`
      }
      if (fresh) {
        if (channel !== 'loopback' && !tailFile(serviceLog).includes('long connection ready')) {
          reason = 'waiting for "long connection ready" in the service log'
        } else {
          return `ready after ${Date.now() - since}ms`
        }
      } else if (reason === 'no readiness') {
        reason = 'readiness not refreshed after start'
      }
    }
    await sleep(500)
  }
  throw new Error(`health check timed out after ${timeoutMs}ms (${reason}); see ${serviceLog}`)
}

add('current-code', 'PASS', `${root} ${describeRelease(currentRelease)}`)
add('data-dir', existsSync(dataDir) ? 'PASS' : 'WARN', dataDir,
  existsSync(dataDir) ? null : '首次安装可先运行 deploy-user/doctor；已有部署请确认 DSH_WFXM_DATA_DIR。')
add('database', existsSync(dbPath) ? 'PASS' : 'WARN', dbPath,
  existsSync(dbPath) ? null : '没有 ops.sqlite：若是全新安装，不需要升级；否则检查是否指向了错误数据目录。')
add('service', servicePid === null ? 'PASS' : 'WARN',
  servicePid === null ? '没有存活的 serve 锁' : `serve 正在运行，pid=${servicePid}`,
  servicePid === null ? null : '正式升级前必须停止服务；upgrade --apply --yes 会调用 service stop。')
add('config-dir', existsSync(configDir) ? 'PASS' : 'WARN', configDir,
  '备份会尝试包含整个用户配置目录；请确认其中只有应随灾难恢复保存的内容。')
if (dbPath !== resolve(join(dataDir, 'ops.sqlite'))) {
  add('custom-db', ackExternalData ? 'WARN' : 'FAIL',
    `DSH_WFXM_DB=${dbPath}；backup.mjs 默认只备份 ${join(dataDir, 'ops.sqlite')}`,
    '先单独做一致性 DB 备份并验证恢复；确认后传 --ack-external-data。该参数不代表本工具已验证外部备份。')
}
for (const [id, label, path, dirName, includedByDefault] of [
  ['workspace', '任务工作区', workdir, 'workspace', false],
  ['attachments', '飞书附件', attachmentDir, 'attachments', false],
  ['snapshots', '代码/数据快照', snapshotDir, 'snapshots', true],
  ['outbox-files', '待发送文件', outboxFilesDir, 'outbox-files', true],
  ['media', '生成媒体', mediaDir, 'media', true],
]) {
  if (!existsSync(path)) continue
  const included = includedByDefault && path === resolve(join(dataDir, dirName))
  const status = included ? 'PASS' : (ackExternalData ? 'WARN' : 'FAIL')
  add(id, status, `${label}: ${path}`, included
    ? '位于默认 dataDir，由 backup 按同名目录归档。'
    : '默认备份不覆盖此路径；先停服另行备份并验证，确认后传 --ack-external-data（仅人工确认）。')
}

if (targetDir === null) {
  add('target-dir', apply ? 'FAIL' : 'WARN', '未提供 --target-dir，无法比较目标代码',
    '解压/构建目标版本后传入新目录；不要在原目录覆盖一个正在运行的旧版本。')
} else {
  const targetServe = join(targetDir, 'scripts', 'serve.mjs')
  const targetPackage = join(targetDir, 'package.json')
  const valid = existsSync(targetServe) && existsSync(targetPackage)
  const targetRelease = valid ? releaseInfo(targetDir) : null
  add('target-dir', valid ? 'PASS' : 'FAIL',
    valid ? `${targetDir} ${describeRelease(targetRelease)}` : targetDir,
    valid ? null : '目标目录必须包含 package.json 和 scripts/serve.mjs；Release 先校验 SHA256 并解包。')
  if (valid && targetRelease.artifactSchema !== null) {
    const compat = checkManifestCompat({
      artifactSchema: targetRelease.artifactSchema,
      platform: targetRelease.platform,
      node: targetRelease.node,
      dsh: targetRelease.dsh,
    })
    for (const problem of compat.problems) {
      add(`target-compat-${problem.id}`, problem.level, problem.message,
        problem.level === 'FAIL'
          ? '选择与当前平台/Node 兼容的 Release，或先升级运行环境后再迁移。'
          : null)
    }
    if (compat.problems.length === 0) {
      add('target-compat', 'PASS', `artifact schema ${targetRelease.artifactSchema} 与当前平台/Node 兼容`)
    }
  }
  if (valid && resolve(targetDir) === resolve(root)) {
    add('target-separate', 'WARN', '目标就是当前代码目录；源码 checkout 可按文档先 fetch/build，Release 建议使用新目录',
      '不要用未提交改动或直接覆盖旧 Release 目录作为升级目标。')
  }
  if (valid && existsSync(join(targetDir, 'release.json'))) {
    add('target-runtime', 'PASS', '目标包含 release.json，按 Release/runtime 目录处理')
  }
}

if (targetDir !== null && currentLink !== null) {
  // F19: 预检就把「current 现在指向谁」摊开，避免升级后「运行新代码、软链指旧版本」的漂移。
  const pointsTo = linkTargetOf(currentLink)
  const matches = pointsTo !== null && resolve(pointsTo) === resolve(targetDir)
  add('current-link', matches ? 'PASS' : 'WARN',
    `${currentLink} -> ${pointsTo ?? '（打不开）'}`,
    matches
      ? null
      : `--apply 在健康检查通过后会把它原子切到 ${basename(targetDir)}；手工升级请自行 ln -sfn ${basename(targetDir)} ${currentLink}。`)
}

if (!existsSync(backupDir)) {
  add('backup-dir', 'WARN', backupDir, '--apply 会创建该目录；确认所在磁盘有足够空间并设置私有权限。')
} else {
  try {
    const mode = statSync(backupDir).mode & 0o777
    add('backup-dir', (mode & 0o077) === 0 ? 'PASS' : 'WARN', backupDir,
      (mode & 0o077) === 0 ? null : '备份含配置/凭据，建议 chmod 700。')
  } catch {
    add('backup-dir', 'WARN', backupDir)
  }
}

const blocking = checks.filter((check) => check.status === 'FAIL')
const result = {
  ok: blocking.length === 0,
  apply,
  root,
  currentVersion: currentRelease.version,
  currentKind: currentRelease.kind,
  currentCommit: currentRelease.commit,
  targetDir,
  targetVersion: targetDir ? releaseInfo(targetDir).version : null,
  dataDir,
  dbPath,
  configDir,
  backupDir,
  servicePid,
  checks,
  stage: 'preflight',
  backup: null,
  runbook: [],
}

if (!apply) {
  result.runbook = [
    '确认目标 Release 的 SHA256，或源码 checkout 干净且已构建',
    '执行 upgrade --apply --yes --target-dir <new-dir>：停服→一致性备份→restore-drill→目标目录 doctor --fix→启动→健康检查',
    '失败会自动停新实例并重启旧目录；数据库不会自动回滚，目标已迁移 schema 时先恢复备份',
    '只需旧行为（停服+备份后手工迁移）时加 --stop-after-backup',
    '如有 cron @reboot，同步修改其中的 cd/脚本路径',
  ]
  if (json) console.log(JSON.stringify(result, null, 2))
  else {
    for (const check of checks) console.log(`${check.status.padEnd(4)} ${check.id}: ${check.detail}`)
    console.log(`\npreflight ${result.ok ? 'OK' : 'BLOCKED'}`)
    for (const step of result.runbook) console.log(`- ${step}`)
  }
  process.exitCode = result.ok ? 0 : 1
} else {
  if (!yes) {
    console.error('upgrade: --apply requires --yes because it will stop the service and write a backup')
    process.exit(2)
  }
  if (blocking.length > 0) {
    console.error('upgrade: preflight blocked; fix FAIL items before --apply')
    process.exit(1)
  }

  const steps = []
  async function step(name, fn) {
    try {
      const detail = await fn()
      steps.push({ name, status: 'PASS', detail: detail === undefined ? null : detail })
      return detail
    } catch (error) {
      steps.push({ name, status: 'FAIL', detail: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }
  result.steps = steps
  const wasRunning = servicePid !== null || supervisedBefore

  if (wasRunning) {
    try {
      await step('stop', () => stopService(root))
    } catch (error) {
      result.stage = 'stop-failed'
      console.error(`upgrade: ${error instanceof Error ? error.message : String(error)}`)
      console.error('upgrade: no backup/upgrade step started')
      process.exit(1)
    }
  }

  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const backupArgs = [join(root, 'scripts', 'backup.mjs'), '--data-dir', dataDir,
    '--out', backupDir, '--config-dir', configDir, '--json', '--no-prune']
  const backup = runNode(backupArgs[0], backupArgs.slice(1), { timeout: 900_000 })
  if (backup.status !== 0) {
    steps.push({ name: 'backup', status: 'FAIL', detail: tail(backup) })
    result.stage = 'backup-failed'
    console.error(backup.stdout)
    console.error(backup.stderr)
    console.error(`upgrade: backup failed; service is stopped. Fix backup and restart old code from ${root}`)
    process.exit(1)
  }
  let backupReport
  try { backupReport = JSON.parse(backup.stdout) } catch { backupReport = null }
  result.backup = backupReport
  steps.push({ name: 'backup', status: 'PASS', detail: backupReport?.archive ?? null })
  result.stage = 'backed-up'

  if (!skipDrill && backupReport?.archive) {
    const drill = runNode(join(root, 'scripts', 'restore-drill.mjs'),
      ['--archive', backupReport.archive], { timeout: 900_000 })
    result.restoreDrill = { status: drill.status === 0 ? 'PASS' : 'FAIL', output: `${drill.stdout}\n${drill.stderr}`.slice(-8000) }
    steps.push({ name: 'restore-drill', status: drill.status === 0 ? 'PASS' : 'FAIL', detail: null })
    if (drill.status !== 0) {
      result.stage = 'restore-drill-failed'
      console.error(drill.stdout)
      console.error(drill.stderr)
      console.error('upgrade: backup restore drill failed; do not migrate the live DB')
      process.exit(1)
    }
  }

  const stateDir = join(dataDir, 'upgrade-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const statePath = join(stateDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  result.statePath = statePath
  const writeState = () => writeFileSync(statePath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })

  if (stopAfterBackup) {
    result.runbook = [
      `backup=${backupReport?.archive ?? 'unknown'}`,
      `old code=${root}`,
      `target code=${targetDir ?? '(not provided)'}`,
      `next: cd ${targetDir ?? '<new-dir>'}`,
      `next: node scripts/doctor.mjs --fix --env-file ${envFile ?? '<serve.env>'}`,
      `next: node scripts/serve.mjs --check --env-file ${envFile ?? '<serve.env>'}`,
      `next: node scripts/service.mjs start${supervisedBefore ? ' --supervise' : ''} --env-file ${envFile ?? '<serve.env>'}`,
      'rollback: stop the new service; old code alone is safe only if it accepts the current schema;',
      '          otherwise restore the consistency backup before starting the old code.',
    ]
    result.stage = 'ready-for-manual-migration-and-start'
    writeState()
    if (json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(`backup OK: ${backupReport?.archive ?? backupDir}`)
      if (result.restoreDrill) console.log('restore drill: PASS')
      console.log(`state: ${statePath}`)
      console.log('next steps (not executed because of --stop-after-backup):')
      for (const item of result.runbook) console.log(`  ${item}`)
    }
  } else {
    const switchAt = Date.now()
    try {
      await step('doctor', () => doctorFix(targetDir))
      await step('start', () => startService(targetDir, supervisedBefore))
      await step('health', () => waitForHealth(switchAt))
      // F19: 健康检查通过后才切 `current`，失败也不动软链；切换本身失败只记 WARN，
      // 绝不因此把已经健康的新实例停掉（回滚代价远大于软链没切）。
      let switchedLink = null
      if (currentLink !== null) {
        try {
          switchedLink = switchCurrentLink(currentLink, targetDir)
          steps.push({ name: 'current-link', status: 'PASS', detail: switchedLink })
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          steps.push({ name: 'current-link', status: 'WARN', detail })
          result.currentLinkHint = `手工执行：ln -sfn ${basename(targetDir)} ${currentLink}`
        }
      }
      result.stage = 'running'
      result.runbook = [
        `backup=${backupReport?.archive ?? 'unknown'}`,
        `old code=${root}`,
        `running code=${targetDir}`,
        ...(currentLink === null
          ? []
          : [switchedLink === null
            ? `current=${currentLink}（未切换：${result.currentLinkHint ?? '见 current-link 步骤'}）`
            : `current=${switchedLink}`]),
        `verify: node ${join(targetDir, 'scripts', 'service.mjs')} status${envFile === null ? '' : ` --env-file ${envFile}`}`,
        'rollback: stop the new service and start the old directory; if the target migrated the DB, restore the backup first',
        'update cron/systemd paths that still point at the old directory',
      ]
      writeState()
      if (json) console.log(JSON.stringify(result, null, 2))
      else {
        console.log(`backup OK: ${backupReport?.archive ?? backupDir}`)
        if (result.restoreDrill) console.log('restore drill: PASS')
        console.log(`service: ${steps.find((item) => item.name === 'health')?.detail ?? 'ready'}`)
        console.log(`state: ${statePath}`)
        console.log(`upgrade OK: running ${targetDir}`)
        for (const item of result.runbook) console.log(`  ${item}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        stopService(targetDir)
      } catch {
        // The target may never have started; stopping is best effort.
      }
      let rollbackOk = false
      if (wasRunning) {
        try {
          await step('rollback-start', () => startService(root, supervisedBefore))
          rollbackOk = true
        } catch {
          // Already recorded as a FAIL step.
        }
      }
      result.error = message
      result.rolledBack = rollbackOk
      result.stage = wasRunning ? (rollbackOk ? 'rolled_back' : 'rollback_failed') : 'aborted'
      result.runbook = [
        `backup=${backupReport?.archive ?? 'unknown'}`,
        `old code=${root}`,
        wasRunning
          ? (rollbackOk ? 'rollback: old code restarted' : 'rollback: old code did NOT start; check logs')
          : 'service was not running before the upgrade; it stays stopped',
        'database was not rolled back; if the target migrated the schema, restore the backup before starting the old code',
      ]
      writeState()
      if (json) console.log(JSON.stringify(result, null, 2))
      else {
        console.error(`upgrade: ${message}`)
        console.log(`backup: ${backupReport?.archive ?? 'unknown'}`)
        console.log(`state: ${statePath}`)
        for (const item of steps) console.log(`  [${item.status}] ${item.name}${item.detail ? `: ${item.detail}` : ''}`)
        for (const item of result.runbook) console.log(`  ${item}`)
      }
      process.exitCode = 1
    }
  }
}
