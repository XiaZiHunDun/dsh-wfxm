#!/usr/bin/env node
/**
 * Operator pairing helper (docs/14 §四).
 *
 *   node scripts/pair.mjs status
 *   node scripts/pair.mjs [code] [--ttl 300000] [--actor <actorId>]
 *
 * The code is printed once; only its hash is stored. This command opens the
 * current gateway store and may apply normal migrations, so do not point it
 * at an old production database before completing the upgrade backup steps.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createGatewayStore } from '@dsh-wfxm/gateway'
import { loadEnvFile } from './lib/env-file.mjs'
import { inspectFeishuConfig } from './lib/feishu-config.mjs'
import { defaultDataDir, isReleaseCheckout } from './lib/paths.mjs'

const args = process.argv.slice(2)
const command = ['status', 'code', 'help'].includes(args[0]) ? args[0] : 'code'
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
function has(name) { return args.includes(`--${name}`) }

if (command === 'help' || has('help') || has('h')) {
  console.log([
    'usage: node scripts/pair.mjs [status|code] [options]',
    '',
    '  status                 list actors and masked active channel bindings',
    '  code                   mint a one-time /bind code (default)',
    '  --actor <actorId>      owner actor; required if multiple owners exist',
    '  --app-id <appId>       channel scope; defaults to selected Feishu bot',
    '  --ttl <ms>             code lifetime in milliseconds (default 300000)',
    '  --db <ops.sqlite>      override database path',
    '  --env-file <path>      serve.env for data dir and Feishu selection',
    '  --json                 machine-readable output; code is included only for code',
  ].join('\n'))
  process.exit(0)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const envFile = option('env-file', null)
const fileEnv = loadEnvFile(envFile ? resolve(envFile) : null)
const env = { ...fileEnv, ...process.env }
const dataDir = defaultDataDir({ release: isReleaseCheckout(root), repoRoot: root, env })
const dbPath = resolve(option('db', env.DSH_WFXM_DB ?? `${dataDir}/ops.sqlite`))
const ttlRaw = option('ttl', '300000')
const ttlMs = Number(ttlRaw)
if (!Number.isSafeInteger(ttlMs) || ttlMs < 10_000 || ttlMs > 3_600_000) {
  console.error('pair: --ttl must be 10000..3600000 milliseconds')
  process.exit(2)
}
const json = has('json')
let channelId = option('app-id', env.DSH_WFXM_FEISHU_APP_ID ?? null)
if (channelId === null) {
  try {
    const configPath = env.DSH_WFXM_FEISHU_CONFIG?.trim()
    if (configPath) {
      const summary = inspectFeishuConfig({
        configPath,
        credentialsPath: env.DSH_WFXM_CREDENTIALS ?? '/unused',
        requireCredentials: false,
      })
      channelId = summary.appId
    }
  } catch (error) {
    // status can still list bindings without a valid Feishu config. A code must
    // not silently become an all-channel code when an explicit config is broken.
    if (command !== 'status' && env.DSH_WFXM_FEISHU_CONFIG?.trim()) {
      throw new Error(`cannot select Feishu bot: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
if (command === 'code' && channelId === null && !option('app-id', null)) {
  console.error('pair: pass --app-id or configure DSH_WFXM_FEISHU_CONFIG/DSH_WFXM_FEISHU_APP_ID; refusing an all-channel code')
  process.exit(2)
}

const store = createGatewayStore(dbPath)
try {
  const actors = store.listActors()
  const bindings = store.listBindings().map((binding) => ({
    actorId: binding.actorId,
    channelId: binding.channelId,
    externalUserId: `${binding.externalUserId.slice(0, 6)}…`,
    boundAt: binding.boundAt,
  }))
  if (command === 'status') {
    if (json) console.log(JSON.stringify({ dbPath, actors, bindings }, null, 2))
    else {
      console.log(`db ${dbPath}`)
      console.log(`actors ${actors.length}`)
      for (const actor of actors) console.log(`- ${actor.id} ${actor.kind} ${actor.displayName ?? ''}`)
      console.log(`active bindings ${bindings.length}`)
      for (const binding of bindings) {
        console.log(`- actor=${binding.actorId} channel=${binding.channelId} user=${binding.externalUserId}`)
      }
      if (bindings.length === 0) console.log('next: run `node scripts/pair.mjs code` and send the /bind code to the bot')
    }
  } else {
    let actor = null
    const actorId = option('actor', null)
    if (actorId) {
      actor = store.getActor(actorId)
      if (!actor) throw new Error(`actor not found: ${actorId}`)
    } else {
      const owners = actors.filter((item) => item.kind === 'owner')
      if (owners.length > 1) throw new Error('multiple owners exist; pass --actor <actorId>')
      actor = owners[0] ?? store.createActor({ kind: 'owner', displayName: 'owner' })
    }
    const minted = store.mintPairingCode({
      actorId: actor.id,
      ...channelId === null ? {} : { channelId },
      ttlMs,
    })
    const result = {
      dbPath,
      actorId: actor.id,
      channelId,
      code: minted.code,
      expiresAt: minted.expiresAt,
      alreadyBound: bindings.some((binding) => binding.actorId === actor.id),
    }
    if (json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(`actor ${actor.id}${channelId ? ` channel ${channelId}` : ' (all channels)'}`)
      console.log(`send to the Feishu bot: /bind ${minted.code}`)
      console.log(`expires ${minted.expiresAt}; the code is stored only as a hash`)
      if (result.alreadyBound) console.log('note: this actor already has an active binding; a new code is usually unnecessary')
    }
  }
} finally {
  store.close()
}
