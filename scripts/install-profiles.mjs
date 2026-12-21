#!/usr/bin/env node
/**
 * Initialize and wire the dsh profiles used by WFXM (docs/30 P0).
 *
 *   node scripts/install-profiles.mjs [--fix] [--dsh-home <dir>] [--dsh-bin <bin>]
 *                                     [--profile sdk|headless|all] [--dry-run]
 *
 * `dsh --profile <name> --dump-config` initializes a missing shipped profile.
 * Then this script adds link:<packageDir> dependencies and bundle entries.
 * It does not call a model, install npm packages, or overwrite profile patches.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadEnvFile } from './lib/env-file.mjs'
import { resolveExecutable } from './lib/executable.mjs'
import { applyCredentialsBlock } from './lib/profile-patch.mjs'
import { TASK_PROFILE_BUNDLES } from './lib/startup.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const PROFILE_BUNDLES = {
  // 任务子进程的能力面；清单的单一来源是 startup.mjs，serve 启动自检与 doctor
  // 用的是同一份，避免"这里加了、那里没加"。
  headless: [...TASK_PROFILE_BUNDLES],
  // The resident front desk is tool-less by default. media is only needed when
  // DSH_WFXM_FRONTDESK_MEDIA_TOOLS=1; wiring it does not enable those tools.
  sdk: ['media'],
}

function parseArgs(argv) {
  const options = { fix: false, dryRun: false, dshHome: null, dshBin: null, profile: 'all', envFile: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (argv[index] === undefined) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    if (arg === '--fix') options.fix = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--dsh-home') options.dshHome = resolve(next())
    else if (arg === '--dsh-bin') options.dshBin = next()
    else if (arg === '--profile') options.profile = next()
    else if (arg === '--env-file') options.envFile = resolve(next())
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!['all', ...Object.keys(PROFILE_BUNDLES)].includes(options.profile)) {
    throw new Error(`--profile must be all|${Object.keys(PROFILE_BUNDLES).join('|')}`)
  }
  return options
}

/**
 * Fresh headless profiles disable the shared credentials store, so a user who
 * configured `$DSH_HOME/.credentials.yaml` still gets MISSING_CREDENTIAL on
 * the first task. Keep the enable entry in the profile's own patch layer.
 */
function ensureHeadlessCredentials(profileDir, apply) {
  const file = join(profileDir, 'cordis.patch.yml')
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const next = applyCredentialsBlock(previous)
  if (next === previous) return 'ok'
  if (!apply) return 'wire'
  if (previous !== '') {
    const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '')}`
    copyFileSync(file, backup)
    chmodSync(backup, 0o600)
  }
  writeFileSync(file, next, { mode: 0o644 })
  return 'wired'
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/install-profiles.mjs [--fix] [--dsh-home <dir>] [--profile all|sdk|headless]')
    return 0
  }
  const envFile = options.envFile
    ?? (existsSync(join(root, '.wfxm', 'serve.env')) ? join(root, '.wfxm', 'serve.env') : null)
  const fileEnv = loadEnvFile(envFile)
  // Match service/doctor: explicit process environment wins over serve.env.
  const env = { ...fileEnv, ...process.env }
  const home = env.HOME?.trim() || homedir()
  const dshHome = options.dshHome ?? env.DSH_HOME?.trim() ?? join(home, '.dsh')
  const requestedDsh = options.dshBin ?? env.DSH_WFXM_DSH_BIN ?? 'dsh'
  const dshBin = resolveExecutable(requestedDsh, env) ?? requestedDsh
  const names = options.profile === 'all' ? Object.keys(PROFILE_BUNDLES) : [options.profile]
  const apply = options.fix && !options.dryRun
  const failures = []

  for (const name of names) {
    const profileDir = join(dshHome, 'profiles', name)
    if (!existsSync(join(profileDir, 'package.json'))) {
      if (!apply) {
        console.log(`INIT ${name}: missing ${profileDir}; run with --fix (or dsh --profile ${name} --dump-config)`)
        continue
      }
      console.log(`INIT ${name}: dsh --profile ${name} --dump-config`)
      const init = spawnSync(dshBin, ['--profile', name, '--dump-config'], {
        cwd: root,
        env: { ...env, DSH_HOME: dshHome, LD_LIBRARY_PATH: '' },
        encoding: 'utf8',
        timeout: 120_000,
      })
      if (init.status !== 0) {
        failures.push(`${name}: dsh profile initialization failed (exit ${init.status ?? 'null'})`)
        continue
      }
    }

    if (name === 'headless') {
      const state = ensureHeadlessCredentials(profileDir, apply)
      if (state === 'wired') console.log('WIRED headless: local credentials store')
      else if (state === 'wire') console.log('WIRE  headless: local credentials store (run --fix)')
      else console.log('OK    headless: local credentials store')
    }

    for (const shortName of PROFILE_BUNDLES[name]) {
      const packageDir = join(root, 'plugins', shortName)
      if (!existsSync(join(packageDir, 'lib', 'index.js'))) {
        failures.push(`${name}: @dsh-wfxm/${shortName} is not built; run node scripts/build.mjs first`)
        continue
      }
      const args = [
        join(root, 'scripts', 'install-profile-bundle.mjs'),
        '--bundle', `@dsh-wfxm/${shortName}`,
        '--package-dir', packageDir,
        '--profile-dir', profileDir,
        ...(apply ? [] : ['--dry-run']),
      ]
      // install-profile-bundle supports --dry-run for its own mutations. It
      // still requires package.json to exist, so a missing profile was handled
      // above; in check-only mode report rather than invoke and fail.
      if (!existsSync(join(profileDir, 'package.json'))) {
        failures.push(`${name}: profile still missing after initialization`)
        continue
      }
      if (!apply) {
        const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
        const bundled = pkg?.dsh?.profile?.bundles?.includes(`@dsh-wfxm/${shortName}`)
        console.log(`${bundled ? 'OK  ' : 'WIRE'} ${name}: @dsh-wfxm/${shortName}${bundled ? '' : ' (run --fix)'}`)
        continue
      }
      const run = spawnSync(process.execPath, args, {
        cwd: root,
        env: { ...env, LD_LIBRARY_PATH: '' },
        encoding: 'utf8',
        timeout: 30_000,
      })
      if (run.status !== 0) {
        failures.push(`${name}: @dsh-wfxm/${shortName}: ${(run.stderr || run.stdout || '').trim().slice(-500)}`)
      } else {
        console.log(`WIRED ${name}: @dsh-wfxm/${shortName}`)
      }
    }
  }

  for (const failure of failures) console.error(`FAIL ${failure}`)
  if (failures.length > 0) return 1
  if (!apply) console.log('check-only: no profile files changed; pass --fix to initialize/wire')
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`install-profiles: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}
