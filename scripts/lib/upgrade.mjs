/**
 * Upgrade orchestration (docs/30 P1).
 *
 * The default is a prepared, fully checked release plus a verified restore
 * point. It never stops/restarts the service, applies migrations directly, or
 * restores a database. `--switch` only atomically changes the current symlink;
 * the new release's own startup check runs before and after that switch.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  lstatSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { loadEnvFile } from './env-file.mjs'
import { compareMigrations, migrationInventory, readAppliedMigrations } from './migration-manifest.mjs'
import { defaultBackupDir, defaultDataDir } from './paths.mjs'

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export class UpgradeError extends Error {
  constructor(message, { step = 'upgrade', detail = null } = {}) {
    super(message)
    this.step = step
    this.detail = detail
  }
}

function runNode(script, args, { cwd, env, timeout = 300_000, allowExit = [0] } = {}) {
  const childEnv = { ...process.env, ...env }
  delete childEnv.LD_LIBRARY_PATH
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error || !allowExit.includes(result.status)) {
    throw new UpgradeError(`${basename(script)} failed (exit ${result.status ?? 'null'})`, {
      step: basename(script),
      detail: output.trim().slice(-5000),
    })
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', output }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function readJsonOutput(result, label) {
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new UpgradeError(`${label} did not return a single JSON document`, {
      step: label,
      detail: result.output.slice(-4000),
    })
  }
}

function assertVersion(version) {
  if (!VERSION_RE.test(version ?? '')) throw new UpgradeError(`invalid --version: ${version}`)
}

function releaseDir(options) {
  return join(options.root, 'releases', options.version)
}

/** Node cpSync rewrites some relative symlinks to absolute source paths;
 * GNU cp -a preserves the archive layout needed by release verify. */
function copyTreePreservingLinks(source, target) {
  const result = spawnSync('cp', ['-a', `${source}/.`, target], { encoding: 'utf8', timeout: 600_000 })
  if (result.error || result.status !== 0) {
    throw new UpgradeError(`cp -a failed (exit ${result.status ?? 'null'})`, {
      step: 'unpack', detail: (result.stderr || result.error?.message || '').slice(-3000),
    })
  }
}

function assertReleaseVersion(root, version) {
  const marker = join(root, 'release.json')
  if (!existsSync(marker)) throw new UpgradeError('release.json missing; not a versioned release tree', { step: 'unpack' })
  let release
  try {
    release = JSON.parse(readFileSync(marker, 'utf8'))
  } catch (error) {
    throw new UpgradeError(`release.json is invalid: ${error.message}`, { step: 'unpack' })
  }
  if (release.version !== version) {
    throw new UpgradeError(`release version mismatch: package=${release.version}, requested=${version}; rebuild/rename the artifact consistently`, {
      step: 'unpack',
    })
  }
}

function assertWorkspaceLinksInside(root) {
  const roots = [join(root, 'node_modules/@dsh-wfxm')]
  const plugins = join(root, 'plugins')
  if (existsSync(plugins)) {
    for (const name of readdirSync(plugins)) {
      roots.push(join(plugins, name, 'node_modules/@dsh-wfxm'))
    }
  }
  const rootReal = realpathSync(root)
  for (const dir of roots) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (!lstatSync(path).isSymbolicLink()) continue
      const target = readlinkSync(path)
      if (target.startsWith('/') || !realpathSync(path).startsWith(`${rootReal}/`)) {
        throw new UpgradeError(`workspace link escapes installed release: ${path} -> ${target}`, { step: 'unpack' })
      }
    }
  }
}

function ensureNewReleasePath(options) {
  const target = releaseDir(options)
  if (existsSync(target)) {
    throw new UpgradeError(`target release already exists; refusing to overwrite: ${target}`, { step: 'unpack' })
  }
  return target
}

function installFromDirectory(options) {
  const source = resolve(options.release)
  if (!existsSync(join(source, 'scripts/serve.mjs'))) {
    throw new UpgradeError(`--release is not a release directory: ${source}`, { step: 'unpack' })
  }
  const target = ensureNewReleasePath(options)
  mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
  const staging = join(dirname(target), `.${options.version}.staging-${process.pid}`)
  rmSync(staging, { recursive: true, force: true })
  try {
    // Keep the caller's directory intact: --release may be a verified staging
    // tree or an existing artifact extraction. Copy, never move/delete it.
    assertReleaseVersion(source, options.version)
    copyTreePreservingLinks(source, staging)
    assertWorkspaceLinksInside(staging)
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw new UpgradeError(`cannot install release directory: ${error.message}`, { step: 'unpack' })
  }
  return { target, installed: true }
}

function installFromArchive(options, temporaryRoot) {
  const archive = resolve(options.archive)
  if (!existsSync(archive)) throw new UpgradeError(`archive not found: ${archive}`, { step: 'verify-artifact' })
  const checksum = options.checksum ? resolve(options.checksum) : `${archive}.sha256`
  if (!existsSync(checksum)) {
    throw new UpgradeError(`artifact checksum sidecar missing: ${checksum}`, { step: 'verify-artifact' })
  }
  const extractDir = join(temporaryRoot, 'artifact')
  mkdirSync(extractDir, { recursive: true, mode: 0o700 })
  const verifier = join(options.scriptsRoot, 'release-artifact.mjs')
  const result = runNode(verifier, [
    'verify', '--archive', archive, '--checksum', checksum, '--extract-dir', extractDir,
  ], { cwd: options.scriptsRoot, timeout: 600_000 })
  const report = readJsonOutput(result, 'release-artifact verify')
  if (report.kind !== 'runtime') {
    throw new UpgradeError('upgrade currently accepts verified runtime archives only; use source install/build first', {
      step: 'verify-artifact',
    })
  }
  const target = ensureNewReleasePath(options)
  mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
  const staging = join(dirname(target), `.${options.version}.staging-${process.pid}`)
  try {
    assertReleaseVersion(report.root, options.version)
    copyTreePreservingLinks(report.root, staging)
    assertWorkspaceLinksInside(staging)
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw new UpgradeError(`cannot install verified archive: ${error.message}`, { step: 'unpack' })
  }
  return { target, installed: true, artifact: report }
}

function verifyRelease(options, target) {
  const args = ['verify', '--version', options.version, '--root', options.root]
  if (options.envFile) args.push('--env-file', options.envFile)
  // release verify uses an isolated DB, but force deterministic loopback/rule
  // in the child environment as defense in depth.
  runNode(join(target, 'scripts/release.mjs'), args, {
    cwd: target,
    env: {
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
    },
    timeout: 600_000,
  })
}

function makeBackup(options, target) {
  if (options.backup) {
    const archive = resolve(options.backup)
    const sidecar = `${archive}.sha256`
    if (!existsSync(archive) || !existsSync(sidecar)) {
      throw new UpgradeError(`explicit backup or sidecar missing: ${archive}`, { step: 'backup' })
    }
    const expected = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]?.toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(expected ?? '') || sha256(archive) !== expected) {
      throw new UpgradeError('explicit backup SHA256 mismatch; refusing upgrade', { step: 'backup' })
    }
    return { archive, created: false, sha256: expected }
  }
  if (!options.databaseExists) return { archive: null, created: false, skipped: 'database does not exist yet' }
  const backupScript = join(target, 'scripts/backup.mjs')
  const args = ['--data-dir', options.dataDir, '--out', options.backupDir, '--json', '--no-prune']
  if (options.configDir) args.push('--config-dir', options.configDir)
  const result = runNode(backupScript, args, {
    cwd: target,
    // Preserve a configured restic repository; local tar+sha256 is the minimum
    // restore point, not a reason to silently disable offsite replication.
    timeout: 600_000,
  })
  let report
  try {
    report = readJsonOutput(result, 'backup --json')
  } catch (error) {
    // Older runtime releases predate --json but still print one stable line:
    // backup: /path/archive.tar.gz (N bytes, sha256 <prefix>…)
    const matches = [...result.output.matchAll(/^backup: (\S+\.tar\.gz) \((\d+) bytes, sha256 ([a-f0-9]+)…?\)/gm)]
    if (matches.length !== 1) throw error
    const [, archive, size, hashPrefix] = matches[0]
    if (!existsSync(`${archive}.sha256`)) throw new UpgradeError('legacy backup has no SHA256 sidecar', { step: 'backup' })
    const expected = readFileSync(`${archive}.sha256`, 'utf8').trim().split(/\s+/)[0]?.toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(expected ?? '') || !expected.startsWith(hashPrefix)) {
      throw new UpgradeError('legacy backup sidecar does not match printed hash', { step: 'backup' })
    }
    report = { ok: true, archive, size: Number(size), sha256: expected, legacyOutput: true }
  }
  if (!report.archive || !existsSync(report.archive)) throw new UpgradeError('backup reported a missing archive', { step: 'backup' })
  if (sha256(report.archive) !== report.sha256) throw new UpgradeError('backup SHA256 changed after creation', { step: 'backup' })
  return { ...report, created: true }
}

function runRestoreDrill(options, target, backup) {
  if (!backup?.archive) return { skipped: 'no database/backup' }
  if (options.skipRestoreDrill) {
    if (!options.allowUnsafe) {
      throw new UpgradeError('--skip-restore-drill requires --allow-unsafe; an unverified restore point is not enough', {
        step: 'restore-drill',
      })
    }
    return { skipped: true, forced: true }
  }
  const result = runNode(join(target, 'scripts/restore-drill.mjs'), ['--archive', backup.archive], {
    cwd: target,
    timeout: 600_000,
  })
  return { ok: true, output: result.output.trim().split('\n').slice(-3).join(' | ') }
}

function runPreflight(options, target, backup) {
  const args = [
    '--version', options.version, '--root', options.root,
    '--db', options.dbPath, '--json',
  ]
  if (backup?.archive) args.push('--backup', backup.archive)
  if (options.envFile) args.push('--env-file', options.envFile)
  const result = runNode(join(target, 'scripts/upgrade-preflight.mjs'), args, {
    cwd: target,
    timeout: 300_000,
  })
  return readJsonOutput(result, 'upgrade-preflight')
}

function switchCurrent(options, target) {
  if (!options.switch) return { switched: false, current: null }
  const tmp = join(options.root, `.current.upgrade-${process.pid}`)
  rmSync(tmp, { force: true })
  symlinkSync(join('releases', options.version), tmp, 'dir')
  renameSync(tmp, join(options.root, 'current'))
  return { switched: true, current: target }
}

export function planUpgrade(options) {
  if (options.mode !== 'rollback') assertVersion(options.version)
  if (!options.root) throw new UpgradeError('--root is required')
  if (options.mode !== 'rollback' && !options.release && !options.archive && !options.skipInstall) {
    throw new UpgradeError('one of --release, --archive or --skip-install is required')
  }
  if (options.release && options.archive) throw new UpgradeError('--release and --archive are mutually exclusive')
  const env = { ...loadEnvFile(options.envFile ?? '/etc/dsh-wfxm/env'), ...process.env }
  delete env.LD_LIBRARY_PATH
  const dataDir = resolve(options.dataDir ?? defaultDataDir({ repoRoot: options.scriptsRoot, env }))
  const dbPath = resolve(options.db ?? env.DSH_WFXM_DB ?? join(dataDir, 'ops.sqlite'))
  return {
    ...options,
    envFile: options.envFile ?? '/etc/dsh-wfxm/env',
    root: resolve(options.root),
    dataDir,
    dbPath,
    databaseExists: existsSync(dbPath) && statSync(dbPath).isFile(),
    backupDir: resolve(options.backupDir ?? defaultBackupDir({
      repoRoot: options.scriptsRoot,
      env: { ...env, DSH_WFXM_DATA_DIR: dataDir },
    })),
  }
}

/**
 * Execute the upgrade plan. `execute` is injectable for unit tests; production
 * uses the child-process implementation above.
 */
export function executeUpgrade(options, hooks = {}) {
  const state = { steps: [], version: options.version, root: options.root }
  const record = (step, detail) => {
    state.steps.push({ step, status: 'PASS', ...detail })
  }
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'wfxm-upgrade-'))
  try {
    let target = releaseDir(options)
    if (!options.skipInstall) {
      const installed = options.archive
        ? installFromArchive(options, temporaryRoot)
        : installFromDirectory(options)
      target = installed.target
      record('install', { target, artifact: installed.artifact ?? null })
    } else if (!existsSync(join(target, 'scripts/serve.mjs'))) {
      throw new UpgradeError(`--skip-install but release is missing: ${target}`, { step: 'install' })
    } else {
      assertReleaseVersion(target, options.version)
      record('install', { target, skipped: true })
    }

    if (options.skipVerify && !options.allowUnsafe) {
      throw new UpgradeError('--skip-verify requires --allow-unsafe; release startup verification is a core gate', {
        step: 'release-verify',
      })
    }
    if (!options.skipVerify) {
      if (hooks.verifyRelease) hooks.verifyRelease(options, target)
      else verifyRelease(options, target)
      record('release-verify', { serveCheck: '8/8' })
    } else {
      record('release-verify', { skipped: true, forced: true })
    }

    const backup = !options.databaseExists
      ? { archive: null, created: false, skipped: 'database does not exist yet' }
      : hooks.makeBackup ? hooks.makeBackup(options, target) : makeBackup(options, target)
    record('backup', backup)
    if (backup?.archive && options.skipRestoreDrill && !options.allowUnsafe) {
      throw new UpgradeError('--skip-restore-drill requires --allow-unsafe; an unverified restore point is not enough', {
        step: 'restore-drill',
      })
    }
    const drill = !backup?.archive
      ? { skipped: 'no database/backup' }
      : hooks.restoreDrill ? hooks.restoreDrill(options, target, backup) : runRestoreDrill(options, target, backup)
    record('restore-drill', drill)
    const preflight = hooks.preflight ? hooks.preflight(options, target, backup) : runPreflight(options, target, backup)
    if (!preflight.ok) throw new UpgradeError('migration preflight failed', { step: 'preflight', detail: preflight })
    record('preflight', {
      pending: preflight.pending?.length ?? 0,
      modified: preflight.modified?.length ?? 0,
      missingFiles: preflight.missingFiles?.length ?? 0,
    })
    const switched = !options.switch
      ? { switched: false, current: null, skipped: true }
      : hooks.switchCurrent ? hooks.switchCurrent(options, target) : switchCurrent(options, target)
    record('switch', switched)
    if (options.switch && !options.skipVerify) {
      if (hooks.verifyRelease) hooks.verifyRelease({ ...options, postSwitch: true }, target)
      else verifyRelease(options, target)
      record('post-switch-verify', { serveCheck: '8/8', current: target })
    }
    state.ok = true
    state.target = target
    state.backup = backup
    state.preflight = preflight
    state.next = options.switch
      ? 'current changed; restart the service only during an approved window, then verify health'
      : 'ready; rerun with --switch or explicitly switch after owner approval; service was not restarted'
    return state
  } catch (error) {
    state.ok = false
    state.error = {
      step: error.step ?? 'upgrade',
      message: error instanceof Error ? error.message : String(error),
      detail: error.detail ?? null,
    }
    const switched = state.steps.some((step) => step.step === 'switch' && step.switched)
    state.next = switched
      ? 'current was already changed before the post-switch check failed; stop traffic as needed, inspect the new release, and use `upgrade.mjs rollback --to <previous> --switch` after migration compatibility checks'
      : 'current was not changed by a failed pre-switch step; inspect the old release and retain the backup'
    throw Object.assign(error, { upgradeState: state })
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

/**
 * Explicit-version rollback. This never restores a DB or restarts a service.
 * The caller must separately stop the service and restore a matching backup
 * when applied migrations are newer than the target release supports.
 */
export function executeRollback(options, hooks = {}) {
  if (!options.to) throw new UpgradeError('rollback requires --to <previous-version>', { step: 'rollback' })
  assertVersion(options.to)
  const target = join(options.root, 'releases', options.to)
  if (!existsSync(join(target, 'scripts/serve.mjs'))) {
    throw new UpgradeError(`rollback target release is incomplete: ${target}`, { step: 'rollback' })
  }
  assertReleaseVersion(target, options.to)
  if (!options.allowMigrationRisk) {
    const applied = readAppliedMigrations(options.dbPath)
    if (applied === null) {
      throw new UpgradeError('cannot verify rollback compatibility: database does not exist; pass --db or explicitly --allow-migration-risk', {
        step: 'rollback-preflight',
      })
    }
    const risk = compareMigrations(migrationInventory(target), applied)
    if (risk.missingFiles.length > 0 || risk.modified.length > 0) {
      throw new UpgradeError('rollback blocked by applied migrations missing or changed in target release', {
        step: 'rollback-preflight', detail: risk,
      })
    }
  }
  const verified = hooks.verifyRelease
    ? hooks.verifyRelease(options, target)
    : runNode(join(target, 'scripts/release.mjs'), ['verify', '--version', options.to, '--root', options.root], {
      cwd: target,
      env: { DSH_WFXM_CHANNEL: 'loopback', DSH_WFXM_FOREGROUND: 'rule' },
      timeout: 600_000,
    })
  if (verified?.status !== undefined && verified.status !== 0) throw new UpgradeError('rollback target verification failed', { step: 'release-verify' })
  if (!options.switch) {
    return { ok: true, mode: 'rollback', to: options.to, switched: false, next: 'rollback target verified; rerun with --switch to change current; service was not restarted' }
  }
  const switched = hooks.switchCurrent
    ? hooks.switchCurrent({ ...options, version: options.to }, target)
    : runNode(join(target, 'scripts/release.mjs'), ['switch', '--version', options.to, '--root', options.root], {
      cwd: target,
      timeout: 120_000,
    })
  return {
    ok: true,
    mode: 'rollback',
    to: options.to,
    switched: true,
    output: switched?.output ?? null,
    next: 'current changed to the requested old release; restart only in an approved window and restore a compatible backup if migrations require it',
  }
}

export function writeUpgradeReport(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}
