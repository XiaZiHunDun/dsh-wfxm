#!/usr/bin/env node
/**
 * First-install / doctor checks (docs/30 P0).
 *
 * These tests never use the owner's HOME, database, credentials or real Feishu
 * account. Temporary fixtures and a dsh stub exercise the installer boundary.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureWorkspaceLinks } from './lib/packages.mjs'
import { defaultDataDir, defaultBackupDir, userConfigDir } from './lib/paths.mjs'
import { parseServeConfig } from './lib/startup.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const doctor = join(root, 'scripts', 'doctor.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-doctor-${label}-`))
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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${expected}, got ${actual}`)
}

function makeWorkspace(label) {
  const dir = temp(label)
  mkdirSync(join(dir, 'plugins', 'alpha'), { recursive: true })
  mkdirSync(join(dir, 'plugins', 'beta'), { recursive: true })
  writeFileSync(join(dir, 'plugins', 'alpha', 'package.json'), JSON.stringify({
    name: '@dsh-wfxm/alpha',
    dependencies: { '@dsh-wfxm/beta': 'workspace:*' },
  }))
  writeFileSync(join(dir, 'plugins', 'beta', 'package.json'), JSON.stringify({
    name: '@dsh-wfxm/beta',
  }))
  for (const name of ['alpha', 'beta']) {
    writeFileSync(join(dir, 'plugins', name, 'tsconfig.json'), '{}')
  }
  return dir
}

function runDoctor(args, env = {}) {
  return spawnSync(process.execPath, [doctor, ...args], {
    cwd: root,
    env: { ...process.env, ...env, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 120_000,
  })
}

function fixtureRoot(label) {
  const dir = temp(label)
  for (const path of ['scripts', 'config', 'plugins/host/lib', 'plugins/gateway/lib', 'plugins/tasks/lib',
    'plugins/feishu/lib', 'plugins/orchestrator/lib']) {
    mkdirSync(join(dir, path), { recursive: true })
  }
  // L4-D4: 一个健康部署必须有治理策略文件，否则 doctor 会（正确地）报 FAIL。
  writeFileSync(join(dir, 'config', 'policy.yaml'), 'version: 1\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture' }))
  writeFileSync(join(dir, 'scripts', 'serve.mjs'), '')
  writeFileSync(join(dir, 'scripts', 'build.mjs'), '')
  for (const name of ['host', 'gateway', 'tasks', 'feishu', 'orchestrator']) {
    writeFileSync(join(dir, 'plugins', name, 'lib', 'index.js'), 'export {}\n')
    writeFileSync(join(dir, 'plugins', name, 'package.json'), JSON.stringify({ name: `@dsh-wfxm/${name}` }))
    writeFileSync(join(dir, 'plugins', name, 'tsconfig.json'), '{}')
  }
  return dir
}

const dshStub = join(temp('bin'), 'dsh')
mkdirSync(dirname(dshStub), { recursive: true })
writeFileSync(dshStub, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi
exit 0
`)
chmodSync(dshStub, 0o755)

try {
  check('source checkout defaults to isolated .wfxm/serve, not /var/lib', () => {
    const data = defaultDataDir({ release: false, repoRoot: '/tmp/example-checkout', env: {} })
    equal(data, '/tmp/example-checkout/.wfxm/serve', 'source data dir')
    const parsed = parseServeConfig({}, { root: '/tmp/example-checkout' })
    equal(parsed.dataDir, data, 'parseServeConfig data dir')
  })

  check('release and XDG paths follow the invoking user; explicit env still wins', () => {
    const home = temp('home')
    const env = { HOME: home, XDG_DATA_HOME: join(home, 'xdg-data'), XDG_CONFIG_HOME: join(home, 'xdg-config') }
    equal(defaultDataDir({ release: true, repoRoot: '/opt/dsh-wfxm/current', env }),
      join(home, 'xdg-data', 'dsh-wfxm', 'data'), 'release data')
    equal(defaultBackupDir({ release: true, repoRoot: '/opt/dsh-wfxm/current', env }),
      join(home, 'xdg-data', 'dsh-wfxm', 'backups'), 'backup dir')
    equal(userConfigDir(env), join(home, 'xdg-config', 'dsh-wfxm'), 'config dir')
    equal(defaultDataDir({ release: true, repoRoot: '/opt/x', env: { ...env, DSH_WFXM_DATA_DIR: '/srv/wfxm' } }),
      '/srv/wfxm', 'explicit data dir')
  })

  check('workspace links: missing → created → idempotent', () => {
    const dir = makeWorkspace('links-create')
    const first = ensureWorkspaceLinks(dir)
    equal(first.filter((link) => link.state === 'created').length, 2, 'created count')
    assert(existsSync(join(dir, 'node_modules', '@dsh-wfxm', 'alpha')), 'alpha link exists')
    const second = ensureWorkspaceLinks(dir)
    assert(second.every((link) => link.state === 'ok'), 'second run is idempotent')
  })

  check('workspace links: dry-run does not write', () => {
    const dir = makeWorkspace('links-dry')
    const result = ensureWorkspaceLinks(dir, { dryRun: true })
    equal(result.length, 2, 'dry-run packages')
    assert(!existsSync(join(dir, 'node_modules')), 'node_modules must not be created')
  })

  check('workspace links: broken link is repaired', () => {
    const dir = makeWorkspace('links-broken')
    const scope = join(dir, 'node_modules', '@dsh-wfxm')
    mkdirSync(scope, { recursive: true })
    symlinkSync(join(dir, 'moved-away'), join(scope, 'alpha'), 'dir')
    const result = ensureWorkspaceLinks(dir)
    assert(result.find((link) => link.name === '@dsh-wfxm/alpha')?.state === 'created', 'broken link recreated')
  })

  check('workspace links: foreign real directory is refused', () => {
    const dir = makeWorkspace('links-foreign')
    const foreign = join(dir, 'node_modules', '@dsh-wfxm', 'alpha')
    mkdirSync(foreign, { recursive: true })
    let threw = false
    try {
      ensureWorkspaceLinks(dir)
    } catch (error) {
      threw = /refusing to replace non-symlink/.test(error.message)
    }
    assert(threw, 'must refuse foreign directory')
    assert(existsSync(join(foreign)), 'foreign directory untouched')
  })

  check('doctor JSON: fresh isolated local smoke reports machine-readable checks', () => {
    const rootFixture = fixtureRoot('doctor-ok')
    const home = temp('doctor-home')
    const data = join(temp('doctor-data'), 'data')
    const result = runDoctor([
      '--root', rootFixture,
      '--json',
      '--skip-startup-check',
    ], {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DATA_DIR: data,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
      PATH: `${dirname(dshStub)}:${process.env.PATH ?? ''}`,
    })
    equal(result.status, 0, `doctor exit; stdout=${result.stdout}; stderr=${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.ok, true, 'report ok')
    assert(report.checks.some((item) => item.id === 'dsh' && item.status === 'PASS'), 'dsh pass')
    assert(report.checks.some((item) => item.id === 'feishu' && item.status === 'SKIP'), 'feishu skipped')
    assert(report.checks.some((item) => item.id === 'data-dirs' && item.status === 'WARN'), 'missing dirs warn before --fix')
    assert(report.checks.find((item) => item.id === 'dsh')?.level === 'required', 'dsh is required')
    assert(report.checks.find((item) => item.id === 'vision')?.level === 'optional', 'vision is optional')
    assert(report.checks.find((item) => item.id === 'vision')?.status === 'SKIP', 'missing vision is a skip')
    equal(report.exitCode, 0, 'report exit code')
  })

  check('governance policy: missing file is FAIL and present file is PASS (L4-D4)', () => {
    const rootFixture = fixtureRoot('doctor-policy')
    const home = temp('doctor-policy-home')
    const env = {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DATA_DIR: join(temp('doctor-policy-data'), 'data'),
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
      PATH: `${dirname(dshStub)}:${process.env.PATH ?? ''}`,
    }
    const present = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(present.status, 0, `policy present doctor; ${present.stdout}`)
    const passedReport = JSON.parse(present.stdout)
    const passedCheck = passedReport.checks.find((item) => item.id === 'policy')
    assert(passedCheck?.status === 'PASS', 'policy passes when the file exists')
    assert(passedCheck.level === 'required', 'policy is a required check')

    rmSync(join(rootFixture, 'config', 'policy.yaml'))
    const missing = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(missing.status, 1, `policy missing doctor; ${missing.stdout}`)
    const failedCheck = JSON.parse(missing.stdout).checks.find((item) => item.id === 'policy')
    assert(failedCheck?.status === 'FAIL', 'policy fails when the file is missing')
    assert(failedCheck.remediation.includes('policy.yaml'), 'remediation names the policy file')
  })

  check('doctor --fix creates private data directories and then passes', () => {
    const rootFixture = fixtureRoot('doctor-fix')
    const home = temp('doctor-fix-home')
    const data = join(temp('doctor-fix-data'), 'data')
    const env = {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DATA_DIR: data,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
      PATH: `${dirname(dshStub)}:${process.env.PATH ?? ''}`,
    }
    const first = runDoctor(['--root', rootFixture, '--json', '--fix', '--skip-startup-check'], env)
    equal(first.status, 0, `doctor --fix exit; ${first.stdout}\n${first.stderr}`)
    for (const path of ['workspace', 'snapshots', 'attachments', 'outbox-files', 'media']) {
      assert(existsSync(join(data, path)), `created ${path}`)
    }
    const second = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(second.status, 0, `second doctor; ${second.stdout}`)
    const report = JSON.parse(second.stdout)
    assert(report.checks.find((item) => item.id === 'data-dirs')?.status === 'PASS', 'data dirs pass')
  })

  check('doctor FAILS clearly when dsh is missing', () => {
    const rootFixture = fixtureRoot('doctor-no-dsh')
    const data = temp('doctor-no-dsh-data')
    const result = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], {
      HOME: temp('doctor-no-dsh-home'),
      DSH_WFXM_DATA_DIR: data,
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_DSH_BIN: join(data, 'missing-dsh'),
    })
    equal(result.status, 2, 'missing dsh is a precondition failure (exit 2)')
    const report = JSON.parse(result.stdout)
    equal(report.checks.find((item) => item.id === 'dsh')?.status, 'FAIL', 'dsh failure')
    equal(report.exitCode, 2, 'report exit code 2')
  })

  check('doctor validates selected Feishu config/secretRef without network by default', () => {
    const rootFixture = fixtureRoot('doctor-feishu')
    const home = temp('doctor-feishu-home')
    const dir = temp('doctor-feishu-config')
    const configPath = join(dir, 'feishu.json')
    const credentialsPath = join(dir, 'credentials.yaml')
    writeFileSync(configPath, JSON.stringify({
      bots: [{ appId: 'cli_doctor123', secretRef: 'MISSING_REF' }],
    }))
    writeFileSync(credentialsPath, 'version: 1\nrefs:\n  OTHER: not-the-secret\n')
    const env = {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DATA_DIR: temp('doctor-feishu-data'),
      DSH_WFXM_CHANNEL: 'feishu',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
      DSH_WFXM_FEISHU_CONFIG: configPath,
      DSH_WFXM_CREDENTIALS: credentialsPath,
      PATH: `${dirname(dshStub)}:${process.env.PATH ?? ''}`,
    }
    const failed = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(failed.status, 1, 'missing secretRef fails doctor')
    const report = JSON.parse(failed.stdout)
    const feishu = report.checks.find((item) => item.id === 'feishu-config')
    equal(feishu?.status, 'FAIL', 'feishu config failed')
    assert(/MISSING_REF/.test(feishu.detail), 'names missing ref without printing values')
    assert(report.checks.some((item) => item.id === 'feishu-probe' && item.status === 'SKIP'), 'no network by default')
    writeFileSync(credentialsPath, 'version: 1\nrefs:\n  MISSING_REF: fake-secret\n')
    const passed = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(passed.status, 0, `valid local config passes: ${passed.stdout}${passed.stderr}`)
    assert(!passed.stdout.includes('fake-secret'), 'secret never printed')
  })

  check('doctor startup check is hermetic and never reuses the real DB/channel', () => {
    const source = readFileSync(join(root, 'scripts', 'doctor.mjs'), 'utf8')
    const start = source.indexOf('function runStartupCheck')
    const end = source.indexOf('function printText', start)
    assert(start >= 0 && end > start, 'runStartupCheck source found')
    const body = source.slice(start, end)
    for (const token of [
      'mkdtempSync',
      'DSH_WFXM_DB',
      'DSH_WFXM_LOCK',
      'DSH_WFXM_CHANNEL: \'loopback\'',
      'DSH_WFXM_FOREGROUND: \'rule\'',
      'rmSync(sandbox',
    ]) {
      assert(body.includes(token), `startup check contains ${token}`)
    }
  })

  check('doctor rejects unknown arguments and prints usage', () => {
    const unknown = runDoctor(['--not-a-real-option'])
    equal(unknown.status, 2, 'unknown argument exit 2')
    const help = runDoctor(['--help'])
    equal(help.status, 0, 'help exit 0')
    assert(/--fix/.test(help.stdout), 'help documents --fix')
  })

  check('install-profiles initializes empty DSH_HOME and is idempotent', () => {
    const home = temp('profiles-home')
    const binDir = temp('profiles-bin')
    const stub = join(binDir, 'dsh')
    writeFileSync(stub, `#!/bin/sh
set -eu
name=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--profile" ]; then name="$2"; shift 2; else shift; fi
done
dir="$DSH_HOME/profiles/$name"
mkdir -p "$dir"
app="@deepseek-ai/dsh-headless"
if [ "$name" = "sdk" ]; then app="@deepseek-ai/dsh-sdk-app"; fi
printf '{"name":"dsh-profile-%s","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","%s"]}}}\\n' "$name" "$app" > "$dir/package.json"
`)
    chmodSync(stub, 0o755)
    const env = { ...process.env, HOME: home, DSH_HOME: join(home, '.dsh'), DSH_WFXM_DSH_BIN: stub, LD_LIBRARY_PATH: '' }
    const script = join(root, 'scripts', 'install-profiles.mjs')
    const first = spawnSync(process.execPath, [script, '--fix', '--profile', 'all'], {
      cwd: root, env, encoding: 'utf8', timeout: 60_000,
    })
    equal(first.status, 0, `first install-profiles: ${first.stdout}\n${first.stderr}`)
    for (const [name, bundles] of [
      ['headless', ['@dsh-wfxm/governance', '@dsh-wfxm/svcops', '@dsh-wfxm/mail', '@dsh-wfxm/im', '@dsh-wfxm/knowledge', '@dsh-wfxm/media']],
      ['sdk', ['@dsh-wfxm/media']],
    ]) {
      const pkg = JSON.parse(readFileSync(join(home, '.dsh', 'profiles', name, 'package.json'), 'utf8'))
      for (const bundle of bundles) {
        assert(pkg.dependencies[bundle]?.startsWith('link:'), `${name} dependency ${bundle}`)
        assert(pkg.dsh.profile.bundles.includes(bundle), `${name} bundle ${bundle}`)
      }
    }
    const second = spawnSync(process.execPath, [script, '--fix', '--profile', 'all'], {
      cwd: root, env, encoding: 'utf8', timeout: 60_000,
    })
    equal(second.status, 0, `second install-profiles: ${second.stdout}\n${second.stderr}`)

    const oldDir = join(home, 'old-release', 'media')
    const newDir = join(root, 'plugins', 'media')
    mkdirSync(oldDir, { recursive: true })
    writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ name: '@dsh-wfxm/media' }))
    const profileDir = join(home, '.dsh', 'profiles', 'sdk')
    const bundleArgs = [
      join(root, 'scripts', 'install-profile-bundle.mjs'), '--bundle', '@dsh-wfxm/media',
      '--package-dir', oldDir, '--profile-dir', profileDir,
    ]
    const oldLink = spawnSync(process.execPath, bundleArgs, { cwd: root, env, encoding: 'utf8' })
    equal(oldLink.status, 0, `point profile at old release: ${oldLink.stderr}`)
    const newLink = spawnSync(process.execPath, [
      join(root, 'scripts', 'install-profile-bundle.mjs'), '--bundle', '@dsh-wfxm/media',
      '--package-dir', newDir, '--profile-dir', profileDir,
    ], { cwd: root, env, encoding: 'utf8' })
    equal(newLink.status, 0, `repin profile to new release: ${newLink.stderr}`)
    const linkedPkg = JSON.parse(readFileSync(
      join(profileDir, 'node_modules', '@dsh-wfxm', 'media', 'package.json'), 'utf8'))
    equal(linkedPkg.name, '@dsh-wfxm/media', 'new package target readable through updated symlink')
    const repinned = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    equal(repinned.dependencies['@dsh-wfxm/media'], `link:${newDir}`, 'package.json repinned')
  })

  check('doctor fails when a profile bundle link no longer resolves', () => {
    const home = temp('resolve-home')
    const binDir = temp('resolve-bin')
    const stub = join(binDir, 'dsh')
    writeFileSync(stub, `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi
name=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--profile" ]; then name="$2"; shift 2; else shift; fi
done
dir="$DSH_HOME/profiles/$name"
mkdir -p "$dir"
app="@deepseek-ai/dsh-headless"
if [ "$name" = "sdk" ]; then app="@deepseek-ai/dsh-sdk-app"; fi
if [ ! -f "$dir/package.json" ]; then
  printf '{"name":"dsh-profile-%s","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","%s"]}}}\\n' "$name" "$app" > "$dir/package.json"
fi
`)
    chmodSync(stub, 0o755)
    const env = {
      ...process.env,
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DSH_BIN: stub,
      DSH_WFXM_DATA_DIR: join(temp('resolve-data'), 'data'),
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DOCTOR_SKIP_PROFILE_FIX: '1',
      LD_LIBRARY_PATH: '',
      PATH: `${dirname(stub)}:${process.env.PATH ?? ''}`,
    }
    const script = join(root, 'scripts', 'install-profiles.mjs')
    const wired = spawnSync(process.execPath, [script, '--fix', '--profile', 'all'], {
      cwd: root, env, encoding: 'utf8', timeout: 60_000,
    })
    equal(wired.status, 0, `install-profiles: ${wired.stdout}\n${wired.stderr}`)
    assert(wired.stdout.includes('WIRED headless: @dsh-wfxm/media'),
      `headless media wired: ${wired.stdout}${wired.stderr}`)
    const rootFixture = fixtureRoot('doctor-resolve')
    const healthy = JSON.parse(runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env).stdout)
    equal(healthy.checks.find((item) => item.id === 'profile-headless')?.status, 'PASS',
      `healthy profile: ${JSON.stringify(healthy.checks.find((item) => item.id === 'profile-headless'))}`)
    equal(healthy.checks.find((item) => item.id === 'profile-bundles-resolve')?.status, 'PASS',
      `healthy links pass: ${JSON.stringify(healthy.checks.find((item) => item.id === 'profile-bundles-resolve'))}`)

    // A version upgrade removes the old release dir; the profile link keeps
    // pointing there and dsh silently skips the bundle.
    const link = join(home, '.dsh', 'profiles', 'headless', 'node_modules', '@dsh-wfxm', 'media')
    unlinkSync(link)
    symlinkSync(join(home, 'app', 'dsh-wfxm-removed', 'plugins', 'media'), link, 'dir')
    const broken = runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env)
    equal(broken.status, 1, `broken link fails doctor: ${broken.stdout}`)
    const brokenCheck = JSON.parse(broken.stdout).checks.find((item) => item.id === 'profile-bundles-resolve')
    equal(brokenCheck.status, 'FAIL', 'stale link is a FAIL')
    assert(/headless: @dsh-wfxm\/media/.test(brokenCheck.detail), `names the bundle: ${brokenCheck.detail}`)
    assert(/install-profiles\.mjs --fix/.test(brokenCheck.remediation), 'remediation re-points the link')

    const repaired = spawnSync(process.execPath, [script, '--fix', '--profile', 'all'], {
      cwd: root, env, encoding: 'utf8', timeout: 60_000,
    })
    equal(repaired.status, 0, `repair: ${repaired.stdout}\n${repaired.stderr}`)
    const healed = JSON.parse(runDoctor(['--root', rootFixture, '--json', '--skip-startup-check'], env).stdout)
    equal(healed.checks.find((item) => item.id === 'profile-bundles-resolve')?.status, 'PASS', 'repaired link passes')
  })

  check('doctor resolves the configured provider against credential refs', () => {
    const home = temp('model-cred')
    const dshHome = join(home, '.dsh')
    mkdirSync(dshHome, { recursive: true })
    const bin = join(temp('model-bin'), 'dsh')
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi
if [ "$1" = "--profile" ] && [ "$3" = "--dump-config" ]; then
  cat <<'EOF'
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: credentials
  disabled: false
EOF
  exit 0
fi
exit 0
`)
    chmodSync(bin, 0o755)
    const env = { HOME: home, DSH_HOME: dshHome, DSH_WFXM_DSH_BIN: bin }
    writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  OTHER: unrelated\n', { mode: 0o600 })
    const missing = runDoctor(['--json'], env)
    const missingReport = JSON.parse(missing.stdout)
    const missingCheck = missingReport.checks.find((item) => item.id === 'model-credential')
    equal(missingCheck.status, 'FAIL', 'missing DeepSeek key is a required failure')
    assert(missingCheck.detail.includes('DEEPSEEK_API_KEY 未找到'), 'detail names the missing ref')

    writeFileSync(join(dshHome, '.credentials.yaml'),
      'version: 1\nrefs:\n  DEEPSEEK_API_KEY: dummy-not-a-real-key\n', { mode: 0o600 })
    const present = runDoctor(['--json'], env)
    const presentCheck = JSON.parse(present.stdout).checks.find((item) => item.id === 'model-credential')
    equal(presentCheck.status, 'PASS', 'resolved ref passes')

    // A store without the header is unreadable for dsh 0.2.1, so the key being
    // present is not enough: doctor must fail and say what to add.
    writeFileSync(join(dshHome, '.credentials.yaml'),
      'refs:\n  DEEPSEEK_API_KEY: dummy-not-a-real-key\n', { mode: 0o600 })
    const flat = JSON.parse(runDoctor(['--json'], env).stdout).checks
      .find((item) => item.id === 'model-credential')
    equal(flat.status, 'FAIL', 'flat store without version: 1 fails')
    assert(flat.remediation.includes('version: 1'), 'remediation names the missing header')
  })

  check('doctor resolves minimax-cn against MINIMAX_CN_API_KEY', () => {
    const home = temp('model-cred-minimax')
    const dshHome = join(home, '.dsh')
    mkdirSync(dshHome, { recursive: true })
    const bin = join(temp('model-bin-minimax'), 'dsh')
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi
if [ "$1" = "--profile" ] && [ "$3" = "--dump-config" ]; then
  cat <<'EOF'
- id: agent-default-model
  config:
    provider: minimax-cn
    model: DeepSeek-Flash
- id: credentials
  disabled: false
EOF
  exit 0
fi
exit 0
`)
    chmodSync(bin, 0o755)
    const env = { HOME: home, DSH_HOME: dshHome, DSH_WFXM_DSH_BIN: bin }
    writeFileSync(join(dshHome, '.credentials.yaml'),
      'version: 1\nrefs:\n  DEEPSEEK_API_KEY: unrelated-key\n', { mode: 0o600 })
    const missing = JSON.parse(runDoctor(['--json'], env).stdout).checks
      .find((item) => item.id === 'model-credential')
    assert(missing.detail.includes('MINIMAX_CN_API_KEY 未找到'),
      'a DeepSeek ref must not satisfy a MiniMax CN route')
    equal(missing.status, 'WARN', 'a third-party provider without its key only warns')

    writeFileSync(join(dshHome, '.credentials.yaml'),
      'version: 1\nrefs:\n  MINIMAX_CN_API_KEY: dummy-not-a-real-key\n', { mode: 0o600 })
    const present = JSON.parse(runDoctor(['--json'], env).stdout).checks
      .find((item) => item.id === 'model-credential')
    equal(present.status, 'PASS', 'minimax-cn ref passes')
  })

  check('doctor fails when headless profile still has verify placeholder p/m', () => {
    const home = temp('headless-placeholder')
    const dshHome = join(home, '.dsh')
    const profileDir = join(dshHome, 'profiles', 'headless')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'headless' }))
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      '# >>> dsh-wfxm managed: agent-default-model',
      '- id: agent-default-model',
      '  config:',
      '    provider: p',
      '    model: m',
      '# <<< dsh-wfxm managed: agent-default-model',
      '',
    ].join('\n'), { mode: 0o600 })
    const bin = join(temp('headless-bin-pm'), 'dsh')
    mkdirSync(dirname(bin), { recursive: true })
    writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.2.1-rc.2"; exit 0; fi
if [ "$1" = "--profile" ] && [ "$2" = "headless" ] && [ "$3" = "--dump-config" ]; then
  cat <<'EOF'
- id: agent-default-model
  config:
    provider: p
    model: m
- id: credentials
  disabled: false
EOF
  exit 0
fi
exit 0
`)
    chmodSync(bin, 0o755)
    const env = { HOME: home, DSH_HOME: dshHome, DSH_WFXM_DSH_BIN: bin }
    writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  MINIMAX_CN_API_KEY: k\n', { mode: 0o600 })
    const role = JSON.parse(runDoctor(['--json', '--skip-startup-check'], env).stdout).checks
      .find((item) => item.id === 'headless-model-role')
    equal(role.status, 'FAIL', 'placeholder headless model must fail')
    assert(/config(\.mjs)? apply|wfxm config apply/.test(role.remediation ?? ''),
      `remediation names config apply: ${role.remediation}`)
  })

  check('install layout: doctor finds <app>/../config/serve.env without --env-file', () => {
    const prefix = temp('install-layout')
    const versionDir = join(prefix, 'app', 'dsh-wfxm-2026.12.14-22')
    for (const path of ['scripts', 'plugins/host/lib', 'plugins/gateway/lib', 'plugins/tasks/lib',
      'plugins/feishu/lib', 'plugins/orchestrator/lib']) {
      mkdirSync(join(versionDir, path), { recursive: true })
    }
    mkdirSync(join(prefix, 'config'), { recursive: true })
    mkdirSync(join(prefix, 'data'), { recursive: true })
    writeFileSync(join(versionDir, 'package.json'), JSON.stringify({ name: 'fixture' }))
    writeFileSync(join(versionDir, 'scripts', 'serve.mjs'), '')
    writeFileSync(join(versionDir, 'scripts', 'build.mjs'), '')
    for (const name of ['host', 'gateway', 'tasks', 'feishu', 'orchestrator']) {
      writeFileSync(join(versionDir, 'plugins', name, 'lib', 'index.js'), 'export {}\n')
    }
    const dataDir = join(prefix, 'data')
    writeFileSync(join(prefix, 'config', 'serve.env'), [
      `DSH_WFXM_DATA_DIR=${dataDir}`,
      'DSH_WFXM_CHANNEL=loopback',
      'DSH_WFXM_FOREGROUND=rule',
      '',
    ].join('\n'), { mode: 0o600 })
    const home = temp('layout-home')
    const report = JSON.parse(runDoctor(['--json', '--skip-startup-check', '--root', versionDir], {
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_DSH_BIN: dshStub,
    }).stdout)
    const dataDirs = report.checks.find((item) => item.id === 'data-dirs')
    assert(dataDirs.status !== 'FAIL', `data-dirs: ${JSON.stringify(dataDirs)}`)
    assert(dataDirs.detail.includes(dataDir), `data dir comes from the install layout: ${dataDirs.detail}`)
  })

  check('rootless install: deploy-user → supervise start → status → stop in isolated HOME', () => {
    const home = temp('rootless-home')
    const deploy = spawnSync(process.execPath, [join(root, 'scripts', 'deploy-user.mjs'), '--home', home], {
      cwd: root,
      env: { ...process.env, HOME: home, DSH_WFXM_DSH_BIN: dshStub, LD_LIBRARY_PATH: '' },
      encoding: 'utf8',
      timeout: 30_000,
    })
    equal(deploy.status, 0, `deploy-user: ${deploy.stdout}\n${deploy.stderr}`)
    const envFile = join(home, '.config', 'dsh-wfxm', 'serve.env')
    assert(existsSync(envFile), 'serve.env generated')
    const dataDir = join(home, '.local', 'share', 'dsh-wfxm', 'data')
    writeFileSync(envFile, `${readFileSync(envFile, 'utf8')}\nDSH_WFXM_CHANNEL=loopback\nDSH_WFXM_FOREGROUND=rule\n`)
    const env = {
      ...process.env,
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      DSH_WFXM_CHANNEL: 'loopback',
      DSH_WFXM_FOREGROUND: 'rule',
      DSH_WFXM_DSH_BIN: dshStub,
      LD_LIBRARY_PATH: '',
    }
    const service = join(root, 'scripts', 'service.mjs')
    const runService = (command) => spawnSync(process.execPath, [
      service, command, '--env-file', envFile, ...(command === 'start' ? ['--supervise'] : []),
    ], { cwd: root, env, encoding: 'utf8', timeout: 90_000 })
    let started = false
    try {
      const start = runService('start')
      equal(start.status, 0, `service start: ${start.stdout}\n${start.stderr}`)
      started = true
      const status = runService('status')
      equal(status.status, 0, `service status: ${status.stdout}\n${status.stderr}`)
      assert(new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(status.stdout), 'status names isolated data dir')
    } finally {
      if (started) {
        const stop = runService('stop')
        equal(stop.status, 0, `service stop: ${stop.stdout}\n${stop.stderr}`)
      }
    }
  })

  console.log(`\n${passed} passed · ${failed} failed`)
} finally {
  for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1
