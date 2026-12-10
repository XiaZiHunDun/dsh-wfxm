#!/usr/bin/env node
/**
 * Uniform operator entry point. Subcommands stay thin wrappers around the
 * existing scripts so documentation and automation can use either path.
 *
 *   node scripts/wfxm.mjs doctor [args...]
 *   node scripts/wfxm.mjs start|stop|restart|status|logs [args...]
 *   node scripts/wfxm.mjs pair [status|code] [args...]
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const [command, ...rest] = process.argv.slice(2)
const commands = {
  version: ['version.mjs'],
  config: ['config.mjs'],
  setup: ['setup.mjs'],
  'setup-feishu': ['setup-feishu.mjs'],
  doctor: ['doctor.mjs'],
  pair: ['pair.mjs'],
  start: ['service.mjs', 'start'],
  stop: ['service.mjs', 'stop'],
  restart: ['service.mjs', 'restart'],
  status: ['service.mjs', 'status'],
  logs: ['service.mjs', 'logs'],
  service: ['service.mjs'],
  backup: ['backup.mjs'],
  upgrade: ['upgrade.mjs'],
  'restore-drill': ['restore-drill.mjs'],
  'verify-live': ['verify-live.mjs'],
}

if (!command || command === 'help' || command === '--help' || command === '-h') {
  console.log(`usage: node scripts/wfxm.mjs <command> [args...]

commands:
  version        print release identity; --json for bug reports
  config         show|validate|render|migrate the wfxm.yaml config
  setup          staged first install: preflight|dirs|profiles|feishu|models|doctor
  setup-feishu   write/merge Feishu app config and secretRef (no network)
  doctor         local checks; --probe-feishu performs read-only bot validation
  start          start the user-level background service (add --supervise)
  stop           graceful stop
  restart        restart using the previous supervisor mode
  status         process/readiness and first-pairing next step
  logs           show recent service logs
  pair status    list actors and masked bindings
  pair code      mint a one-time /bind code
  backup         create an online consistent backup
  upgrade        preflight, then stop/backup on --apply (manual migration/start)
  restore-drill  restore a backup into an isolated directory and validate
  verify-live    explicit live verification; see --help before sending messages

Examples:
  node scripts/wfxm.mjs version --json
  node scripts/wfxm.mjs config show --json
  node scripts/wfxm.mjs config validate
  node scripts/wfxm.mjs config render --env-file ~/.config/dsh-wfxm/serve.env
  node scripts/wfxm.mjs setup --non-interactive --answers setup.json
  node scripts/wfxm.mjs setup --manifest --json
  node scripts/wfxm.mjs setup-feishu --app-id cli_xxx  # hidden prompt; --app-secret-stdin for pipes
  node scripts/wfxm.mjs doctor --probe-feishu --env-file ~/.config/dsh-wfxm/serve.env
  node scripts/wfxm.mjs start --supervise --env-file ~/.config/dsh-wfxm/serve.env
  node scripts/wfxm.mjs pair code --env-file ~/.config/dsh-wfxm/serve.env

All commands accept their underlying script options. Use '<command> --help'.
Systemd, root and public inbound ports are not required.`)
  process.exit(command ? 0 : 2)
}

const mapping = commands[command]
if (!mapping) {
  console.error(`wfxm: unknown command ${command}; run --help`)
  process.exit(2)
}
const [script, ...prefix] = mapping
const result = spawnSync(process.execPath, [join(scriptsDir, script), ...prefix, ...rest], {
  stdio: 'inherit',
  env: process.env,
})
if (result.error) {
  console.error(`wfxm: cannot run ${script}: ${result.error.message}`)
  process.exit(1)
}
process.exitCode = result.status ?? 1
