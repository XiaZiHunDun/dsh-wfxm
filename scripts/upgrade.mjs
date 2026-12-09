#!/usr/bin/env node
/**
 * Unified upgrade preparation (docs/30 P1).
 *
 *   node scripts/upgrade.mjs --version <v> --archive <runtime.tar.gz>
 *          [--checksum <sidecar>] [--root /opt/dsh-wfxm] [--db <ops.sqlite>]
 *          [--backup <existing.tar.gz>] [--backup-dir <dir>]
 *          [--config-dir <dir>] [--env-file <file>] [--switch]
 *          [--skip-restore-drill --allow-unsafe] [--report <json>] [--json]
 *
 * Or install an already extracted/verified directory:
 *   node scripts/upgrade.mjs --version <v> --release /path/to/dsh-wfxm-<v> ...
 *
 * `--skip-install` operates on releases/<v> already present. Without --switch
 * it stops before changing `current`. It never restarts the service or applies
 * migrations directly. Production restarts remain a separate owner action.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { executeRollback, executeUpgrade, planUpgrade, writeUpgradeReport } from './lib/upgrade.mjs'

const scriptsRoot = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const options = { root: '/opt/dsh-wfxm', json: false, switch: false, mode: 'upgrade' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (argv[index] === undefined) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    if (arg === 'rollback') options.mode = 'rollback'
    else if (arg === 'upgrade') options.mode = 'upgrade'
    else if (arg === '--version') options.version = next()
    else if (arg === '--to') options.to = next()
    else if (arg === '--allow-migration-risk') options.allowMigrationRisk = true
    else if (arg === '--root') options.root = resolve(next())
    else if (arg === '--archive') options.archive = resolve(next())
    else if (arg === '--checksum') options.checksum = resolve(next())
    else if (arg === '--release') options.release = resolve(next())
    else if (arg === '--skip-install') options.skipInstall = true
    else if (arg === '--skip-verify') options.skipVerify = true
    else if (arg === '--db') options.db = resolve(next())
    else if (arg === '--data-dir') options.dataDir = resolve(next())
    else if (arg === '--backup') options.backup = resolve(next())
    else if (arg === '--backup-dir') options.backupDir = resolve(next())
    else if (arg === '--config-dir') options.configDir = resolve(next())
    else if (arg === '--env-file') options.envFile = resolve(next())
    else if (arg === '--report') options.report = resolve(next())
    else if (arg === '--switch') options.switch = true
    else if (arg === '--skip-restore-drill') options.skipRestoreDrill = true
    else if (arg === '--allow-unsafe') options.allowUnsafe = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function usage() {
  return [
    'usage: upgrade.mjs [upgrade] --version <v> (--archive <tar.gz> | --release <dir> | --skip-install)',
    '       upgrade.mjs rollback --to <previous-v> [--switch] [--allow-migration-risk]',
    '  [--checksum <sha256 sidecar>] [--root /opt/dsh-wfxm] [--db <ops.sqlite>]',
    '  [--backup <verified.tar.gz>] [--backup-dir <dir>] [--config-dir <dir>]',
    '  [--env-file <file>] [--switch] [--report <json>] [--json]',
    '',
    'Default stops before switching current and never restarts the service.',
    '--skip-restore-drill additionally requires --allow-unsafe for test/emergency use.',
  ].join('\n')
}

try {
  const options = parseArgs(process.argv.slice(2))
  const missingVersion = options.mode === 'rollback' ? !options.to : !options.version
  if (options.help || missingVersion) {
    console.log(usage())
    process.exitCode = options.help ? 0 : 2
  } else {
    const planned = planUpgrade({ ...options, scriptsRoot })
    let state
    try {
      state = options.mode === 'rollback' ? executeRollback(planned) : executeUpgrade(planned)
    } catch (error) {
      state = error.upgradeState ?? { ok: false, mode: options.mode, error: { step: error.step, message: error.message, detail: error.detail } }
      if (options.report) writeUpgradeReport(options.report, state)
      if (options.json) console.log(JSON.stringify(state, null, 2))
      else {
        console.error(`${options.mode} blocked at ${state.error?.step ?? 'unknown'}: ${state.error?.message ?? error.message}`)
        if (state.error?.detail) console.error(typeof state.error.detail === 'string' ? state.error.detail : JSON.stringify(state.error.detail, null, 2).slice(-4000))
        console.error(state.next ?? 'current was not changed; inspect the failure before retrying')
      }
      process.exitCode = 1
    }
    if (state?.ok) {
      const reportName = options.mode === 'rollback' ? `rollback-${options.to}` : options.version
      const reportPath = options.report ?? resolve(planned.dataDir, 'upgrade-reports', `${reportName}.json`)
      writeUpgradeReport(reportPath, state)
      if (options.json) console.log(JSON.stringify({ ...state, reportPath }, null, 2))
      else {
        for (const step of state.steps ?? []) console.log(`PASS ${step.step}`)
        console.log(state.next)
        console.log(`report: ${reportPath}`)
      }
    }
  }
} catch (error) {
  console.error(`upgrade: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
