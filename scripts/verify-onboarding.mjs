#!/usr/bin/env node
/**
 * Onboarding CLI tests: Feishu config/secretRef merge, read-only probe,
 * setup/pair subprocesses and the uniform wfxm entry point.
 *
 * No real HOME, production DB, credentials, network or Feishu messages.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createGatewayStore } from '@dsh-wfxm/gateway'
import {
  FeishuConfigError,
  inspectFeishuConfig,
  mergeRefSecret,
  parseRefsYaml,
  updateServeEnvValues,
} from './lib/feishu-config.mjs'
import { probeFeishuBot } from './lib/feishu-probe.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scripts = join(root, 'scripts')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-onboard-${label}-`))
  temps.push(dir)
  return dir
}
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(error?.stack ?? error)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(error?.stack ?? error)
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${expected}, got ${actual}`)
}
function run(script, args, { input = null, env = {} } = {}) {
  return spawnSync(process.execPath, [join(scripts, script), ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, LD_LIBRARY_PATH: '', ...env },
  })
}

try {
  check('refs merge preserves model keys/comments and replaces only selected secret', () => {
    const original = '# model\nrefs:\n  DEEPSEEK_API_KEY: model-secret # keep\n  OTHER: value\n'
    const merged = mergeRefSecret(original, 'FEISHU_APP_SECRET', 'feishu-secret')
    const { refs } = parseRefsYaml(merged)
    equal(refs.get('DEEPSEEK_API_KEY'), 'model-secret', 'model ref without inline comment')
    equal(refs.get('OTHER'), 'value', 'other ref')
    equal(refs.get('FEISHU_APP_SECRET'), 'feishu-secret', 'new feishu ref')
    const replaced = mergeRefSecret(merged, 'FEISHU_APP_SECRET', 'rotated')
    equal(parseRefsYaml(replaced).refs.get('FEISHU_APP_SECRET'), 'rotated', 'rotated secret')
    equal(replaced.match(/FEISHU_APP_SECRET/g).length, 1, 'single ref after replace')
    const empty = mergeRefSecret('', 'FEISHU_APP_SECRET', 'abc')
    equal(parseRefsYaml(empty).refs.get('FEISHU_APP_SECRET'), 'abc', 'empty file gets refs')
    // dsh 0.2.1 rejects a store without the version header, which turned every
    // model call into MISSING_CREDENTIAL: new and legacy files must both get it.
    assert(merged.startsWith('version: 1\n'), 'legacy flat file gains version: 1')
    assert(empty.startsWith('version: 1\n'), 'new file starts with version: 1')
    const versioned = 'version: 1\nrefs:\n  A: b\n'
    equal(mergeRefSecret(versioned, 'C', 'd').match(/version:/g).length, 1, 'version header not duplicated')
  })

  check('serve.env merge uncomments old paths and adds explicit app selector', () => {
    const original = '# DSH_WFXM_FEISHU_CONFIG=/old\nDSH_WFXM_DATA_DIR=/data\n'
    const next = updateServeEnvValues(original, {
      DSH_WFXM_FEISHU_CONFIG: '/new/feishu.json',
      DSH_WFXM_CREDENTIALS: '/new/credentials.yaml',
      DSH_WFXM_FEISHU_APP_ID: 'cli_test123',
    })
    assert(next.includes('DSH_WFXM_FEISHU_CONFIG=/new/feishu.json\n'), 'old commented key replaced')
    assert(next.includes('DSH_WFXM_DATA_DIR=/data\n'), 'unrelated key preserved')
    assert(next.includes('DSH_WFXM_CREDENTIALS=/new/credentials.yaml\n'), 'credentials appended')
    assert(next.includes('DSH_WFXM_FEISHU_APP_ID=cli_test123\n'), 'app id appended')
  })

  check('inspect classifies bad JSON/missing refs and masks app id', () => {
    const dir = temp('inspect')
    const configPath = join(dir, 'feishu.json')
    const credentialsPath = join(dir, 'credentials.yaml')
    writeFileSync(configPath, '{bad json')
    let code = null
    try { inspectFeishuConfig({ configPath, credentialsPath }) } catch (error) { code = error.code }
    equal(code, 'bad-json', 'bad json classification')
    writeFileSync(configPath, JSON.stringify({ bots: [{ appId: 'cli_abcdef123456', secretRef: 'FS' }] }))
    writeFileSync(credentialsPath, 'refs:\n  OTHER: x\n')
    code = null
    try { inspectFeishuConfig({ configPath, credentialsPath }) } catch (error) { code = error.code }
    equal(code, 'missing-secret', 'missing secret classification')
    writeFileSync(credentialsPath, 'refs:\n  FS: super-secret\n')
    chmodSync(configPath, 0o644)
    const summary = inspectFeishuConfig({ configPath, credentialsPath })
    equal(summary.appIdMasked, 'cli_abc…456', 'masked app id')
    equal(summary.secretPresent, true, 'secret present')
    assert(summary.configMode === 0o644, 'mode returned for warning')
    let multi = null
    try {
      inspectFeishuConfig({ configPath, credentialsPath, appId: 'cli_missing' })
    } catch (error) { multi = error.code }
    equal(multi, 'unknown-app', 'unknown app selector')
  })

  await checkAsync('probe uses token then bot info and never returns token/secret', async () => {
    const calls = []
    const fakeFetch = async (url, options = {}) => {
      calls.push({ url: String(url), options })
      if (String(url).includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant-secret' }), { status: 200 })
      }
      equal(options.headers.authorization, 'Bearer tenant-secret', 'bearer token')
      return new Response(JSON.stringify({ code: 0, bot: { app_name: '测试助手', open_id: 'ou_bot_open' } }), { status: 200 })
    }
    const result = await probeFeishuBot({ appId: 'cli_test123456', appSecret: 'app-secret', fetchImpl: fakeFetch })
    equal(result.ok, true, 'probe ok')
    equal(result.botName, '测试助手', 'bot name')
    assert(!JSON.stringify(result).includes('tenant-secret'), 'no token in result')
    assert(!JSON.stringify(result).includes('app-secret'), 'no app secret in result')
    equal(calls.length, 2, 'exactly two read-only requests')
    const denied = await probeFeishuBot({
      appId: 'cli_x', appSecret: 'bad',
      fetchImpl: async () => new Response(JSON.stringify({ code: 99991663 }), { status: 200 }),
    })
    equal(denied.ok, false, 'bad credentials fail')
    equal(denied.kind, 'auth', 'auth classification')
  })

  check('setup-feishu stdin writes private merged config and refuses duplicate overwrite', () => {
    const home = temp('setup')
    const envFile = join(home, 'serve.env')
    const config = join(home, 'feishu.json')
    const credentials = join(home, 'credentials.yaml')
    writeFileSync(credentials, 'refs:\n  DEEPSEEK_API_KEY: keep-model-key\n')
    const args = [
      'setup-feishu.mjs', '--app-id', 'cli_onboard123', '--app-secret-stdin',
      '--config', config, '--credentials', credentials,
    ]
    const runEnv = { HOME: home, DSH_WFXM_CONFIG_DIR: home }
    const first = run(args[0], args.slice(1), { input: 'feishu-test-secret\n', env: runEnv })
    equal(first.status, 0, `setup success: ${first.stdout}${first.stderr}`)
    const parsed = JSON.parse(readFileSync(config, 'utf8'))
    equal(parsed.bots[0].appId, 'cli_onboard123', 'bot app id')
    equal(parsed.bots[0].secretRef, 'FEISHU_APP_SECRET', 'default ref')
    const yaml = readFileSync(credentials, 'utf8')
    assert(yaml.includes('DEEPSEEK_API_KEY: keep-model-key'), 'model key preserved')
    assert(yaml.includes('FEISHU_APP_SECRET: feishu-test-secret'), 'feishu secret merged')
    equal(statSync(config).mode & 0o777, 0o600, 'config is owner-only')
    equal(statSync(credentials).mode & 0o777, 0o600, 'credentials are owner-only')
    const envText = readFileSync(envFile, 'utf8')
    assert(envText.includes(`DSH_WFXM_FEISHU_CONFIG=${config}`), 'env config path')
    assert(envText.includes('DSH_WFXM_FEISHU_APP_ID=cli_onboard123'), 'env app selector')
    const second = run(args[0], args.slice(1), { input: 'rotated\n', env: runEnv })
    equal(second.status, 1, 'duplicate setup refused without --replace')
    assert(!readFileSync(credentials, 'utf8').includes('rotated'), 'secret unchanged on refusal')
    const replaced = run(args[0], [...args.slice(1), '--replace'], { input: 'rotated\n', env: runEnv })
    equal(replaced.status, 0, `replace succeeds: ${replaced.stderr}`)
    assert(readFileSync(credentials, 'utf8').includes('FEISHU_APP_SECRET: rotated'), 'secret rotated')
    const backups = readdirSync(dirname(config)).filter((name) => name.startsWith('feishu.json.bak-'))
    assert(backups.length >= 1, 'existing config backed up before replace')
    assert(readFileSync(config, 'utf8').includes('cli_onboard123'), 'config remains valid')
  })

  check('pair creates/reuses owner and code binds once; wfxm forwards status', () => {
    const dir = temp('pair')
    const db = join(dir, 'ops.sqlite')
    const envFile = join(dir, 'serve.env')
    writeFileSync(envFile, `DSH_WFXM_DB=${db}\n`)
    const first = run('pair.mjs', ['code', '--db', db, '--app-id', 'cli_pair', '--json'])
    equal(first.status, 0, `pair code: ${first.stdout}${first.stderr}`)
    const minted = JSON.parse(first.stdout)
    assert(minted.code.length >= 8, 'code returned')
    const second = run('pair.mjs', ['code', '--db', db, '--app-id', 'cli_pair', '--json'])
    const secondResult = JSON.parse(second.stdout)
    equal(secondResult.actorId, minted.actorId, 'owner reused')
    const store = createGatewayStore(db)
    try {
      const consumed = store.consumePairingCode({
        code: minted.code, channelId: 'cli_pair', externalUserId: 'ou_test_user',
      })
      equal(consumed.actor.id, minted.actorId, 'code binds owner')
      let replay = null
      try {
        store.consumePairingCode({ code: minted.code, channelId: 'cli_pair', externalUserId: 'ou_other' })
      } catch (error) { replay = error.code }
      equal(replay, 'conflict', 'code is single use')
    } finally { store.close() }
    const status = run('wfxm.mjs', ['pair', 'status', '--db', db, '--json'])
    equal(status.status, 0, `wfxm pair status: ${status.stderr}`)
    const report = JSON.parse(status.stdout)
    equal(report.bindings.length, 1, 'binding visible through wfxm')
    assert(!status.stdout.includes('ou_test_user'), 'open id masked in CLI output')
    const help = run('wfxm.mjs', ['--help'])
    equal(help.status, 0, 'wfxm help')
    assert(help.stdout.includes('setup-feishu'), 'help lists setup')
    assert(help.stdout.toLowerCase().includes('systemd'), 'help says systemd not required')
  })
} finally {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exitCode = 1
