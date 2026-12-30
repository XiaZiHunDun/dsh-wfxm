#!/usr/bin/env node
/**
 * wfxm.yaml config model tests (docs/31 S2).
 *
 * Fixtures only: temporary HOME/XDG dirs, no network and no owner data. Covers
 * the YAML subset parser, field-level validation, env precedence, serve.env
 * render/merge permissions, and serve.env → yaml migration.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  WfxmConfigError,
  parseYaml,
  renderWfxmEnv,
  resolveWfxmConfig,
  validateWfxmConfig,
} from './lib/wfxm-config.mjs'
import { defaultConfigFile, defaultEnvFile } from './lib/paths.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const configScript = join(root, 'scripts', 'config.mjs')
const serviceScript = join(root, 'scripts', 'service.mjs')
const serveStub = join(root, 'scripts', 'lib', 'serve-stub.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-config-${label}-`))
  temps.push(dir)
  return dir
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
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

function cleanEnv(home, extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('DSH_WFXM_')
      || key.startsWith('MINIMAX_')
      || key === 'DSH_HOME'
      || key === 'XDG_CONFIG_HOME'
      || key === 'XDG_DATA_HOME'
    ) {
      delete env[key]
    }
  }
  delete env.LD_LIBRARY_PATH
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    ...extra,
  }
}

function run(args, env) {
  return spawnSync(process.execPath, [configScript, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function writeYaml(dir, text) {
  const path = join(dir, 'wfxm.yaml')
  writeFileSync(path, text)
  return path
}

function errorFields(result) {
  return result.errors.map((error) => error.field)
}

function runService(args, env, extra = {}) {
  return spawnSync(process.execPath, [serviceScript, ...args], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 120_000,
  })
}

/** Runtime env file for `config apply`: loopback service against the stub. */
function applyEnv(dir, home, sequence = null) {
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })
  // Model roles are applied to these two profile patches on `config apply`;
  // a real dsh profile also declares dsh.profile.bundles, which is what
  // `install-profiles --fix` appends the WFXM bundles to.
  for (const profile of ['sdk', 'headless']) {
    const profileDir = join(home, '.dsh', 'profiles', profile)
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: `dsh-profile-${profile}`,
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }))
  }
  const envPath = join(dir, 'serve.env')
  const dshHome = join(home, '.dsh')
  writeFileSync(envPath, [
    'CUSTOM_KEY=keep-me',
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    `DSH_HOME=${dshHome}`,
    'DSH_WFXM_CHANNEL=loopback',
    'DSH_WFXM_FOREGROUND=orchestrator',
    `DSH_WFXM_NODE_BIN=${process.execPath}`,
    `DSH_WFXM_DSH_BIN=${process.execPath}`,
    `DSH_WFXM_SERVE_ENTRY=${serveStub}`,
    ...(sequence === null ? [] : [`STUB_EXIT_SEQUENCE=${sequence}`]),
    '',
  ].join('\n'), { mode: 0o600 })
  return { dataDir, envPath, env: cleanEnv(home) }
}

const APPLY_YAML = [
  'schemaVersion: 1',
  'runtime: { channel: loopback, foreground: rule }',
  'models: { frontdesk: { provider: p, model: m } }',
].join('\n')

try {
  check('parser keeps nested maps, comments, inline maps and quoted scalars', () => {
    const parsed = parseYaml([
      '# top comment',
      'schemaVersion: 1',
      'runtime:',
      '  channel: "loopback"  # trailing comment',
      '  dataDir: /srv/wfxm',
      'models:',
      '  frontdesk: { provider: deepseek, model: deepseek-chat }',
      '  speech:',
      "    provider: 'openai-compatible'",
      '    model: whisper-1',
    ].join('\n'))
    equal(parsed.schemaVersion, 1, 'schemaVersion')
    equal(parsed.runtime.channel, 'loopback', 'quoted value with comment')
    equal(parsed.models.frontdesk.provider, 'deepseek', 'inline map provider')
    equal(parsed.models.speech.provider, 'openai-compatible', 'single-quoted value')
  })

  check('parser handles booleans, numbers, null and inline lists', () => {
    const parsed = parseYaml([
      'optional:',
      '  mail: { enabled: false }',
      '  systemd: { enabled: true }',
      'limits: [1, 2, 3]',
      'note: null',
      'quotedHash: "a#b"',
    ].join('\n'))
    equal(parsed.optional.mail.enabled, false, 'boolean')
    equal(parsed.optional.systemd.enabled, true, 'boolean')
    equal(parsed.limits.join(','), '1,2,3', 'inline list')
    equal(parsed.note, null, 'null')
    equal(parsed.quotedHash, 'a#b', 'hash inside quotes')
  })

  check('parser rejects tab indentation with the line number', () => {
    try {
      parseYaml('schemaVersion: 1\nruntime:\n\tchannel: loopback\n')
      throw new Error('expected a parse error')
    } catch (error) {
      assert(error instanceof WfxmConfigError, 'WfxmConfigError')
      equal(error.line, 3, 'reported line')
      assert(error.message.includes('Tab'), 'mentions tab')
    }
  })

  check('parser rejects inconsistent indentation and duplicate keys', () => {
    let messages = []
    try {
      parseYaml('runtime:\n  channel: loopback\n   foreground: rule\n')
    } catch (error) {
      messages.push(error.message)
    }
    try {
      parseYaml('schemaVersion: 1\nschemaVersion: 1\n')
    } catch (error) {
      messages.push(error.message)
    }
    equal(messages.length, 2, 'both rejected')
    assert(messages[0].includes('缩进'), 'indentation message')
    assert(messages[1].includes('重复键'), 'duplicate key message')
  })

  check('valid loopback config passes and notes task inheritance', () => {
    const result = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback, foreground: rule }',
      'models:',
      '  frontdesk: { provider: deepseek, model: deepseek-chat }',
    ].join('\n')))
    equal(result.ok, true, `errors: ${JSON.stringify(result.errors)}`)
    equal(result.errors.length, 0, 'no errors')
    assert(result.notes.some((note) => note.includes('继承')), 'inheritance note')
  })

  check('unknown keys are field-level errors', () => {
    const result = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtimes: {}',
      'runtime: { channel: loopback }',
      'models: { frontdesk: { provider: p, model: m } }',
    ].join('\n')))
    equal(result.ok, false, 'rejected')
    assert(errorFields(result).includes('$.runtimes'), 'unknown root key field')
  })

  check('missing frontdesk model and bad enum/path report exact fields', () => {
    const result = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: wechat, dataDir: relative/path }',
      'models:',
      '  task: { provider: p, model: m }',
    ].join('\n')))
    const fields = errorFields(result).sort()
    equal(fields.join(','), 'models.frontdesk,runtime.channel,runtime.dataDir', 'error fields')
    assert(result.errors.find((error) => error.field === 'models.frontdesk').message.includes('前台'), 'frontdesk message')
  })

  check('channel=feishu requires appId and secretRef in the file', () => {
    const result = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'models: { frontdesk: { provider: p, model: m } }',
    ].join('\n')))
    const fields = errorFields(result).sort()
    equal(fields.join(','), 'feishu.appId,feishu.secretRef', 'feishu fields')
  })

  check('speech baseUrl without apiKeyFile is rejected; media ref and provider are free-form', () => {
    const result = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models:',
      '  frontdesk: { provider: p, model: m }',
      '  speech: { baseUrl: https://asr.example/v1 }',
      'media: { provider: openai, apiKeyRef: OPENAI_API_KEY }',
    ].join('\n')))
    const fields = errorFields(result).sort()
    equal(fields.join(','), 'models.speech', 'only the speech pair is invalid')
    const badProvider = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models: { frontdesk: { provider: p, model: m } }',
      'media: { provider: minimax-image }',
    ].join('\n')))
    assert(errorFields(badProvider).includes('media.provider'), 'unknown provider rejected')
  })

  check('openai-compatible requires a baseUrl; env aliases are reported as deprecated', () => {
    const missing = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models: { frontdesk: { provider: p, model: m } }',
      'media: { provider: openai-compatible }',
    ].join('\n')))
    assert(errorFields(missing).includes('media.baseUrl'), 'gateway without baseUrl rejected')

    const fileConfig = parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models: { frontdesk: { provider: p, model: m } }',
    ].join('\n'))
    const env = {
      HOME: '/tmp/wfxm-env-home',
      DSH_WFXM_IMAGE_MODEL: 'generic-model',
      MINIMAX_IMAGE_MODEL: 'legacy-model',
      MINIMAX_BASE_URL: 'https://legacy.example',
    }
    const { config, sources, deprecated } = resolveWfxmConfig(fileConfig, { env })
    equal(config.media.imageModel, 'generic-model', 'generic env wins')
    equal(config.media.baseUrl, 'https://legacy.example', 'legacy value still read')
    equal(sources['media.baseUrl'], 'env-legacy', 'legacy source labelled')
    assert(deprecated.some((item) => item.key === 'MINIMAX_IMAGE_MODEL'), 'alias reported')
    assert(deprecated.some((item) => item.replacement === 'DSH_WFXM_IMAGE_MODEL'), 'replacement named')
  })

  check('env overrides yaml and task inherits frontdesk', () => {
    const fileConfig = parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models:',
      '  frontdesk: { provider: deepseek, model: deepseek-chat }',
    ].join('\n'))
    const env = { HOME: '/tmp/wfxm-env-home', DSH_WFXM_CHANNEL: 'feishu' }
    const { config, sources, roles } = resolveWfxmConfig(fileConfig, { env })
    equal(config.runtime.channel, 'feishu', 'env wins')
    equal(sources['runtime.channel'], 'env', 'env source')
    equal(sources['runtime.foreground'], 'default', 'default source')
    equal(roles.task.model, 'deepseek-chat', 'task inherits frontdesk')
    equal(roles.taskInherited, true, 'inherited flag')
  })

  check('fallback model role validates, resolves and renders into serve.env', () => {
    const fileConfig = parseYaml([
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models:',
      '  frontdesk: { provider: minimax-cn, model: DeepSeek-Flash }',
      '  fallback: { provider: deepseek-official, model: deepseek-flash, apiKeyRef: DEEPSEEK_API_KEY }',
    ].join('\n'))
    const env = { HOME: '/tmp/wfxm-env-home' }
    const valid = validateWfxmConfig(fileConfig, { env })
    assert(valid.ok, `fallback should validate: ${JSON.stringify(valid.errors)}`)
    const { config, roles } = resolveWfxmConfig(fileConfig, { env })
    equal(roles.fallback.provider, 'deepseek-official', 'fallback provider exposed')
    const rendered = renderWfxmEnv(config)
    equal(rendered.DSH_WFXM_FALLBACK_MODEL_PROVIDER, 'deepseek-official', 'fallback provider env')
    equal(rendered.DSH_WFXM_FALLBACK_MODEL, 'deepseek-flash', 'fallback model env')
    const bad = validateWfxmConfig(parseYaml([
      'schemaVersion: 1',
      'models:',
      '  frontdesk: { provider: minimax-cn, model: DeepSeek-Flash }',
      '  fallback: { provider: deepseek-official }',
    ].join('\n')), { env })
    assert(!bad.ok && bad.errors.some((error) => error.field === 'models.fallback.model'), 'fallback model is required')
  })

  check('render merges serve.env, preserves unknown keys, backs up and writes 0600', () => {
    const dir = temp('render')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, [
      'schemaVersion: 1',
      'runtime: { channel: loopback, foreground: rule }',
      'models:',
      '  frontdesk: { provider: deepseek, model: deepseek-chat }',
    ].join('\n'))
    const envPath = join(dir, 'serve.env')
    writeFileSync(envPath, '# keep me\nCUSTOM_KEY=1\nDSH_WFXM_SPILL_CHARS=42\n', { mode: 0o600 })
    const env = cleanEnv(home)
    const result = run(['render', '--file', yamlPath, '--out', envPath], env)
    equal(result.status, 0, `render exit: ${result.stderr}`)
    const text = readFileSync(envPath, 'utf8')
    assert(text.includes('CUSTOM_KEY=1'), 'keeps unknown key')
    assert(text.includes('DSH_WFXM_SPILL_CHARS=42'), 'keeps unrelated managed-key file value')
    assert(text.includes('DSH_WFXM_CHANNEL=loopback'), 'writes channel')
    assert(text.includes('DSH_WFXM_FOREGROUND=rule'), 'writes foreground')
    assert(text.includes('`wfxm config render`'), 'header marker')
    equal(statSync(envPath).mode & 0o777, 0o600, 'mode')
    const backups = readdirSync(dir).filter((name) => name.startsWith('serve.env.bak-'))
    equal(backups.length, 1, 'backup created')
    const second = run(['render', '--file', yamlPath, '--out', envPath], env)
    equal(second.status, 0, 'second render')
    const again = readFileSync(envPath, 'utf8')
    equal((again.match(/`wfxm config render`/g) ?? []).length, 1, 'single header')
  })

  check('render --out - prints the env without writing', () => {
    const dir = temp('stdout')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, [
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'models: { frontdesk: { provider: p, model: m } }',
      'media: { imageModel: image-01-live }',
    ].join('\n'))
    const result = run(['render', '--file', yamlPath, '--out', '-'], cleanEnv(home))
    equal(result.status, 0, `render exit: ${result.stderr}`)
    assert(result.stdout.includes('DSH_WFXM_CHANNEL=loopback'), 'prints channel')
    assert(result.stdout.includes('DSH_WFXM_IMAGE_MODEL=image-01-live'), 'prints media model')
    // The resident SDK runtime takes its route from serve.env, not the profile.
    assert(result.stdout.includes('DSH_WFXM_MODEL_PROVIDER=p'), 'prints the front-desk provider')
    assert(result.stdout.includes('DSH_WFXM_MODEL=m'), 'prints the front-desk model')
    assert(result.stdout.includes('MINIMAX_IMAGE_MODEL=') === false, 'no legacy media key')
    assert(result.stdout.includes('MINIMAX_API_KEY=') === false, 'no secret value')
    assert(!existsSync(join(home, 'config', 'dsh-wfxm', 'serve.env')), 'no file written')
  })

  check('install layout discovery: env then sibling yaml, root forms agree', () => {
    const layout = temp('layout')
    const app = join(layout, 'app')
    const release = join(app, 'dsh-wfxm-1.0.0')
    const configDir = join(layout, 'config')
    mkdirSync(release, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    const envFile = join(configDir, 'serve.env')
    const yamlFile = join(configDir, 'wfxm.yaml')
    writeFileSync(envFile, 'DSH_WFXM_CHANNEL=loopback\n')
    writeFileSync(yamlFile, 'schemaVersion: 1\n')
    const env = { HOME: join(layout, 'home'), DSH_WFXM_ENV_FILE: '', DSH_WFXM_CONFIG_DIR: '' }
    const roots = [release, app, layout]
    equal(defaultEnvFile({ env, roots }), envFile, 'roots find ../config/serve.env')
    equal(defaultEnvFile({ env, repoRoot: release }), envFile, 'legacy repoRoot form')
    equal(defaultConfigFile({ env, envFile }), yamlFile, 'yaml sits next to serve.env')
    const local = join(app, 'config', 'serve.env')
    mkdirSync(dirname(local), { recursive: true })
    writeFileSync(local, 'DSH_WFXM_CHANNEL=loopback\n')
    equal(defaultEnvFile({ env, roots }), local, 'app/config wins before ../config')
  })

  check('show discovers wfxm.yaml next to serve.env without --file', () => {
    const dir = temp('discover')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, APPLY_YAML)
    const { envPath, env } = applyEnv(dir, home)
    const result = run(['show', '--json', '--env-file', envPath], env)
    equal(result.status, 0, `show: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.file, yamlPath, 'yaml sibling of serve.env')
    equal(report.ok, true, 'show ok')
  })

  check('apply validates, renders and stops there when the service is not running', () => {
    const dir = temp('apply-static')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, APPLY_YAML)
    const { envPath, env } = applyEnv(dir, home)
    const before = readFileSync(envPath, 'utf8')

    const dry = run(['apply', '--file', yamlPath, '--env-file', envPath, '--dry-run', '--json'], env)
    equal(dry.status, 0, `dry-run: ${dry.stderr}`)
    equal(JSON.parse(dry.stdout).dryRun, true, 'dry-run flag')
    equal(readFileSync(envPath, 'utf8'), before, 'dry-run writes nothing')

    const result = run(['apply', '--env-file', envPath, '--json'], env)
    equal(result.status, 0, `apply: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.service.restart, false, 'no restart without a service')
    assert(report.service.note.includes('未运行'), `note: ${report.service.note}`)
    const text = readFileSync(envPath, 'utf8')
    assert(text.includes('CUSTOM_KEY=keep-me'), 'unrelated key preserved')
    assert(text.includes('DSH_WFXM_CHANNEL=loopback'), 'managed key rendered')
    assert(text.includes('DSH_WFXM_FOREGROUND=rule'),
      'yaml wins over the stale serve.env value')
    equal(report.models.applied.sort().join(','), 'headless,sdk', 'model roles applied')
    const sdkPatch = readFileSync(join(home, '.dsh', 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
    assert(/model: m/.test(sdkPatch), `sdk patch model: ${sdkPatch}`)
    // docs/16: apply re-points profile link: deps at this release, otherwise dsh
    // silently skips the bundle after an upgrade and the task loses its tools.
    equal(report.profiles?.ok, true, `profiles relinked: ${JSON.stringify(report.profiles)}`)
    const headlessPkg = JSON.parse(readFileSync(join(home, '.dsh', 'profiles', 'headless', 'package.json'), 'utf8'))
    assert(headlessPkg.dependencies['@dsh-wfxm/media'] === `link:${join(root, 'plugins', 'media')}`,
      `headless media link: ${JSON.stringify(headlessPkg.dependencies)}`)
    assert(headlessPkg.dsh.profile.bundles.includes('@dsh-wfxm/media'), 'headless media bundle listed')
  })

  check('apply refuses an invalid yaml before writing serve.env', () => {
    const dir = temp('apply-invalid')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, [
      'schemaVersion: 1',
      'models: { frontdesk: { provider: p } }',
    ].join('\n'))
    const { envPath, env } = applyEnv(dir, home)
    const before = readFileSync(envPath, 'utf8')
    const result = run(['apply', '--file', yamlPath, '--env-file', envPath], env)
    equal(result.status, 2, `invalid config exit: ${result.stdout}${result.stderr}`)
    assert(/配置校验失败/.test(result.stderr), result.stderr)
    equal(readFileSync(envPath, 'utf8'), before, 'serve.env untouched')
  })

  check('apply restarts a running service and waits for readiness', () => {
    const dir = temp('apply-restart')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, APPLY_YAML)
    const { envPath, env } = applyEnv(dir, home)
    const started = runService(['start', '--env-file', envPath], env)
    equal(started.status, 0, `fixture start: ${started.stdout}${started.stderr}`)
    const result = run(['apply', '--file', yamlPath, '--env-file', envPath, '--skip-doctor', '--json'], env)
    equal(result.status, 0, `apply: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.service.restart, true, 'restarted')
    equal(report.service.ready, true, 'ready')
    equal(report.rolledBack, false, 'no rollback')
    assert(typeof report.service.ms === 'number', 'reports readiness latency')
    const stopped = runService(['stop', '--env-file', envPath], env)
    equal(stopped.status, 0, stopped.stderr)
  })

  check('apply rolls serve.env back when the restart fails', () => {
    const dir = temp('apply-rollback')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const yamlPath = writeYaml(dir, APPLY_YAML)
    const { envPath, env } = applyEnv(dir, home, '0,1,0')
    const before = readFileSync(envPath, 'utf8')
    const started = runService(['start', '--env-file', envPath], env)
    equal(started.status, 0, `fixture start: ${started.stdout}${started.stderr}`)
    const result = run(['apply', '--file', yamlPath, '--env-file', envPath, '--skip-doctor', '--json'], env)
    equal(result.status, 1, `expected failure: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.ok, false, 'not ok')
    equal(report.rolledBack, true, 'rolled back')
    equal(readFileSync(envPath, 'utf8'), before, 'serve.env restored exactly')
    const stopped = runService(['stop', '--env-file', envPath], env)
    equal(stopped.status, 0, stopped.stderr)
  })

  check('apply stops the instance bound to the old dataDir before moving', () => {
    const dir = temp('apply-move')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const newDataDir = join(dir, 'data2')
    const yamlPath = writeYaml(dir, [
      'schemaVersion: 1',
      `runtime: { channel: loopback, foreground: rule, dataDir: ${newDataDir} }`,
      'models: { frontdesk: { provider: p, model: m } }',
    ].join('\n'))
    const { dataDir, envPath, env } = applyEnv(dir, home)
    const started = runService(['start', '--supervise', '--env-file', envPath], env)
    equal(started.status, 0, `fixture start: ${started.stdout}${started.stderr}`)
    const oldLock = JSON.parse(readFileSync(join(dataDir, 'serve.lock'), 'utf8'))
    const oldSupervisor = JSON.parse(readFileSync(join(dataDir, 'supervisor.json'), 'utf8'))

    const result = run(['apply', '--file', yamlPath, '--env-file', envPath, '--skip-doctor', '--json'], env)
    equal(result.status, 0, `apply: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.service.ready, true, 'ready in the new data dir')
    let alive = false
    try {
      process.kill(oldLock.pid, 0)
      alive = true
    } catch (error) {
      alive = error?.code === 'EPERM'
    }
    equal(alive, false, 'old instance stopped instead of duplicated')
    let supervisorAlive = false
    try {
      process.kill(oldSupervisor.pid, 0)
      supervisorAlive = true
    } catch (error) {
      supervisorAlive = error?.code === 'EPERM'
    }
    equal(supervisorAlive, false, 'old supervisor stopped')
    const newLock = JSON.parse(readFileSync(join(newDataDir, 'serve.lock'), 'utf8'))
    assert(newLock.pid !== oldLock.pid, 'new instance owns the new data dir lock')
    const status = runService(['status', '--env-file', envPath], env)
    assert(status.stdout.includes('supervisor'), `supervision kept: ${status.stdout}`)
    const oldStop = runService(['stop', '--env-file', envPath], env, { DSH_WFXM_DATA_DIR: dataDir })
    assert(oldStop.stdout.includes('not running'), `old data dir has no instance: ${oldStop.stdout}`)
    runService(['stop', '--env-file', envPath], env)
  })

  check('migrate builds yaml from serve.env, refuses overwrite, supports --force', () => {
    const dir = temp('migrate')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const envPath = join(dir, 'serve.env')
    writeFileSync(envPath, [
      'DSH_WFXM_DATA_DIR=/srv/wfxm/data',
      'DSH_WFXM_CHANNEL=feishu',
      'DSH_WFXM_FEISHU_APP_ID=cli_test123456',
      'MINIMAX_IMAGE_MODEL=image-01-live',
      'MINIMAX_BASE_URL=https://api.minimaxi.com',
      'DSH_WFXM_ASR_BASE_URL=https://asr.example/v1',
      'DSH_WFXM_ASR_API_KEY_FILE=/etc/wfxm/asr.key',
      '',
    ].join('\n'), { mode: 0o600 })
    const yamlPath = join(dir, 'wfxm.yaml')
    const env = cleanEnv(home)
    const dry = run(['migrate', '--from-env', envPath, '--out', '-', '--dry-run'], env)
    equal(dry.status, 0, `dry-run exit: ${dry.stderr}`)
    assert(dry.stdout.includes('appId: cli_test123456'), 'appId in yaml')
    assert(dry.stdout.includes('imageModel: image-01-live'), 'media model in yaml')
    assert(dry.stdout.includes('apiKeyFile: /etc/wfxm/asr.key'), 'speech file in yaml')
    assert(!existsSync(yamlPath), 'dry-run writes nothing')

    const first = run(['migrate', '--from-env', envPath, '--out', yamlPath], env)
    equal(first.status, 0, `migrate exit: ${first.stderr}`)
    equal(statSync(yamlPath).mode & 0o777, 0o600, 'yaml mode')
    const refusal = run(['migrate', '--from-env', envPath, '--out', yamlPath], env)
    equal(refusal.status, 1, 'refuses overwrite')
    const forced = run(['migrate', '--from-env', envPath, '--out', yamlPath, '--force'], env)
    equal(forced.status, 0, `force exit: ${forced.stderr}`)
    assert(readdirSync(dir).some((name) => name.startsWith('wfxm.yaml.bak-')), 'backup created')
  })

  check('show --json masks appId; validate --json exits 1 with fields; bad command exits 2', () => {
    const dir = temp('cli')
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const good = writeYaml(dir, [
      'schemaVersion: 1',
      'runtime: { channel: loopback }',
      'feishu: { appId: cli_abcdef123456 }',
      'models: { frontdesk: { provider: p, model: m } }',
    ].join('\n'))
    const env = cleanEnv(home)
    const show = run(['show', '--json', '--file', good], env)
    equal(show.status, 0, `show exit: ${show.stderr}`)
    const report = JSON.parse(show.stdout)
    equal(report.exists, true, 'exists')
    assert(report.config.feishu.appId.includes('…'), 'appId masked')
    assert(!report.config.feishu.appId.includes('abcdef123456'), 'raw appId hidden')
    equal(report.roles.taskInherited, true, 'task inheritance')

    const badDir = temp('bad')
    const bad = writeYaml(badDir, 'schemaVersion: 1\nruntime: { channel: nope }\n')
    const invalid = run(['validate', '--json', '--file', bad], cleanEnv(join(badDir, 'home')))
    equal(invalid.status, 1, 'validate exit 1')
    const problems = JSON.parse(invalid.stdout)
    equal(problems.ok, false, 'not ok')
    assert(problems.errors.some((error) => error.field === 'runtime.channel'), 'field-level error')

    const unknown = run(['nope'], env)
    equal(unknown.status, 2, 'unknown command exit 2')
  })

  console.log(`\n${passed} passed · ${failed} failed`)
} finally {
  for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1
