#!/usr/bin/env node
/**
 * `model` suite (docs/16 §2.3): switch a role without touching serve.env,
 * change provider + key, dry-run, pending profiles, restart/health, rollback.
 *
 * Every case uses an isolated HOME/config/data/DSH_HOME. The service is
 * `scripts/lib/serve-stub.mjs`, so nothing here starts real serve.mjs, opens
 * Feishu or calls a model provider.
 *
 *   node scripts/verify-model.mjs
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

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts', 'model.mjs')
const service = join(root, 'scripts', 'service.mjs')
const stub = join(root, 'scripts', 'lib', 'serve-stub.mjs')
const temps = []
const running = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-model-${label}-`))
  temps.push(dir)
  return dir
}
function assert(ok, message) {
  if (!ok) throw new Error(message)
}
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n${error?.stack ?? error}`)
  }
}
function baseEnv() {
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  delete env.LD_PRELOAD
  delete env.DSH_WFXM_CONFIG_DIR
  delete env.DSH_WFXM_DATA_DIR
  delete env.DSH_WFXM_CONFIG_FILE
  delete env.DSH_HOME
  delete env.DSH_WFXM_SERVE_ENTRY
  delete env.STUB_EXIT_SEQUENCE
  return env
}

function fixture(label, { profiles = true, stubSequence = null, channel = 'loopback' } = {}) {
  const dir = temp(label)
  const dataDir = join(dir, 'data')
  const configDir = join(dir, 'config')
  const dshHome = join(dir, 'dsh')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  if (profiles) {
    for (const name of ['sdk', 'headless']) {
      const profileDir = join(dshHome, 'profiles', name)
      mkdirSync(profileDir, { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: `${name}-profile` })}\n`)
      writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    }
  } else {
    mkdirSync(dshHome, { recursive: true })
  }
  writeFileSync(join(dshHome, '.credentials.yaml'), [
    'version: 1',
    'refs:',
    '  DEEPSEEK_API_KEY: sk-deepseek-test',
    '',
  ].join('\n'), { mode: 0o600 })
  const yamlFile = join(configDir, 'wfxm.yaml')
  writeFileSync(yamlFile, [
    'schemaVersion: 1',
    'runtime:',
    `  dataDir: ${dataDir}`,
    `  dshHome: ${dshHome}`,
    'feishu:',
    '  appId: cli_abc123',
    '  secretRef: FEISHU_APP_SECRET',
    'models:',
    '  frontdesk:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    '',
  ].join('\n'), { mode: 0o600 })
  const envFile = join(configDir, 'serve.env')
  writeFileSync(envFile, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    `DSH_WFXM_CONFIG_DIR=${configDir}`,
    `DSH_WFXM_CHANNEL=${channel}`,
    `DSH_WFXM_FOREGROUND=rule`,
    `DSH_WFXM_NODE_BIN=${process.execPath}`,
    `DSH_WFXM_DSH_BIN=${process.execPath}`,
    `DSH_WFXM_SERVE_ENTRY=${stub}`,
    ...(stubSequence === null ? [] : [`STUB_EXIT_SEQUENCE=${stubSequence}`]),
    '',
  ].join('\n'), { mode: 0o600 })
  const env = { ...baseEnv(), HOME: dir }
  return { dir, dataDir, configDir, dshHome, yamlFile, envFile, env }
}

function run(args, env, { input = null } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    ...(input === null ? {} : { input }),
  })
}
function runService(f, action) {
  return spawnSync(process.execPath, [service, action, '--env-file', f.envFile], {
    cwd: root,
    env: f.env,
    encoding: 'utf8',
    timeout: 120_000,
  })
}
function startService(f) {
  const result = runService(f, 'start')
  equal(result.status, 0, `fixture service start: ${result.stdout}${result.stderr}`)
  running.push(f)
}
function report(result, label) {
  equal(result.status, 0, `${label}: ${result.stdout}\n${result.stderr}`)
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`${label}: stdout is not JSON: ${result.stdout}`)
  }
}
function yamlText(f) {
  return readFileSync(f.yamlFile, 'utf8')
}
function patchText(f, name) {
  return readFileSync(join(f.dshHome, 'profiles', name, 'cordis.patch.yml'), 'utf8')
}
function credentialsText(f) {
  return readFileSync(join(f.dshHome, '.credentials.yaml'), 'utf8')
}
function lockAlive(f) {
  try {
    const lock = JSON.parse(readFileSync(join(f.dataDir, 'serve.lock'), 'utf8'))
    process.kill(lock.pid, 0)
    return true
  } catch {
    return false
  }
}

try {
  check('status reports roles, empty patches, key ref and a stopped service', () => {
    const f = fixture('status')
    const json = report(run(['status', '--env-file', f.envFile, '--json'], f.env), 'status')
    equal(json.roles.frontdesk.model, 'deepseek-flash', 'frontdesk model')
    equal(json.roles.taskInherited, true, 'task inherits frontdesk')
    equal(json.profiles.sdk.role, null, 'sdk patch starts empty')
    equal(json.profiles.sdk.missing, false, 'sdk profile exists')
    equal(json.credentials[0].ref, 'DEEPSEEK_API_KEY', 'key ref')
    equal(json.credentials[0].present, true, 'key present')
    equal(json.service.running, false, 'service stopped')
    const text = run(['status', '--env-file', f.envFile], f.env)
    equal(text.status, 0, text.stderr)
    assert(/frontdesk\s+deepseek-official\/deepseek-flash/.test(text.stdout), `text status: ${text.stdout}`)
  })

  check('use writes yaml + sdk/headless patches (task inherits) and makes a backup', () => {
    const f = fixture('use-frontdesk')
    const json = report(run([
      'use', '--model', 'deepseek-v4-pro', '--env-file', f.envFile, '--no-restart', '--json',
    ], f.env), 'use frontdesk')
    equal(json.ok, true, 'ok')
    equal(json.roles.frontdesk.model, 'deepseek-v4-pro', 'yaml model')
    equal(json.profiles.join(','), 'sdk,headless', 'both profiles touched')
    equal(json.service.restart, false, 'no restart')
    assert(yamlText(f).includes('deepseek-v4-pro'), 'yaml text updated')
    assert(/deepseek-v4-pro/.test(patchText(f, 'sdk')), 'sdk patch updated')
    assert(/deepseek-v4-pro/.test(patchText(f, 'headless')), 'headless inherits new frontdesk')
    assert(!yamlText(f).includes('deepseek-flash'), 'old model gone from yaml')
    const backups = readdirSync(f.configDir).filter((name) => name.startsWith('wfxm.yaml.bak-'))
    equal(backups.length, 1, 'one yaml backup')
    assert(readFileSync(join(f.configDir, backups[0]), 'utf8').includes('deepseek-flash'), 'backup keeps old value')
  })

  check('use --role task only rewrites the headless patch', () => {
    const f = fixture('use-task')
    run(['use', '--model', 'deepseek-v4-pro', '--env-file', f.envFile, '--no-restart'], f.env)
    const json = report(run([
      'use', '--role', 'task', '--model', 'deepseek-reasoner', '--env-file', f.envFile, '--no-restart', '--json',
    ], f.env), 'use task')
    equal(json.roles.task.model, 'deepseek-reasoner', 'task model')
    equal(json.roles.task.provider, 'deepseek-official', 'task provider inherited')
    equal(json.roles.frontdesk.model, 'deepseek-v4-pro', 'frontdesk untouched')
    assert(/deepseek-reasoner/.test(patchText(f, 'headless')), 'headless updated')
    assert(/deepseek-v4-pro/.test(patchText(f, 'sdk')), 'sdk untouched')
  })

  check('provider switch writes the new key ref without echoing the secret', () => {
    const f = fixture('provider')
    const result = run([
      'use', '--role', 'both', '--provider', 'openai', '--model', 'gpt-4.1',
      '--api-key-stdin', '--env-file', f.envFile, '--no-restart', '--json',
    ], f.env, { input: 'sk-openai-secret-123\n' })
    const json = report(result, 'provider switch')
    equal(json.provider, 'openai', 'provider')
    equal(json.key.ref, 'OPENAI_API_KEY', 'derived ref')
    equal(json.key.written, true, 'key written')
    assert(!result.stdout.includes('sk-openai-secret-123'), 'secret must not be printed')
    assert(!result.stderr.includes('sk-openai-secret-123'), 'secret must not be printed')
    const yaml = yamlText(f)
    assert(/provider: openai/.test(yaml) && /model: gpt-4.1/.test(yaml), `yaml provider: ${yaml}`)
    assert(/OPENAI_API_KEY: sk-openai-secret-123/.test(credentialsText(f)), 'key stored in refs')
    assert(/^version: 1$/m.test(credentialsText(f)), 'credentials keep version header')
  })

  check('baseUrl follows the provider and is dropped on a provider change', () => {
    const f = fixture('base-url')
    run([
      'use', '--model', 'deepseek-flash', '--base-url', 'https://gateway.example/v1',
      '--env-file', f.envFile, '--no-restart',
    ], f.env)
    assert(/baseUrl: "?https:\/\/gateway\.example\/v1"?/.test(yamlText(f)), `baseUrl written: ${yamlText(f)}`)
    run([
      'use', '--provider', 'openai', '--model', 'gpt-4.1', '--env-file', f.envFile, '--no-restart',
    ], f.env)
    assert(!/baseUrl:/.test(yamlText(f)), `stale baseUrl must be dropped: ${yamlText(f)}`)
  })

  check('--dry-run writes nothing', () => {
    const f = fixture('dry-run')
    const before = yamlText(f)
    const beforePatch = patchText(f, 'sdk')
    const result = run(['use', '--model', 'deepseek-chat', '--env-file', f.envFile, '--dry-run'], f.env)
    equal(result.status, 0, result.stderr)
    assert(/dry-run/.test(result.stdout), 'dry-run notice')
    equal(yamlText(f), before, 'yaml unchanged')
    equal(patchText(f, 'sdk'), beforePatch, 'patch unchanged')
    equal(readdirSync(f.configDir).filter((name) => name.includes('.bak-')).length, 0, 'no backups')
  })

  check('missing dsh profile is pending (exit 2) with the setup command', () => {
    const f = fixture('no-profile', { profiles: false })
    const result = run(['use', '--model', 'deepseek-chat', '--env-file', f.envFile], f.env)
    equal(result.status, 2, `exit code: ${result.stdout}${result.stderr}`)
    assert(/setup --stage profiles/.test(result.stderr), 'next command printed')
    assert(yamlText(f).includes('deepseek-flash'), 'config left untouched')
  })

  check('default restart applies the model and waits for readiness', () => {
    const f = fixture('restart')
    startService(f)
    assert(lockAlive(f), 'fixture service holds the lock')
    const result = run(['use', '--model', 'deepseek-chat', '--env-file', f.envFile], f.env)
    equal(result.status, 0, `${result.stdout}${result.stderr}`)
    assert(/已重启/.test(result.stdout), `restart notice: ${result.stdout}`)
    assert(/deepseek-chat/.test(patchText(f, 'sdk')), 'patch applied')
    assert(lockAlive(f), 'service running after restart')
  })

  check('failed restart rolls the files back and restarts the old model', () => {
    const f = fixture('rollback', { stubSequence: '0,1,0' })
    startService(f)
    const before = yamlText(f)
    const beforePatch = patchText(f, 'sdk')
    const result = run(['use', '--model', 'deepseek-chat', '--env-file', f.envFile], f.env)
    equal(result.status, 1, `expected failure: ${result.stdout}${result.stderr}`)
    equal(yamlText(f), before, 'yaml restored')
    equal(patchText(f, 'sdk'), beforePatch, 'sdk patch restored')
    assert(/已用旧模型重启|恢复到修改前/.test(result.stderr), `rollback notice: ${result.stderr}`)
    assert(lockAlive(f), 'old service running again')
  })
} finally {
  for (const f of running) {
    try { runService(f, 'stop') } catch { /* best effort */ }
  }
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exitCode = 1
