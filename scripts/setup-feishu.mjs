#!/usr/bin/env node
/**
 * Interactive/non-interactive Feishu bootstrap for rootless deployments.
 *
 *   node scripts/setup-feishu.mjs --app-id cli_xxx
 *   node scripts/setup-feishu.mjs --app-id cli_xxx --app-secret-stdin
 *
 * The secret is read from a TTY or stdin, never from argv. Existing config is
 * preserved unless --replace is explicit; credential refs are merged without
 * touching model-provider keys. No network connection or service restart.
 */
import { chmodSync, existsSync, readFileSync, copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, dirname, resolve } from 'node:path'

import { loadEnvFile } from './lib/env-file.mjs'
import {
  DEFAULT_SECRET_REF,
  FeishuConfigError,
  inspectFeishuConfig,
  mergeRefSecret,
  readRefsFile,
  updateServeEnvValues,
  writePrivateFile,
} from './lib/feishu-config.mjs'
import { userConfigDir } from './lib/paths.mjs'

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
    'usage: node scripts/setup-feishu.mjs --app-id <cli_...> [options]',
    '',
    '  --app-id <id>          Feishu app id (required unless --dry-run with existing config)',
    '  --secret-ref <name>    credentials refs key (default FEISHU_APP_SECRET)',
    '  --domain <feishu|lark> default feishu',
    '  --app-secret-stdin     read app secret from stdin instead of hidden TTY prompt',
    '  --config <path>        bot config JSON path',
    '  --credentials <path>   private refs YAML path',
    '  --env-file <path>      serve.env to update with the three non-secret paths',
    '  --replace              replace the selected existing bot and secretRef value',
    '  --dry-run              show targets only; never write',
    '',
    'Without --app-secret-stdin in a TTY, the command prompts for the secret hidden.',
    'No network request, model call, service start or restart is performed.',
  ].join('\n'))
  process.exit(0)
}

const dryRun = has('dry-run')
const replace = has('replace')
const envPath = option('env-file', null)
const explicitEnvPath = envPath ? resolve(envPath) : null
const fileEnv = explicitEnvPath !== null && !existsSync(explicitEnvPath)
  ? {}
  : loadEnvFile(explicitEnvPath)
const env = { ...fileEnv, ...process.env }
// serve.env lives in the config dir, so `--env-file <configDir>/serve.env` is
// enough to target a non-default install (that is the form install prints).
const configDir = explicitEnvPath !== null && basename(explicitEnvPath) === 'serve.env'
  ? dirname(explicitEnvPath)
  : userConfigDir(env)
const configPath = resolve(option('config', env.DSH_WFXM_FEISHU_CONFIG
  ?? `${configDir}/credentials/feishu.json`))
const credentialsPath = resolve(option('credentials', env.DSH_WFXM_CREDENTIALS
  ?? `${configDir}/credentials/credentials.yaml`))
const resolvedEnvPath = resolve(envPath ?? `${configDir}/serve.env`)
const appId = option('app-id', env.DSH_WFXM_FEISHU_APP_ID ?? '')
const secretRef = option('secret-ref', DEFAULT_SECRET_REF)
const domain = option('domain', 'feishu')

if (!/^cli_[A-Za-z0-9]+$/.test(appId)) {
  console.error('setup-feishu: --app-id must look like cli_...')
  process.exit(2)
}
if (!/^[A-Za-z0-9_./-]+$/.test(secretRef)) {
  console.error('setup-feishu: --secret-ref contains unsupported characters')
  process.exit(2)
}
if (!['feishu', 'lark'].includes(domain) && !/^https?:\/\//.test(domain)) {
  console.error('setup-feishu: --domain must be feishu, lark or an http(s) URL')
  process.exit(2)
}

let existing = { bots: [] }
if (existsSync(configPath)) {
  try {
    existing = JSON.parse(readFileSync(configPath, 'utf8'))
    if (!Array.isArray(existing.bots)) throw new Error('bots is not an array')
  } catch (error) {
    console.error(`setup-feishu: refusing to overwrite unparsable ${configPath}: ${error.message}`)
    process.exit(1)
  }
}
const priorBot = existing.bots.find((bot) => bot?.appId === appId)
if (priorBot && !replace) {
  console.error(`setup-feishu: bot ${appId} already exists; use --replace to update it`)
  process.exit(1)
}

async function readSecret() {
  if (has('app-secret-stdin') || !process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8').trim()
  }
  // Raw mode is the only way to keep the secret off the screen. Do not create
  // a readline interface here: its own data listener echoes every keystroke,
  // which printed the App Secret even though the prompt said "hidden".
  process.stdout.write('App Secret: ')
  return await new Promise((resolveSecret, reject) => {
    let value = ''
    const finish = () => {
      process.stdin.setRawMode?.(false)
      process.stdin.pause()
      process.stdin.removeListener('data', onData)
    }
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') {
          finish()
          process.stdout.write('\n')
          reject(new Error('cancelled'))
          return
        }
        if (char === '\r' || char === '\n') {
          finish()
          process.stdout.write('\n')
          if (value.trim() !== '') {
            const tail = value.trim().slice(-4)
            process.stdout.write(`  已接收 ${value.trim().length} 位，末 4 位 ****${tail}\n`)
          }
          resolveSecret(value.trim())
          return
        }
        if (char === '\u007f' || char === '\b') {
          if (value !== '') {
            value = value.slice(0, -1)
            process.stdout.write('\b \b')
          }
          continue
        }
        value += char
        process.stdout.write('*')
      }
    }
    process.stdin.setRawMode?.(true)
    process.stdin.resume()
    process.stdin.on('data', onData)
  })
}

const secret = dryRun ? '' : await readSecret()
if (!dryRun && secret === '') {
  console.error('setup-feishu: app secret is empty')
  process.exit(2)
}

const bot = {
  ...(priorBot && replace ? priorBot : {}),
  appId,
  secretRef,
  domain,
}
const nextConfig = { ...existing, bots: [...existing.bots.filter((item) => item?.appId !== appId), bot] }
const priorRefs = readRefsFile(credentialsPath)
if (priorRefs.refs.has(secretRef) && !replace && !priorBot) {
  console.error(`setup-feishu: refs key ${secretRef} already exists; use --replace to update its value`)
  process.exit(1)
}
const nextCredentials = mergeRefSecret(priorRefs.text, secretRef, secret)
const envText = existsSync(resolvedEnvPath) ? readFileSync(resolvedEnvPath, 'utf8') : ''
const nextEnv = updateServeEnvValues(envText, {
  DSH_WFXM_FEISHU_CONFIG: configPath,
  DSH_WFXM_CREDENTIALS: credentialsPath,
  DSH_WFXM_FEISHU_APP_ID: appId,
})

// install.mjs drives this script inside the wizard and prints one summary line
// itself, so the per-file detail here would be duplicate noise.
const quiet = process.env.DSH_WFXM_EMBEDDED === '1'
if (!quiet) {
  console.log([
    `config      ${configPath}`,
    `credentials ${credentialsPath} (secretRef=${secretRef})`,
    `env file    ${resolvedEnvPath}`,
    `appId       ${appId}`,
    `domain      ${domain}`,
    dryRun ? 'mode        dry-run (no files written)' : 'mode        write',
  ].join('\n'))
}

if (dryRun) process.exit(0)

for (const [path, content] of [
  [configPath, `${JSON.stringify(nextConfig, null, 2)}\n`],
  [credentialsPath, nextCredentials],
  [resolvedEnvPath, nextEnv],
]) {
  if (existsSync(path) && path !== resolvedEnvPath) {
    const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    copyFileSync(path, backup)
    chmodSync(backup, 0o600)
    if (!quiet) console.log(`backup      ${backup}`)
  }
  writePrivateFile(path, content, { mode: 0o600 })
  if (!quiet) console.log(`ok          ${path}`)
}

try {
  const summary = inspectFeishuConfig({ configPath, credentialsPath, appId })
  if (!quiet) console.log(`validated   bot=${summary.appIdMasked} secretRef=${summary.secretRef}`)
} catch (error) {
  if (error instanceof FeishuConfigError) {
    console.error(`setup-feishu: written but validation failed: ${error.message}`)
    process.exit(1)
  }
  throw error
}
if (!quiet) {
  console.log('next: node scripts/doctor.mjs --probe-feishu --env-file ' + resolvedEnvPath)
}
