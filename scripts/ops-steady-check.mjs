#!/usr/bin/env node
/**
 * Read-only ops steady-state checklist (docs/25 剩余验证 #1–#3 的日常复核).
 *
 *   node scripts/ops-steady-check.mjs [--env-file serve.env] [--json]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const jsonOutput = args.includes('--json')

function loadEnvFile(path) {
  const env = {}
  if (!existsSync(path)) return env
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const t = line.trim()
    if (t === '' || t.startsWith('#')) continue
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim()
  }
  return env
}

const envFile = option('env-file', process.env.DSH_WFXM_ENV_FILE ?? join(homedir(), 'zero-test/config/serve.env'))
const fileEnv = loadEnvFile(envFile)
const dataDir = resolve(option('data-dir', fileEnv.DSH_WFXM_DATA_DIR ?? process.env.DSH_WFXM_DATA_DIR ?? join(homedir(), 'zero-test/data')))
const backupDir = resolve(option('backup-dir', join(dirnameOf(dataDir), 'backups')))
const configDir = resolve(option('config-dir', fileEnv.DSH_WFXM_CONFIG_DIR ?? dirnameOf(envFile)))

function dirnameOf(p) {
  const i = p.lastIndexOf('/')
  return i === -1 ? '.' : p.slice(0, i)
}

const checks = []

function record(id, ok, detail) {
  checks.push({ id, ok, detail })
}

try {
  const crontab = execFileSync('crontab', ['-l'], { encoding: 'utf8' })
  record('cron-backup', /backup\.mjs/.test(crontab), '03:30 backup.mjs present')
  record('cron-reboot', /@reboot.*service\.mjs/.test(crontab), 'dsh-wfxm @reboot supervisor')
  record('cron-agent-rag', /@reboot.*agent-rag/.test(crontab), 'agent-rag @reboot')
  record('cron-eval', /eval\/nightly\.mjs/.test(crontab), '04:10 eval nightly')
} catch {
  record('cron-backup', false, 'no crontab')
  record('cron-reboot', false, 'no crontab')
  record('cron-agent-rag', false, 'no crontab')
  record('cron-eval', false, 'no crontab')
}

const archives = existsSync(backupDir)
  ? readdirSync(backupDir).filter((n) => /^dsh-wfxm-\d{8}T\d{6}Z\.tar\.gz$/.test(n)).sort()
  : []
record('backups-present', archives.length > 0, `${archives.length} dated archives in ${backupDir}`)
if (archives.length > 0) {
  const latest = join(backupDir, archives[archives.length - 1])
  record('backup-recent-24h', Date.now() - statSync(latest).mtimeMs < 86_400_000, `latest ${archives[archives.length - 1]}`)
}

const serveEnv = join(configDir, 'serve.env')
record('serve-env', existsSync(serveEnv), serveEnv)
const ragFromFile = fileEnv.DSH_WFXM_AGENT_RAG_DATA_DIR ?? loadEnvFile(serveEnv).DSH_WFXM_AGENT_RAG_DATA_DIR
record('agent-rag-data-dir', typeof ragFromFile === 'string' && ragFromFile !== '' && existsSync(ragFromFile), ragFromFile ?? 'missing')

const failed = checks.filter((c) => !c.ok).length
if (jsonOutput) {
  console.log(JSON.stringify({ ok: failed === 0, checks }, null, 2))
} else {
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`)
  console.log(`\nops-steady-check: ${checks.length - failed} passed, ${failed} failed`)
}
process.exit(failed > 0 ? 1 : 0)
