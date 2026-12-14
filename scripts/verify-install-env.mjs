#!/usr/bin/env node
/**
 * One-command install tests (docs/31 §4.4): `install.sh` + `scripts/install.mjs`.
 *
 * Everything runs against a temporary HOME, DSH_HOME and a stub dsh, so no
 * model is called and no Feishu connection is opened. The checks cover the
 * user-visible contract: one env file is the only config entry, the second run
 * is idempotent, nothing is printed that should stay secret, and a missing or
 * half-filled env file stops with exit code 2 instead of guessing.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readModelBlock } from './lib/profile-patch.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const installScript = join(root, 'scripts', 'install.mjs')
const template = join(root, 'deploy', 'wfxm.env.example')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-install-${label}-`))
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

function stubDsh(binDir) {
  const stub = join(binDir, 'dsh')
  writeFileSync(stub, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi',
    'case "$*" in',
    '  *--dump-config*)',
    "    cat <<'YAML'",
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    'YAML',
    '    exit 0;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(stub, 0o755)
  return stub
}

function seedProfiles(dshHome) {
  for (const name of ['sdk', 'headless']) {
    const dir = join(dshHome, 'profiles', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      name: `dsh-profile-${name}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }, null, 2)}\n`)
  }
}

function makeFixture(label) {
  const dir = temp(label)
  const home = join(dir, 'home')
  const dshHome = join(home, '.dsh')
  const bin = join(dir, 'bin')
  mkdirSync(home, { recursive: true })
  mkdirSync(bin, { recursive: true })
  const dsh = stubDsh(bin)
  seedProfiles(dshHome)
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_') || key.startsWith('MINIMAX_') || key.startsWith('GITHUB_')) delete env[key]
  }
  delete env.LD_LIBRARY_PATH
  Object.assign(env, {
    HOME: home,
    DSH_HOME: dshHome,
    DSH_WFXM_DSH_BIN: dsh,
  })
  return {
    dir,
    home,
    dshHome,
    dsh,
    env,
    configDir: join(home, '.config', 'dsh-wfxm'),
    deployEnv: join(home, '.config', 'dsh-wfxm', 'deploy.env'),
    serveEnv: join(home, '.config', 'dsh-wfxm', 'serve.env'),
    yamlFile: join(home, '.config', 'dsh-wfxm', 'wfxm.yaml'),
    secret: 'install-secret-value-not-for-output',
    modelKey: 'install-model-key-not-for-output',
    mediaKey: 'install-media-key-not-for-output',
  }
}

function deployEnvText(fixture, overrides = {}) {
  const values = {
    DSH_WFXM_FEISHU_APP_ID: 'cli_install12345',
    DSH_WFXM_FEISHU_SECRET: fixture.secret,
    DSH_WFXM_FEISHU_DOMAIN: 'feishu',
    DSH_WFXM_MODEL_PROVIDER: 'deepseek-official',
    DSH_WFXM_MODEL: 'deepseek-chat',
    DSH_WFXM_TASK_PROVIDER: 'deepseek-official',
    DSH_WFXM_TASK_MODEL: 'deepseek-reasoner',
    DSH_WFXM_MODEL_API_KEY: fixture.modelKey,
    DSH_WFXM_MODEL_API_KEY_REF: 'DEEPSEEK_API_KEY',
    DSH_WFXM_IMAGE_API_KEY: fixture.mediaKey,
    ...overrides,
  }
  return `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')}\n`
}

function writeDeployEnv(fixture, overrides = {}) {
  mkdirSync(fixture.configDir, { recursive: true, mode: 0o700 })
  writeFileSync(fixture.deployEnv, deployEnvText(fixture, overrides), { mode: 0o600 })
}

function run(fixture, args, { script = installScript } = {}) {
  return spawnSync(process.execPath, [script, '--home', fixture.home, ...args], {
    cwd: root,
    env: { ...fixture.env, DSH_WFXM_NODE_BIN: process.execPath },
    encoding: 'utf8',
    timeout: 300_000,
  })
}

function parse(result) {
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`invalid JSON (exit ${result.status}): ${result.stdout}\n${result.stderr}`)
  }
}

function step(report, id) {
  const found = report.steps.find((item) => item.id === id)
  if (!found) throw new Error(`step ${id} missing: ${report.steps.map((item) => item.id)}`)
  return found
}

try {
  check('env template documents the four groups with neutral names', () => {
    assert(existsSync(template), 'deploy/wfxm.env.example exists')
    const text = readFileSync(template, 'utf8')
    for (const key of [
      'DSH_WFXM_FEISHU_APP_ID', 'DSH_WFXM_FEISHU_SECRET',
      'DSH_WFXM_MODEL_PROVIDER', 'DSH_WFXM_MODEL',
      'DSH_WFXM_TASK_PROVIDER', 'DSH_WFXM_IMAGE_PROVIDER',
      'DSH_WFXM_IMAGE_API_KEY', 'DSH_WFXM_IMAGE_BASE_URL',
    ]) {
      assert(text.includes(key), `template documents ${key}`)
    }
    for (const legacy of ['MINIMAX_API_KEY', 'MINIMAX_IMAGE_MODEL', 'FEISHU_APP_SECRET', 'DSH_WFXM_FRONTDESK_']) {
      assert(!text.split('\n').some((line) => line.startsWith(`${legacy}=`)), `template no longer ships ${legacy}`)
    }
    for (const provider of ['deepseek-official', 'openai', 'anthropic', 'google', 'openrouter']) {
      assert(text.includes(provider), `template lists provider ${provider}`)
    }
    assert(text.includes('minimax'), 'template lists the image providers')
    assert(text.includes('DSH_WFXM_MODEL_API_KEY_REF'), 'template explains the credential ref')
  })

  check('install.sh finds Node itself and needs no export/unset', () => {
    const launcher = join(root, 'install.sh')
    assert((statSync(launcher).mode & 0o111) !== 0, 'install.sh is executable')
    const text = readFileSync(launcher, 'utf8')
    assert(text.includes('unset LD_LIBRARY_PATH'), 'the wrapper clears LD_LIBRARY_PATH')
    assert(text.includes('DSH_WFXM_NODE_BIN'), 'the wrapper explains the Node override')
    const result = spawnSync('sh', [launcher, '--help'], {
      cwd: root,
      env: { ...process.env, DSH_WFXM_NODE_BIN: process.execPath },
      encoding: 'utf8',
      timeout: 30_000,
    })
    equal(result.status, 0, `install.sh --help: ${result.stderr}`)
    assert(result.stdout.includes('--env-file'), 'help documents the env file')
  })

  check('first run creates only deploy.env and exits 2', () => {
    const fixture = makeFixture('first')
    const result = run(fixture, ['--json'])
    equal(result.status, 2, `first run exit: ${result.stdout}${result.stderr}`)
    const report = parse(result)
    equal(step(report, 'config-file').status, 'created', 'template copied')
    equal(statSync(fixture.deployEnv).mode & 0o777, 0o600, 'deploy.env is 0600')
    assert(!existsSync(fixture.serveEnv), 'serve.env is not created before the user fills the file')
    assert(!existsSync(fixture.yamlFile), 'wfxm.yaml is not created before the user fills the file')
    assert(report.next.some((line) => line.includes('deploy.env')), 'next step names the env file')
  })

  check('placeholders stop with exit 2 and name the missing Feishu pair', () => {
    const fixture = makeFixture('placeholder')
    mkdirSync(fixture.configDir, { recursive: true, mode: 0o700 })
    writeFileSync(fixture.deployEnv, readFileSync(template, 'utf8'), { mode: 0o600 })
    const result = run(fixture, ['--json'])
    equal(result.status, 2, `placeholder exit: ${result.stderr}`)
    const report = parse(result)
    const detail = step(report, 'config').detail
    assert(detail.includes('DSH_WFXM_FEISHU_APP_ID'), 'reports the missing app id')
    assert(detail.includes('DSH_WFXM_FEISHU_SECRET'), 'reports the missing app secret')
    assert(!detail.includes('DSH_WFXM_MODEL='), 'the shipped default model needs no edit')
    assert(!existsSync(fixture.serveEnv), 'nothing is written while the file is incomplete')
  })

  check('half-filled task role is rejected before any file is written', () => {
    const fixture = makeFixture('half-task')
    writeDeployEnv(fixture, { DSH_WFXM_TASK_MODEL: '' })
    const result = run(fixture, ['--json'])
    equal(result.status, 2, `half task exit: ${result.stderr}`)
    assert(step(parse(result), 'config').detail.includes('DSH_WFXM_TASK_PROVIDER'), 'names both task keys')
  })

  check('dry-run reports the derived plan and writes nothing', () => {
    const fixture = makeFixture('dry')
    writeDeployEnv(fixture)
    const before = readFileSync(fixture.deployEnv, 'utf8')
    const result = run(fixture, ['--dry-run', '--json'])
    equal(result.status, 0, `dry-run exit: ${result.stdout}${result.stderr}`)
    const report = parse(result)
    equal(report.answers.models.frontdesk.provider, 'deepseek-official', 'front-desk provider planned')
    equal(report.answers.models.task.model, 'deepseek-reasoner', 'task model planned')
    assert(report.answers.media !== undefined, 'media planned when a key is present')
    equal(readFileSync(fixture.deployEnv, 'utf8'), before, 'env file untouched')
    assert(!existsSync(fixture.serveEnv), 'no serve.env in dry-run')
    assert(!existsSync(fixture.yamlFile), 'no wfxm.yaml in dry-run')
    assert(!result.stdout.includes(fixture.secret), 'the Feishu secret is never printed')
    assert(!result.stdout.includes(fixture.modelKey), 'the model key is never printed')
  })

  check('a complete env file installs without start and stays idempotent', () => {
    const fixture = makeFixture('full')
    writeDeployEnv(fixture)
    const first = run(fixture, ['--no-start', '--json'])
    equal(first.status, 0, `install: ${first.stdout}${first.stderr}`)
    const report = parse(first)
    equal(step(report, 'setup').status, 'ok', 'setup stage ok')
    equal(step(report, 'service').status, 'skip', 'service skipped with --no-start')
    assert(!`${first.stdout}${first.stderr}`.includes(fixture.secret), 'secret is not printed')

    equal(statSync(fixture.serveEnv).mode & 0o777, 0o600, 'serve.env is 0600')
    const serveEnv = readFileSync(fixture.serveEnv, 'utf8')
    equal(
      serveEnv.includes(`DSH_WFXM_DATA_DIR=${join(fixture.home, '.local', 'share', 'dsh-wfxm', 'data')}`),
      true,
      'installed data dir is under HOME, not the source checkout',
    )
    assert(!serveEnv.includes('DSH_WFXM_ASR_MODEL'), 'speech stays off unless both ASR keys are set')
    const yaml = readFileSync(fixture.yamlFile, 'utf8')
    assert(yaml.includes('cli_install12345'), 'Feishu app id written')
    assert(yaml.includes('deepseek-chat'), 'front-desk model written')
    assert(yaml.includes('deepseek-reasoner'), 'task model written')

    const sdk = readFileSync(join(fixture.dshHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
    const headless = readFileSync(join(fixture.dshHome, 'profiles', 'headless', 'cordis.patch.yml'), 'utf8')
    equal(readModelBlock(sdk).model, 'deepseek-chat', 'front desk runs on sdk')
    equal(readModelBlock(headless).model, 'deepseek-reasoner', 'tasks run on headless')

    const refs = readFileSync(join(fixture.configDir, 'credentials', 'credentials.yaml'), 'utf8')
    assert(refs.includes('FEISHU_APP_SECRET'), 'Feishu secret stored in refs')
    assert(refs.includes('IMAGE_API_KEY'), 'media key stored in refs')
    const dshRefs = readFileSync(join(fixture.dshHome, '.credentials.yaml'), 'utf8')
    assert(dshRefs.includes('DEEPSEEK_API_KEY'), 'model key written to the dsh credential store')
    assert(!existsSync(join(fixture.configDir, 'deploy.answers.json')), 'answers temp file removed')

    const before = readFileSync(fixture.deployEnv, 'utf8')
    const second = run(fixture, ['--no-start', '--json'])
    equal(second.status, 0, `second install: ${second.stdout}${second.stderr}`)
    equal(readFileSync(fixture.deployEnv, 'utf8'), before, 'env file is never rewritten')
    equal((headless.match(/wfxm managed: agent-default-model/g) ?? []).length, 2, 'one managed block')
  })

  check('re-install after editing deploy.env applies the new roles', () => {
    const fixture = makeFixture('edit')
    writeDeployEnv(fixture)
    equal(run(fixture, ['--no-start', '--json']).status, 0, 'first install')
    writeDeployEnv(fixture, { DSH_WFXM_MODEL: 'deepseek-v4-pro' })
    const second = run(fixture, ['--no-start', '--json'])
    equal(second.status, 0, `re-install: ${second.stdout}${second.stderr}`)
    const sdk = readFileSync(join(fixture.dshHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
    equal(readModelBlock(sdk).model, 'deepseek-v4-pro', 'new front-desk model applied')
  })

  check('rotating the App Secret in deploy.env updates the stored ref', () => {
    const fixture = makeFixture('rotate')
    writeDeployEnv(fixture)
    equal(run(fixture, ['--no-start', '--json']).status, 0, 'first install')
    writeDeployEnv(fixture, { DSH_WFXM_FEISHU_SECRET: 'rotated-secret-value' })
    const second = run(fixture, ['--no-start', '--json'])
    equal(second.status, 0, `rotate: ${second.stdout}${second.stderr}`)
    const refs = readFileSync(join(fixture.configDir, 'credentials', 'credentials.yaml'), 'utf8')
    assert(refs.includes('rotated-secret-value'), 'new secret written')
    assert(!refs.includes(fixture.secret), 'old secret replaced')
    assert(!`${second.stdout}${second.stderr}`.includes('rotated-secret-value'), 'secret is not printed')
  })

  check('an unknown provider needs an explicit credential ref', () => {
    const fixture = makeFixture('ref')
    writeDeployEnv(fixture, {
      DSH_WFXM_MODEL_PROVIDER: 'google',
      DSH_WFXM_MODEL_API_KEY_REF: '',
    })
    const result = run(fixture, ['--json'])
    equal(result.status, 2, `unknown ref exit: ${result.stderr}`)
    assert(step(parse(result), 'config').detail.includes('DSH_WFXM_MODEL_API_KEY_REF'),
      'asks for the explicit ref name')
  })
  check('image provider is selectable and written to wfxm.yaml', () => {
    const fixture = makeFixture('image-provider')
    writeDeployEnv(fixture, {
      DSH_WFXM_IMAGE_PROVIDER: 'openai',
      DSH_WFXM_IMAGE_MODEL: 'gpt-image-1',
      DSH_WFXM_IMAGE_UNDERSTAND_MODEL: 'gpt-4.1-mini',
    })
    const result = run(fixture, ['--no-start', '--json'])
    equal(result.status, 0, `install: ${result.stdout}${result.stderr}`)
    const yaml = readFileSync(fixture.yamlFile, 'utf8')
    assert(yaml.includes('provider: openai'), 'image provider written')
    assert(yaml.includes('imageModel: gpt-image-1'), 'image model written')
    assert(yaml.includes('understandModel: gpt-4.1-mini'), 'vision model written')
    assert(yaml.includes('apiKeyRef: IMAGE_API_KEY'), 'neutral credentials ref written')
    const refs = readFileSync(join(fixture.configDir, 'credentials', 'credentials.yaml'), 'utf8')
    assert(refs.includes('IMAGE_API_KEY'), 'image key stored under the neutral ref')
  })

  check('legacy env names still install and are reported as deprecated', () => {
    const fixture = makeFixture('legacy')
    writeDeployEnv(fixture, {
      DSH_WFXM_FEISHU_SECRET: '',
      FEISHU_APP_SECRET: fixture.secret,
      DSH_WFXM_MODEL_PROVIDER: '',
      DSH_WFXM_FRONTDESK_PROVIDER: 'deepseek-official',
      DSH_WFXM_MODEL: '',
      DSH_WFXM_FRONTDESK_MODEL: 'deepseek-chat',
      DSH_WFXM_IMAGE_API_KEY: '',
      MINIMAX_API_KEY: fixture.mediaKey,
    })
    const result = run(fixture, ['--no-start', '--json'])
    equal(result.status, 0, `legacy install: ${result.stdout}${result.stderr}`)
    const report = parse(result)
    const aliases = report.deprecated.map((item) => item.key)
    for (const key of ['FEISHU_APP_SECRET', 'DSH_WFXM_FRONTDESK_PROVIDER', 'DSH_WFXM_FRONTDESK_MODEL', 'MINIMAX_API_KEY']) {
      assert(aliases.includes(key), `${key} reported as deprecated`)
    }
    const yaml = readFileSync(fixture.yamlFile, 'utf8')
    assert(yaml.includes('provider: minimax'), 'legacy image defaults to the minimax shape')
    const sdk = readFileSync(join(fixture.dshHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
    equal(readModelBlock(sdk).model, 'deepseek-chat', 'legacy front-desk model applied')
    assert(!`${result.stdout}${result.stderr}`.includes(fixture.secret), 'secret is not printed')
  })
} finally {
  for (const dir of temps) {
    try {
      spawnSync('rm', ['-rf', dir], { timeout: 30_000 })
    } catch {
      // A leftover temp dir does not affect the result.
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
