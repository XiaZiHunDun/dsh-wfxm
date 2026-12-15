#!/usr/bin/env node
/**
 * Release install smoke (docs/31 S5).
 *
 *   node scripts/verify-release-install.mjs --runtime <runtime.tar.gz>
 *        [--source <source.tar.gz>] [--old-runtime <runtime.tar.gz>]
 *        [--work <dir>] [--keep] [--json]
 *
 * The real archives are unpacked into a throwaway root and installed into a
 * throwaway HOME with a real `dsh`. Nothing here opens Feishu or calls a model:
 * the Feishu app is a fake id + local secret file, the foreground is `rule`, and
 * the channel is `loopback`.
 *
 * The gate covers the operator paths that touch a release archive:
 * fresh install → doctor in the install layout (no `--env-file`) → pair →
 * service start/restart → `config apply` moving `runtime.dataDir` (old instance
 * stopped, new one still supervised) → backup → restore drill.
 *
 * `--old-runtime` adds a cross-version data drill:
 * old install → pairing + workspace file → new `upgrade --apply` closed loop
 * (backup/drill → doctor → start → health) → stop → offline --check on the
 * upgraded data.
 *
 * This is the gate the Release workflow runs before uploading assets, so a
 * broken archive, install step or upgrade path fails the tag instead of shipping.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import { readWfxmConfig, stringifyWfxmConfig } from './lib/wfxm-config.mjs'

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
    'usage: node scripts/verify-release-install.mjs --runtime <tar.gz> [options]',
    '',
    '  --runtime <archive>     required runtime archive to install',
    '  --source <archive>      source archive: pnpm install + build + setup',
    '  --old-runtime <archive> previous runtime archive for the upgrade drill',
    '  --work <dir>            scratch dir (default mktemp)',
    '  --keep                  keep the scratch dir for inspection',
    '  --json                  machine-readable result',
  ].join('\n')
}

if (has('help') || has('h')) {
  console.log(usage())
  process.exit(0)
}

const runtimeArchive = option('runtime')
if (!runtimeArchive) {
  console.error('verify-release-install: --runtime is required')
  process.exit(2)
}

const work = option('work') ? resolve(option('work')) : mkdtempSync(join(tmpdir(), 'wfxm-release-smoke-'))
const keep = has('keep')
const json = has('json')
const checks = []
let failed = 0

function record(id, ok, detail) {
  checks.push({ id, status: ok ? 'PASS' : 'FAIL', detail })
  if (!ok) failed += 1
  if (!json) console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}: ${detail}`)
}

function must(condition, id, detail) {
  record(id, Boolean(condition), detail)
  if (!condition) throw new Error(`${id}: ${detail}`)
}

function run(command, commandArgs, { cwd = work, env = {}, input = null, timeout = 600_000, replaceEnv = false } = {}) {
  return spawnSync(command, commandArgs, {
    cwd,
    env: replaceEnv ? env : { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    input,
  })
}

function node(root, script, scriptArgs, options = {}) {
  return run(process.execPath, [join(root, 'scripts', script), ...scriptArgs], options)
}

function unpack(archive, label) {
  const target = join(work, label)
  mkdirSync(target, { recursive: true })
  const result = run('tar', ['-xzf', resolve(archive), '-C', target], { cwd: work })
  must(result.status === 0, `${label}-unpack`, `tar exit ${result.status}: ${result.stderr?.slice(-400) ?? ''}`)
  const entries = readdirSync(target)
  must(entries.length === 1 && entries[0].startsWith('dsh-wfxm-'), `${label}-layout`,
    `expected one dsh-wfxm-* root, found ${entries.join(', ')}`)
  return join(target, entries[0])
}

function writeAnswers(dir) {
  const secret = join(dir, 'feishu.secret')
  writeFileSync(secret, 'release-smoke-secret\n', { mode: 0o600 })
  const answers = join(dir, 'answers.json')
  writeFileSync(answers, `${JSON.stringify({
    feishu: { appId: 'cli_releasesmoke01', appSecretFile: secret },
    models: {
      frontdesk: { provider: 'deepseek-official', model: 'deepseek-flash' },
      task: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }, null, 2)}\n`)
  return answers
}

function homeEnv(home) {
  return {
    HOME: home,
    DSH_HOME: join(home, '.dsh'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  }
}

/**
 * Child env for checks whose point is "the archive's own env file decides".
 * `parseServeConfig` merges process.env over the file, so a DSH_WFXM_* variable
 * exported by the caller (often a dev box) would mask the behaviour under test.
 */
function isolatedEnv(home, extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key === 'HOME' || key.startsWith('DSH_') || key.startsWith('XDG_')) delete env[key]
  }
  return { ...env, ...homeEnv(home), ...extra }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function install(rootDir, home, label) {
  // Doctor resolves the configured provider against the credential refs. A
  // dummy ref proves that wiring without ever calling a model; a real install
  // must replace it with a working key.
  const dshHome = join(home, '.dsh')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(join(dshHome, '.credentials.yaml'),
    'version: 1\nrefs:\n  DEEPSEEK_API_KEY: release-smoke-dummy\n', { mode: 0o600 })
  const answers = writeAnswers(work)
  const result = node(rootDir, 'setup.mjs', [
    '--home', home,
    '--dsh-home', dshHome,
    '--answers', answers,
    '--non-interactive',
    '--json',
  ], { env: homeEnv(home), timeout: 900_000 })
  let report = null
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // reported below
  }
  const detail = report
    ? `exit ${result.status}, complete=${report.complete}, ${report.stages.map((item) => `${item.name}:${item.status}`).join(' ')}`
    : `exit ${result.status}: ${(result.stderr || result.stdout).slice(-500)}`
  must(result.status === 0 && report?.complete === true, `${label}-setup`, detail)
  return {
    envFile: join(home, '.config', 'dsh-wfxm', 'serve.env'),
    configDir: join(home, '.config', 'dsh-wfxm'),
    dataDir: loadEnvFile(join(home, '.config', 'dsh-wfxm', 'serve.env')).DSH_WFXM_DATA_DIR,
    home,
  }
}

/**
 * Releases before S3 have no `setup.mjs`; provision them with the same scripts
 * their install guide used, so the cross-version drill runs against a real old
 * archive rather than a rewritten one.
 */
function installLegacy(rootDir, home, label) {
  const env = homeEnv(home)
  const deploy = node(rootDir, 'deploy-user.mjs', [], { env, timeout: 300_000 })
  must(deploy.status === 0, `${label}-deploy-user`, `exit ${deploy.status}: ${(deploy.stderr || deploy.stdout).slice(-400)}`)
  const envFile = join(home, '.config', 'dsh-wfxm', 'serve.env')
  const profiles = node(rootDir, 'install-profiles.mjs', ['--fix', '--env-file', envFile, '--dsh-home', join(home, '.dsh')], { env, timeout: 600_000 })
  must(profiles.status === 0, `${label}-profiles`, `exit ${profiles.status}: ${(profiles.stderr || profiles.stdout).slice(-400)}`)
  const secret = join(work, 'legacy-feishu.secret')
  writeFileSync(secret, 'release-smoke-secret\n', { mode: 0o600 })
  const feishu = node(rootDir, 'setup-feishu.mjs', [
    '--app-id', 'cli_releasesmoke01', '--app-secret-stdin', '--env-file', envFile,
  ], { env, input: readFileSync(secret, 'utf8'), timeout: 120_000 })
  must(feishu.status === 0, `${label}-feishu`, `exit ${feishu.status}: ${(feishu.stderr || feishu.stdout).slice(-400)}`)
  return {
    envFile,
    configDir: join(home, '.config', 'dsh-wfxm'),
    dataDir: loadEnvFile(envFile).DSH_WFXM_DATA_DIR,
    home,
  }
}

function provision(rootDir, home, label) {
  return existsSync(join(rootDir, 'scripts', 'setup.mjs'))
    ? install(rootDir, home, label)
    : installLegacy(rootDir, home, label)
}

/**
 * `install.sh --release` keeps `serve.env` next to the unpacked app dir
 * (`<app>/config/serve.env`), not in ~/.config. Doctor must find it without
 * `--env-file`; falling back to ~/.config silently misreports data dirs
 * (regression fixed in v2026.12.14-26).
 */
function smokeLayoutDoctor(rootDir) {
  const appDir = dirname(rootDir)
  const layoutEnv = join(appDir, 'config', 'serve.env')
  const dataDir = join(work, 'layout-data')
  mkdirSync(join(appDir, 'config'), { recursive: true })
  writeFileSync(layoutEnv, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    'DSH_WFXM_CHANNEL=loopback',
    'DSH_WFXM_FOREGROUND=rule',
    '',
  ].join('\n'), { mode: 0o600 })
  const home = join(work, 'layout-home')
  mkdirSync(home, { recursive: true })
  const result = node(rootDir, 'doctor.mjs', ['--json', '--skip-startup-check'], {
    cwd: rootDir,
    env: isolatedEnv(home),
    replaceEnv: true,
  })
  let report = null
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // reported below
  }
  must(report?.envFile === layoutEnv, 'runtime-layout-env-discovery',
    `doctor resolved ${report?.envFile ?? '(no report)'} instead of ${layoutEnv}: ${(result.stderr || '').slice(-400)}`)
  const dataDirs = report?.checks?.find((item) => item.id === 'data-dirs')
  must(Boolean(dataDirs) && dataDirs.status !== 'FAIL' && String(dataDirs.detail).includes(dataDir),
    'runtime-layout-doctor', JSON.stringify(dataDirs ?? (result.stderr || result.stdout).slice(-400)))
}

/**
 * `config apply` is the only supported change path. Moving `runtime.dataDir`
 * must stop the instance still bound to the old dir and keep the new one under
 * the supervisor: two live writers against one configuration is the failure
 * this guards (docs/16 §六).
 */
function smokeConfigChange(rootDir, installed) {
  const yamlPath = join(installed.configDir, 'wfxm.yaml')
  must(existsSync(yamlPath), 'runtime-config-yaml', `setup seeded ${yamlPath}`)
  const oldLock = readJson(join(installed.dataDir, 'serve.lock'))
  const oldSupervisor = readJson(join(installed.dataDir, 'supervisor.json'))
  must(pidAlive(oldLock?.pid), 'runtime-config-old-instance',
    `no live serve.lock in ${installed.dataDir}: ${JSON.stringify(oldLock)}`)

  const newDataDir = join(work, 'runtime-data-moved')
  mkdirSync(newDataDir, { recursive: true })
  const read = readWfxmConfig({ file: yamlPath, env: process.env })
  const config = read.fileConfig
  // Same offline channel the smoke env uses; the yaml wins after render, so the
  // restarted service must stay on loopback/rule instead of waiting for Feishu.
  config.runtime = {
    ...(config.runtime ?? {}),
    dataDir: newDataDir,
    channel: 'loopback',
    foreground: 'rule',
  }
  writeFileSync(yamlPath, stringifyWfxmConfig(config), { mode: 0o600 })

  const env = isolatedEnv(installed.home, { DSH_WFXM_CHANNEL: 'loopback', DSH_WFXM_FOREGROUND: 'rule' })
  const apply = node(rootDir, 'config.mjs', [
    'apply', '--file', yamlPath, '--env-file', installed.envFile, '--skip-doctor', '--json',
  ], { env, replaceEnv: true, timeout: 900_000 })
  let report = null
  try {
    report = JSON.parse(apply.stdout)
  } catch {
    // reported below
  }
  must(apply.status === 0 && report?.ok === true && report?.service?.ready === true,
    'runtime-config-apply', `exit ${apply.status}: ${(apply.stderr || apply.stdout).slice(-600)}`)
  must(pidAlive(oldLock?.pid) === false, 'runtime-config-no-dual-instance',
    `old serve pid ${oldLock?.pid} is still alive`)
  must(oldSupervisor === null || pidAlive(oldSupervisor.pid) === false,
    'runtime-config-old-supervisor', `old supervisor ${oldSupervisor?.pid} is still alive`)
  const newLock = readJson(join(newDataDir, 'serve.lock'))
  must(pidAlive(newLock?.pid), 'runtime-config-new-instance', `no live serve.lock in ${newDataDir}`)
  const newSupervisor = readJson(join(newDataDir, 'supervisor.json'))
  must(pidAlive(newSupervisor?.pid), 'runtime-config-supervised', 'new instance is not supervised')

  const status = node(rootDir, 'service.mjs', ['status', '--env-file', installed.envFile], { env, replaceEnv: true })
  must(status.status === 0 && /running/i.test(status.stdout) && /supervisor/i.test(status.stdout),
    'runtime-config-status', status.stdout.trim().slice(0, 300))
  must(loadEnvFile(installed.envFile).DSH_WFXM_DATA_DIR === newDataDir, 'runtime-config-serve-env',
    'serve.env still points at the old data dir')
}

function smokeRuntime(archive) {
  const rootDir = unpack(archive, 'runtime')
  const home = join(work, 'runtime-home')
  mkdirSync(home, { recursive: true })
  const installed = install(rootDir, home, 'runtime')
  const env = { ...homeEnv(home), DSH_WFXM_CHANNEL: 'loopback', DSH_WFXM_FOREGROUND: 'rule' }
  const pair = node(rootDir, 'pair.mjs', ['code', '--env-file', installed.envFile], { env })
  must(pair.status === 0, 'runtime-pair-code', `exit ${pair.status}: ${pair.stderr.slice(-400)}`)
  must(/code|配对/i.test(pair.stdout), 'runtime-pair-code-output', pair.stdout.trim().slice(0, 120))
  const status = node(rootDir, 'pair.mjs', ['status', '--env-file', installed.envFile], { env })
  must(status.status === 0, 'runtime-pair-status', `exit ${status.status}`)

  // Upgrade stays version-only; model/provider changes are ordinary config
  // edits applied by `service restart` from wfxm.yaml.
  const start = node(rootDir, 'service.mjs', ['start', '--supervise', '--env-file', installed.envFile], { env, timeout: 180_000 })
  must(start.status === 0, 'runtime-service-start', `exit ${start.status}: ${(start.stderr || start.stdout).slice(-400)}`)
  try {
    const running = node(rootDir, 'service.mjs', ['status', '--env-file', installed.envFile], { env })
    must(running.status === 0 && /running/i.test(running.stdout), 'runtime-service-status', running.stdout.trim())
    const restart = node(rootDir, 'service.mjs', ['restart', '--env-file', installed.envFile], { env, timeout: 180_000 })
    must(restart.status === 0, 'runtime-service-restart', `exit ${restart.status}`)
    smokeConfigChange(rootDir, installed)
  } finally {
    node(rootDir, 'service.mjs', ['stop', '--env-file', installed.envFile], { env, timeout: 120_000 })
  }
  smokeLayoutDoctor(rootDir)

  const backupDir = join(work, 'backups')
  const backup = node(rootDir, 'backup.mjs', [
    '--json',
    '--data-dir', installed.dataDir,
    '--config-dir', installed.configDir,
    '--out', backupDir,
    '--no-prune',
  ], { env })
  let backupReport = null
  try {
    backupReport = JSON.parse(backup.stdout)
  } catch {
    // reported below
  }
  must(backup.status === 0 && backupReport?.archive, 'runtime-backup', backup.stderr.slice(-400))
  const drill = node(rootDir, 'restore-drill.mjs', ['--archive', backupReport.archive], { env, timeout: 600_000 })
  must(drill.status === 0, 'runtime-restore-drill', `exit ${drill.status}: ${drill.stderr.slice(-400)}`)
  return { rootDir, installed, env }
}

function smokeSource(archive) {
  const rootDir = unpack(archive, 'source')
  const installRun = run('pnpm', ['install', '--frozen-lockfile'], { cwd: rootDir, timeout: 900_000 })
  must(installRun.status === 0, 'source-pnpm-install', `exit ${installRun.status}: ${(installRun.stderr || installRun.stdout).slice(-500)}`)
  const build = node(rootDir, 'build.mjs', [], { timeout: 900_000 })
  must(build.status === 0, 'source-build', `exit ${build.status}: ${(build.stderr || build.stdout).slice(-500)}`)
  const home = join(work, 'source-home')
  mkdirSync(home, { recursive: true })
  install(rootDir, home, 'source')
  return { rootDir }
}

function smokeUpgrade(newRoot, oldArchive) {
  const oldRoot = unpack(oldArchive, 'old-runtime')
  const home = join(work, 'upgrade-home')
  mkdirSync(home, { recursive: true })
  const installed = provision(oldRoot, home, 'old-runtime')
  const env = { ...homeEnv(home), DSH_WFXM_CHANNEL: 'loopback', DSH_WFXM_FOREGROUND: 'rule' }
  const pair = node(oldRoot, 'pair.mjs', ['code', '--env-file', installed.envFile], { env })
  must(pair.status === 0, 'upgrade-pair-old', `exit ${pair.status}`)
  const workspace = join(installed.dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const sentinel = join(workspace, 'release-smoke-sentinel.txt')
  writeFileSync(sentinel, 'kept across upgrade\n')

  const backupDir = join(work, 'upgrade-backups')
  const upgrade = node(newRoot, 'upgrade.mjs', [
    '--apply', '--yes', '--ack-external-data', '--json',
    '--env-file', installed.envFile,
    '--target-dir', newRoot,
    '--backup-dir', backupDir,
  ], { env, timeout: 900_000 })
  let report = null
  try {
    report = JSON.parse(upgrade.stdout)
  } catch {
    // reported below
  }
  // `upgrade --apply` now runs the whole switch (doctor/start/health). The
  // offline --check below needs the data dir to itself, so the service the
  // closed loop started is stopped first.
  must(upgrade.status === 0 && report?.stage === 'running',
    'upgrade-apply', `exit ${upgrade.status}: ${(upgrade.stderr || upgrade.stdout).slice(-600)}`)
  must(report?.restoreDrill?.status === 'PASS', 'upgrade-restore-drill', JSON.stringify(report?.restoreDrill ?? null).slice(0, 300))
  must(report?.steps?.some((item) => item.name === 'health' && item.status === 'PASS'),
    'upgrade-health', JSON.stringify(report?.steps ?? null).slice(0, 400))
  must(existsSync(sentinel), 'upgrade-workspace-kept', 'workspace sentinel survived')

  const stopped = node(newRoot, 'service.mjs', ['stop', '--env-file', installed.envFile], { env, timeout: 120_000 })
  must(stopped.status === 0, 'upgrade-stop-new', `exit ${stopped.status}: ${(stopped.stderr || stopped.stdout).slice(-400)}`)

  const check = node(newRoot, 'serve.mjs', ['--check'], { env: { ...env, DSH_HOME: join(home, '.dsh') }, timeout: 600_000 })
  must(check.status === 0, 'upgrade-new-startup', `exit ${check.status}: ${(check.stderr || check.stdout).slice(-600)}`)
  must(existsSync(sentinel), 'upgrade-workspace-after-start', 'workspace sentinel still present')
  const pairStatus = node(newRoot, 'pair.mjs', ['status', '--env-file', installed.envFile], { env })
  must(pairStatus.status === 0, 'upgrade-pair-status', `exit ${pairStatus.status}`)
  return { oldRoot }
}

let succeeded = false
try {
  must(existsSync(resolve(runtimeArchive)), 'runtime-archive', resolve(runtimeArchive))
  must(Boolean(process.env.PATH?.split(':').find((dir) => existsSync(join(dir, 'dsh')))), 'dsh-available',
    'dsh must be on PATH (install @deepseek-ai/dsh first)')

  const runtime = smokeRuntime(runtimeArchive)
  const source = option('source') ? smokeSource(option('source')) : null
  const upgrade = option('old-runtime') ? smokeUpgrade(runtime.rootDir, option('old-runtime')) : null

  if (json) {
    console.log(JSON.stringify({
      ok: failed === 0,
      work,
      runtime: runtime.rootDir,
      source: source?.rootDir ?? null,
      upgrade: upgrade?.oldRoot ?? null,
      checks,
    }, null, 2))
  }
  succeeded = true
} catch (error) {
  if (json) console.log(JSON.stringify({ ok: false, work, checks, error: error.message }, null, 2))
  else console.error(`verify-release-install: ${error.message}`)
  failed += 1
} finally {
  if (!keep && succeeded) rmSync(work, { recursive: true, force: true })
  else if (!keep) console.error(`scratch kept at ${work}`)
}

if (failed > 0) process.exit(1)
