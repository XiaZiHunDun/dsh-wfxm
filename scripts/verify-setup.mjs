#!/usr/bin/env node
/**
 * `wfxm setup` staged-install tests (docs/31 S3).
 *
 * Everything runs against a temporary HOME, DSH_HOME and a stub dsh, so no
 * model is called, no Feishu connection is opened and the owner's real config
 * is never touched. The stub only answers `--version` and `--dump-config`, which
 * is enough for profile wiring and model-role detection.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CREDENTIALS_BLOCK_BEGIN,
  applyCredentialsBlock,
  applyModelBlock,
  readModelBlock,
} from './lib/profile-patch.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const setupScript = join(root, 'scripts', 'setup.mjs')
const temps = []
let passed = 0
let failed = 0
let skipped = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-setup-${label}-`))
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
    const result = fn()
    if (result && typeof result.then === 'function') throw new Error('async checks are not supported')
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
  // The doctor now resolves the configured provider against credential refs.
  // A dummy ref exercises that path without calling a model.
  writeFileSync(join(dshHome, '.credentials.yaml'),
    'version: 1\nrefs:\n  DEEPSEEK_API_KEY: setup-smoke-dummy\n', { mode: 0o600 })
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
    envFile: join(home, '.config', 'dsh-wfxm', 'serve.env'),
    yamlFile: join(home, '.config', 'dsh-wfxm', 'wfxm.yaml'),
    answers: join(dir, 'answers.json'),
    secret: 'setup-secret-value-not-for-output',
  }
}

function writeAnswers(fixture, { feishu = true } = {}) {
  const secretFile = join(fixture.dir, 'feishu.secret')
  const mediaFile = join(fixture.dir, 'media.key')
  writeFileSync(secretFile, `${fixture.secret}\n`)
  writeFileSync(mediaFile, 'media-key-value\n')
  const answers = {
    models: {
      frontdesk: { provider: 'deepseek-official', model: 'deepseek-chat' },
      task: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    },
    media: { apiKeyFile: mediaFile },
    ...(feishu ? { feishu: { appId: 'cli_verify12345', appSecretFile: secretFile } } : {}),
  }
  writeFileSync(fixture.answers, JSON.stringify(answers, null, 2))
  return answers
}

function run(fixture, args) {
  return spawnSync(process.execPath, [setupScript, '--home', fixture.home, ...args], {
    cwd: root,
    env: fixture.env,
    encoding: 'utf8',
    timeout: 300_000,
  })
}

function parse(result) {
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`invalid JSON (exit ${result.status}): ${result.stdout}\n${result.stderr}`)
  }
}

function stage(report, name) {
  const found = report.stages.find((item) => item.name === name)
  if (!found) throw new Error(`stage ${name} missing: ${report.stages.map((item) => item.name)}`)
  return found
}

try {
  check('managed block replaces in place and preserves user entries', () => {
    const empty = '# profile layer\n[]\n'
    const first = applyModelBlock(empty, { provider: 'deepseek-official', model: 'deepseek-chat' })
    assert(!first.includes('\n[]\n'), 'empty document placeholder is removed')
    assert((first.match(/wfxm managed/g) ?? []).length === 2, 'one begin/end marker pair')
    equal(readModelBlock(first).model, 'deepseek-chat', 'role is readable')

    const withUser = `${first}\n- id: credentials\n  disabled: false\n`
    const second = applyModelBlock(withUser, { provider: 'p', model: 'm2' })
    equal((second.match(/wfxm managed/g) ?? []).length, 2, 'still one begin/end marker pair')
    equal(readModelBlock(second).model, 'm2', 'role is replaced')
    assert(second.includes('- id: credentials\n  disabled: false'), 'hand-written entry survives')
    equal(applyModelBlock(second, { provider: 'p', model: 'm2' }), second, 'idempotent')
  })

  check('dsh-wfxm launcher exposes the operator CLI', () => {
    const launcher = join(root, 'dsh-wfxm')
    assert((statSync(launcher).mode & 0o111) !== 0, 'launcher is executable')
    const result = spawnSync(launcher, ['--help'], { encoding: 'utf8', timeout: 30_000 })
    equal(result.status, 0, `launcher exit: ${result.stderr}`)
    assert(result.stdout.includes('usage: dsh-wfxm'), 'launcher prints the CLI usage')
    assert(result.stdout.includes('stop'), 'stop is documented')
  })

  check('credentials block enables the local store without touching user entries', () => {
    const empty = '# profile layer\n[]\n'
    const first = applyCredentialsBlock(empty)
    assert(first.includes(CREDENTIALS_BLOCK_BEGIN), 'managed marker written')
    assert(first.includes('- id: credentials\n  disabled: false'), 'credentials enabled')
    assert(!first.includes('\n[]\n'), 'empty document placeholder is removed')
    equal(applyCredentialsBlock(first), first, 'idempotent')

    const handwritten = '# profile layer\n- id: credentials\n  disabled: false\n'
    equal(applyCredentialsBlock(handwritten), handwritten, 'hand-written entry is left untouched')
  })

  check('--manifest lists every stage as JSON', () => {
    const fixture = makeFixture('manifest')
    const result = run(fixture, ['--manifest'])
    equal(result.status, 0, `manifest exit: ${result.stderr}`)
    const manifest = parse(result)
    equal(manifest.stages.length, 7, 'seven stages')
    assert(manifest.stages.some((item) => item.name === 'models'), 'models stage listed')
  })

  check('non-interactive empty HOME reaches "pending" and writes no file', () => {
    const fixture = makeFixture('pending')
    const result = run(fixture, ['--non-interactive', '--dry-run', '--json'])
    equal(result.status, 2, `pending exit: ${result.stderr}`)
    const report = parse(result)
    equal(report.exitCode, 2, 'exit code recorded')
    equal(stage(report, 'feishu').status, 'pending', 'feishu needs input')
    assert(report.next.some((command) => command.includes('setup-feishu')), 'next command names setup-feishu')
    assert(!existsSync(fixture.yamlFile), 'dry-run creates no wfxm.yaml')
    assert(!existsSync(fixture.envFile), 'dry-run creates no serve.env')

    // The human-readable run must print the hint as one command, not one
    // character per line (a plain string iterated with for…of).
    const text = run(fixture, ['--non-interactive', '--dry-run'])
    assert(text.stdout.includes(`→ ${join(root, 'dsh-wfxm')} setup-feishu`), 'next hint is a single, absolute command')
    assert(!/^ {6}→ .$/m.test(text.stdout), 'no per-character hint lines')
  })

  check('--env-file alone targets the config dir it lives in', () => {
    // Every printed next command carries `--env-file` but no `--config`, so a
    // custom install must be found from the env file's own directory.
    const fixture = makeFixture('envfile-dir')
    const cfg = join(fixture.dir, 'custom-cfg')
    mkdirSync(cfg, { recursive: true })
    const envFile = join(cfg, 'serve.env')
    writeFileSync(envFile, '# empty\n')
    const result = spawnSync(process.execPath,
      [setupScript, '--env-file', envFile, '--stage', 'dirs', '--dry-run'],
      { cwd: root, env: fixture.env, encoding: 'utf8' })
    equal(result.status, 0, `dirs stage: ${result.stderr}`)
    assert(result.stdout.includes(cfg), `config dir derived from --env-file:\n${result.stdout}`)
    assert(!existsSync(fixture.configDir), 'default config dir must stay untouched')
  })

  check('answers file drives dirs/profiles/feishu/models/doctor to completion', () => {
    const fixture = makeFixture('full')
    const answers = writeAnswers(fixture)
    const result = run(fixture, ['--non-interactive', '--answers', fixture.answers, '--json'])
    equal(result.status, 0, `full run: ${result.stdout}\n${result.stderr}`)
    const report = parse(result)
    equal(report.complete, true, 'complete')
    for (const name of ['preflight', 'dirs', 'profiles', 'feishu', 'models', 'doctor']) {
      equal(stage(report, name).status, 'ok', `${name} ok`)
    }
    assert(!result.stdout.includes(fixture.secret), 'secret is not printed')

    equal(statSync(fixture.yamlFile).mode & 0o777, 0o600, 'wfxm.yaml is 0600')
    equal(statSync(fixture.envFile).mode & 0o777, 0o600, 'serve.env is 0600')
    const yaml = readFileSync(fixture.yamlFile, 'utf8')
    assert(yaml.includes('deepseek-chat'), 'front-desk model written')
    assert(yaml.includes('deepseek-reasoner'), 'task model written')
    assert(yaml.includes('apiKeyRef: IMAGE_API_KEY'), 'neutral media ref written')

    const sdk = readFileSync(join(fixture.dshHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
    const headless = readFileSync(join(fixture.dshHome, 'profiles', 'headless', 'cordis.patch.yml'), 'utf8')
    equal(readModelBlock(sdk).model, answers.models.frontdesk.model, 'sdk role')
    equal(readModelBlock(headless).model, answers.models.task.model, 'headless role')
    assert(headless.includes(CREDENTIALS_BLOCK_BEGIN), 'headless local credentials enabled')
    assert(!sdk.includes(CREDENTIALS_BLOCK_BEGIN), 'sdk keeps its shipped credentials setting')
    assert(existsSync(join(fixture.configDir, 'credentials', 'feishu.json')), 'Feishu bot written')
    const refs = readFileSync(join(fixture.configDir, 'credentials', 'credentials.yaml'), 'utf8')
    assert(refs.includes('IMAGE_API_KEY'), 'media ref stored')
    assert(!result.stdout.includes('media-key-value'), 'media key not printed')
  })

  check('media answers select the provider, defaults and neutral ref', () => {
    const fixture = makeFixture('media-openai')
    const answers = writeAnswers(fixture)
    answers.media = { provider: 'openai', imageModel: 'gpt-image-1', understandModel: 'gpt-4.1-mini' }
    writeFileSync(fixture.answers, JSON.stringify(answers, null, 2))
    const result = run(fixture, ['--non-interactive', '--answers', fixture.answers, '--json'])
    equal(result.status, 0, `openai media run: ${result.stdout}\n${result.stderr}`)
    const yaml = readFileSync(fixture.yamlFile, 'utf8')
    assert(yaml.includes('provider: openai'), 'provider written')
    assert(yaml.includes('api.openai.com'), 'provider default base URL written')
    assert(yaml.includes('imageModel: gpt-image-1'), 'image model written')
    assert(yaml.includes('apiKeyRef: IMAGE_API_KEY'), 'neutral ref written')
  })

  check('second run is idempotent (one managed block, same bytes)', () => {
    const fixture = makeFixture('repeat')
    writeAnswers(fixture)
    equal(run(fixture, ['--non-interactive', '--answers', fixture.answers, '--json']).status, 0, 'first run')
    const file = join(fixture.dshHome, 'profiles', 'headless', 'cordis.patch.yml')
    const before = readFileSync(file, 'utf8')
    const second = run(fixture, ['--non-interactive', '--answers', fixture.answers, '--json'])
    equal(second.status, 0, `second run: ${second.stderr}`)
    equal(readFileSync(file, 'utf8'), before, 'profile patch unchanged')
    const text = readFileSync(file, 'utf8')
    equal((text.match(/wfxm managed: agent-default-model/g) ?? []).length, 2, 'one model block')
    equal((text.match(/wfxm managed: local credentials/g) ?? []).length, 2, 'one credentials block')
    equal(stage(parse(second), 'feishu').status, 'skipped', 'configured Feishu skipped')
  })

  check('models stage validates before Feishu without failing', () => {
    const fixture = makeFixture('models-only')
    writeAnswers(fixture, { feishu: false })
    equal(run(fixture, ['--stage', 'dirs', '--non-interactive', '--json']).status, 0, 'dirs')
    const result = run(fixture, [
      '--stage', 'models', '--non-interactive', '--answers', fixture.answers, '--json',
    ])
    equal(result.status, 0, `models-only: ${result.stdout}\n${result.stderr}`)
    const report = parse(result)
    equal(stage(report, 'models').status, 'ok', 'models ok')
    assert(readFileSync(fixture.yamlFile, 'utf8').includes('deepseek-chat'), 'model written')
    assert(!readFileSync(fixture.yamlFile, 'utf8').includes('cli_'), 'Feishu untouched')
  })

  check('a bare dsh command is pinned to the resolved absolute path', () => {
    const fixture = makeFixture('pin-dsh')
    writeAnswers(fixture)
    fixture.env.DSH_WFXM_DSH_BIN = 'dsh'
    fixture.env.PATH = `${dirname(fixture.dsh)}:${fixture.env.PATH ?? ''}`
    const result = run(fixture, ['--non-interactive', '--answers', fixture.answers, '--json'])
    equal(result.status, 0, `pinned run: ${result.stdout}\n${result.stderr}`)
    const envText = readFileSync(fixture.envFile, 'utf8')
    assert(envText.includes(`DSH_WFXM_DSH_BIN=${fixture.dsh}`), `serve.env pins ${fixture.dsh}`)
  })
  check('install-cli links the launcher and refuses to clobber', () => {
    const bin = join(temp('cli'), 'bin')
    const installer = join(root, 'scripts', 'install-cli.mjs')
    const install = (...args) => spawnSync(process.execPath, [installer, ...args], {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
      timeout: 30_000,
    })

    const first = install('--dir', bin, '--json')
    equal(first.status, 0, `install: ${first.stderr}`)
    const target = join(bin, 'dsh-wfxm')
    const report = JSON.parse(first.stdout)
    equal(report.target, target, 'target path')
    equal(readlinkSync(target), join(root, 'dsh-wfxm'), 'links this checkout')

    const linked = spawnSync(target, ['--help'], { encoding: 'utf8', timeout: 30_000, env: process.env })
    equal(linked.status, 0, `symlinked launcher: ${linked.stderr}`)
    assert(linked.stdout.includes('usage: dsh-wfxm'), 'symlink resolution finds scripts/wfxm.mjs')

    const again = install('--dir', bin, '--json')
    equal(again.status, 0, `idempotent: ${again.stderr}`)
    equal(JSON.parse(again.stdout).replaced, false, 'existing link is kept')

    unlinkSync(target)
    writeFileSync(target, '#!/bin/sh\nexit 7\n', { mode: 0o755 })
    const refused = install('--dir', bin)
    equal(refused.status, 1, 'foreign file is not overwritten')
    assert(refused.stderr.includes('--force'), 'suggests --force')
    const forced = install('--dir', bin, '--force', '--json')
    equal(forced.status, 0, `force: ${forced.stderr}`)
    equal(JSON.parse(forced.stdout).replaced, true, 'replaced flag recorded')
    assert(lstatSync(target).isSymbolicLink(), 'target is a symlink again')
  })

  check('install-cli keeps release layouts on the current symlink', () => {
    const dir = temp('cli-release')
    const release = join(dir, 'releases', 'v1')
    mkdirSync(join(release, 'scripts'), { recursive: true })
    copyFileSync(join(root, 'dsh-wfxm'), join(release, 'dsh-wfxm'))
    chmodSync(join(release, 'dsh-wfxm'), 0o755)
    copyFileSync(join(root, 'scripts', 'install-cli.mjs'), join(release, 'scripts', 'install-cli.mjs'))
    symlinkSync(release, join(dir, 'current'))
    const bin = join(dir, 'bin')
    const result = spawnSync(process.execPath, [
      join(release, 'scripts', 'install-cli.mjs'), '--dir', bin, '--json',
    ], { cwd: release, env: process.env, encoding: 'utf8', timeout: 30_000 })
    equal(result.status, 0, `release install: ${result.stderr}`)
    equal(readlinkSync(join(bin, 'dsh-wfxm')), join(dir, 'current', 'dsh-wfxm'),
      'upgrades move current, not the release path')
  })

  check('interactive prompts keep pre-buffered lines and stop at EOF instead of hanging', () => {
    const probe = spawnSync('script', ['--version'], { encoding: 'utf8' })
    if (process.platform !== 'linux' || probe.status !== 0 || !/util-linux/i.test(probe.stdout)) {
      skipped += 1
      console.log('SKIP  no util-linux script(1) for a pty test')
      return
    }
    const fixture = makeFixture('eof')
    const prompts = [
      '前台/管家模型 provider',
      'DeepSeek 官方（deepseek-official）',
      '其他 / 自定义 provider',
      '前台/管家模型 model',
      '手动输入模型名',
      '任务模型与前台相同？',
      '任务模型 provider',
      '任务模型 model',
    ]
    const invoke = (lines, label, expected) => {
      const command = [
        'env',
        `HOME=${fixture.home}`,
        process.execPath,
        setupScript,
        '--home', fixture.home,
        '--config', join(fixture.dir, 'cfg'),
        '--data', join(fixture.dir, 'data'),
        '--dsh-home', fixture.dshHome,
        '--dry-run',
      ].join(' ')
      const result = spawnSync('script', ['-qec', command, '/dev/null'], {
        cwd: root,
        env: fixture.env,
        input: lines,
        encoding: 'utf8',
        timeout: 120_000,
      })
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
      assert(result.status !== 13, `${label}: exit 13 (unsettled await)\n${output}`)
      assert(!output.includes('unsettled top-level await'), `${label}: await left unsettled`)
      for (const prompt of expected) assert(output.includes(prompt), `${label}: missing prompt ${prompt}`)
      assert(output.includes('models'), `${label}: models stage not reached`)
      return output
    }
    // Pasting several answers at once used to lose everything after the first
    // line: each question built a fresh readline interface, so the rest stayed
    // buffered in the closed one.
    invoke([
      'cli_abcdefg', 'deepseek-official', 'deepseek-flash',
      'n', 'deepseek-official', 'deepseek-reasoner', '',
    ].join('\n'), 'pasted', prompts)
    // Pressing Enter on a menu default must still show what it resolved to.
    const echoed = invoke([
      'cli_abcdefg', 'deepseek-official', 'deepseek-flash',
      'n', 'deepseek-official', 'deepseek-reasoner', '',
    ].join('\n'), 'echo', prompts)
    assert(echoed.includes('→ deepseek-reasoner'), 'menu answer is echoed back to the user')
    // A closed pipe / Ctrl-D must fall back to the defaults, not hang. The
    // default answer inherits the task model, so its two prompts are skipped.
    invoke('cli_abcdefg\n', 'early-eof', ['前台/管家模型 provider', '前台/管家模型 model'])
  })
} finally {
  for (const dir of temps) {
    spawnSync('rm', ['-rf', dir])
  }
}

console.log(`\n${passed} passed · ${failed} failed${skipped > 0 ? ` · ${skipped} skipped` : ''}`)
if (failed > 0) process.exit(1)
