#!/usr/bin/env node
/**
 * Upgrade preflight and recovery point (docs/16 §六).
 *
 *   node scripts/upgrade.mjs --env-file ... [--target-dir /path/new-release]
 *   node scripts/upgrade.mjs --apply --target-dir /path/new-release --yes
 *
 * `--apply` deliberately stops at a verified backup and a generated operator
 * checklist. It does not switch directories, apply migrations to the live DB,
 * start the new code or claim automatic rollback. This avoids a false one-click
 * upgrade while the release matrix still lacks a production-data drill.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
    '  --apply             stop service and create a consistent pre-upgrade backup',
    '  --yes               required with --apply (non-interactive safety gate)',
    '  --target-dir <dir>  new source/Release directory you intend to start',
    '  --env-file <path>   current serve.env',
    '  --backup-dir <dir>  override backup destination',
    '  --skip-backup-drill do not run restore-drill after backup (not recommended)',
    '  --ack-external-data acknowledge separate backup of custom DB/workspace/attachments',
    '  --json              machine-readable preflight/result',
    '',
    'This version does not switch code directories or migrate/start the live DB.',
    'It writes next-step commands and records the old directory/version for rollback.',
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
const apply = has('apply')
const yes = has('yes')
const json = has('json')
const skipDrill = has('skip-backup-drill')
const ackExternalData = has('ack-external-data')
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

const currentRelease = releaseInfo(root)
const lockPath = resolve(env.DSH_WFXM_LOCK ?? join(dataDir, 'serve.lock'))
let servicePid = null
try {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  if (typeof lock.pid === 'number' && processAlive(lock.pid)) servicePid = lock.pid
} catch { /* no live lock */ }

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
    '执行 upgrade --apply --yes --target-dir <new-dir> 停止服务并创建一致性备份',
    '对备份执行 restore-drill',
    '在服务停止状态，用新目录和同一 env-file 执行 doctor --fix 与 serve --check（可能迁移正式 DB）',
    '从新目录启动 service，并验证 status/logs、真实收发与最小任务',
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
  if (servicePid !== null) {
    const stopArgs = [join(root, 'scripts', 'service.mjs'), 'stop']
    if (envFile) stopArgs.push('--env-file', envFile)
    const stopped = spawnSync(process.execPath, stopArgs, {
      cwd: root, env: process.env, encoding: 'utf8', timeout: 180_000,
    })
    if (stopped.status !== 0) {
      result.stage = 'stop-failed'
      console.error(stopped.stdout ?? '')
      console.error(stopped.stderr ?? '')
      console.error('upgrade: service stop failed; no backup/upgrade step started')
      process.exit(1)
    }
    result.checks.push({ id: 'service-stop', status: 'PASS', detail: 'service stop returned 0' })
  }

  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const backupArgs = [join(root, 'scripts', 'backup.mjs'), '--data-dir', dataDir,
    '--out', backupDir, '--config-dir', configDir, '--json', '--no-prune']
  const backup = runNode(backupArgs[0], backupArgs.slice(1), { timeout: 900_000 })
  if (backup.status !== 0) {
    result.stage = 'backup-failed'
    console.error(backup.stdout)
    console.error(backup.stderr)
    console.error(`upgrade: backup failed; service is stopped. Fix backup and restart old code from ${root}`)
    process.exit(1)
  }
  let backupReport
  try { backupReport = JSON.parse(backup.stdout) } catch { backupReport = null }
  result.backup = backupReport
  result.stage = 'backed-up'

  if (!skipDrill && backupReport?.archive) {
    const drill = runNode(join(root, 'scripts', 'restore-drill.mjs'),
      ['--archive', backupReport.archive], { timeout: 900_000 })
    result.restoreDrill = { status: drill.status === 0 ? 'PASS' : 'FAIL', output: `${drill.stdout}\n${drill.stderr}`.slice(-8000) }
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
  result.runbook = [
    `backup=${backupReport?.archive ?? 'unknown'}`,
    `old code=${root}`,
    `target code=${targetDir ?? '(not provided)'}`,
    `next: cd ${targetDir ?? '<new-dir>'}`,
    `next: node scripts/doctor.mjs --fix --env-file ${envFile ?? '<serve.env>'}`,
    `next: node scripts/serve.mjs --check --env-file ${envFile ?? '<serve.env>'}`,
    `next: node scripts/service.mjs start --supervise --env-file ${envFile ?? '<serve.env>'}`,
    'rollback: stop the new service; old code alone is safe only if it accepts the current schema;',
    '          otherwise restore the consistency backup before starting the old code.',
  ]
  result.statePath = statePath
  result.stage = 'ready-for-manual-migration-and-start'
  writeFileSync(statePath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
  if (json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`backup OK: ${backupReport?.archive ?? backupDir}`)
    if (result.restoreDrill) console.log('restore drill: PASS')
    console.log(`state: ${statePath}`)
    console.log('next steps (not executed by this command):')
    for (const step of result.runbook) console.log(`  ${step}`)
  }
}
