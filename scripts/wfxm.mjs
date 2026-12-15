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
  install: ['install.mjs'],
  deploy: ['install.mjs'],
  config: ['config.mjs'],
  setup: ['setup.mjs'],
  model: ['model.mjs'],
  'setup-feishu': ['setup-feishu.mjs'],
  'install-cli': ['install-cli.mjs'],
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
  update: ['update.mjs'],
  'restore-drill': ['restore-drill.mjs'],
  'verify-live': ['verify-live.mjs'],
}

if (!command || command === 'help' || command === '--help' || command === '-h') {
  console.log(`usage: dsh-wfxm <command> [args...]
       (source checkout: node scripts/wfxm.mjs <command> [args...])

commands:
  version        print release identity; --json for bug reports
  install        one command: read deploy.env, wire profiles, start, print /bind
  config         show|validate|render|migrate the wfxm.yaml config
  setup          staged first install: preflight|dirs|profiles|feishu|models|doctor
  model          status|use: switch a model role and restart/verify the service
  setup-feishu   write/merge Feishu app config and secretRef (no network)
  install-cli    symlink this launcher into ~/.local/bin (optional)
  doctor         local checks; --probe-feishu performs read-only bot validation
  start          start the user-level background service (add --supervise)
  stop           graceful stop
  restart        restart using the previous supervisor mode
  status         process/readiness and first-pairing next step
  logs           show recent service logs
  pair status    list actors and masked bindings
  pair code      mint a one-time /bind code
  backup         create an online consistent backup
  upgrade        preflight; --apply runs stop/backup/doctor/start/health (rollback on failure)
  update         installed Release: check (exit 10 = available), --yes to switch versions
  restore-drill  restore a backup into an isolated directory and validate
  verify-live    explicit live verification; see --help before sending messages

Examples:
  dsh-wfxm version --json
  dsh-wfxm install           # TTY 交互向导；无 TTY 时生成 deploy.env 后重跑
  dsh-wfxm status
  dsh-wfxm stop
  dsh-wfxm logs --lines 100
  dsh-wfxm config show --json
  dsh-wfxm config validate
  dsh-wfxm config render --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm config apply --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm setup --non-interactive --answers setup.json
  dsh-wfxm setup --manifest --json
  dsh-wfxm model status --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm model use --model deepseek-v4-pro --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm install-cli  # optional: use dsh-wfxm from any directory
  dsh-wfxm setup-feishu --app-id cli_xxx  # hidden prompt; --app-secret-stdin for pipes
  dsh-wfxm doctor --probe-feishu --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm start --supervise --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm pair code --env-file ~/.config/dsh-wfxm/serve.env
  dsh-wfxm update            # read-only: exit 10 means a new Release is available
  dsh-wfxm update --yes      # verify → backup → stop → switch current → start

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
