#!/usr/bin/env node
/**
 * Web 深度会话门禁（Slice BZ，docs/16 §12.153）。
 *
 * 这里**不启动 dsh web**（CI 没有 dsh，真实启动也依赖模型凭据），只验证
 * 三件会让 Web 面悄悄失效的事：
 *
 * 1. unit 只绑回环、带 `--no-open` 与 chat patch，硬化与主 unit 一致；
 * 2. `chat.patch.yml` 只改身份，**没有**禁用工具；
 * 3. `install-profile-bundle.mjs` 能把本仓 bundle 幂等挂进 `wfxm-web` profile，
 *    且拒绝非 `@dsh-wfxm/*` 的包。
 *
 *   node scripts/verify-web.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const unitPath = join(repoRoot, 'deploy/systemd/dsh-wfxm-web.service')
const patchPath = join(repoRoot, 'deploy/web/chat.patch.yml')
const installPath = join(repoRoot, 'deploy/install.sh')
const envPath = join(repoRoot, 'deploy/systemd/dsh-wfxm.env.example')
const installer = join(repoRoot, 'scripts/install-profile-bundle.mjs')

const roots = []
let passed = 0
let failed = 0

function assert(ok, message) {
  if (!ok) throw new Error(message)
}

async function check(name, fn) {
  try {
    const detail = await fn()
    passed += 1
    console.log(`PASS  ${name}${detail === undefined ? '' : `  ${detail}`}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-web-${label}-`))
  roots.push(dir)
  return dir
}

function read(path) {
  assert(existsSync(path), `missing ${path}`)
  return readFileSync(path, 'utf8')
}

function runInstaller(args) {
  return spawnSync(process.execPath, [installer, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, LD_LIBRARY_PATH: '' },
  })
}

function makeProfile() {
  const dir = tempDir('profile')
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-wfxm-web',
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      },
    },
  }, null, 2)}\n`)
  return dir
}

// 1. unit：回环、no-open、patch、硬化。
await check('web unit binds loopback and loads the chat patch', () => {
  const unit = read(unitPath)
  const exec = /^ExecStart=(.+)$/m.exec(unit)?.[1] ?? ''
  assert(exec.includes('--profile wfxm-web'), `ExecStart must use wfxm-web: ${exec}`)
  assert(exec.includes('--patch /opt/dsh-wfxm/current/deploy/web/chat.patch.yml'), 'ExecStart must patch the chat persona')
  assert(exec.includes('--host 127.0.0.1'), 'ExecStart must bind 127.0.0.1')
  assert(exec.includes('--port 3080'), 'ExecStart must use port 3080')
  assert(exec.includes('--no-open'), 'ExecStart must not open a browser')
  assert(!/0\.0\.0\.0|--host\s+::/.test(exec), 'must not bind a wildcard address')
  assert(unit.includes('EnvironmentFile=/etc/dsh-wfxm/env'), 'must read the shared env file')
  assert(unit.includes('User=dshwfxm'), 'must run as the service user')
  assert(unit.includes('ProtectSystem=strict') && unit.includes('ProtectHome=yes'), 'must keep the main unit hardening')
  assert(unit.includes('ReadWritePaths=/var/lib/dsh-wfxm'), 'only the data directory is writable')
  assert(unit.includes('Environment=DSH_WFXM_DB=/var/lib/dsh-wfxm/ops.sqlite'), 'calendar/tools must read the production DB')
  return '127.0.0.1:3080'
})

// 2. patch：身份存在，且不禁用工具。
await check('chat patch only adds identity, never disables tools', () => {
  const patch = read(patchPath)
  assert(/^- id: system-prompt$/m.test(patch), 'patch must target system-prompt')
  assert(/personaPrefix:/.test(patch), 'patch must set personaPrefix')
  assert(!/disabled:\s*true/.test(patch), 'chat patch must not disable tools')
  assert(!/tool-/.test(patch.replace(/^#.*$/gm, '')), 'chat patch must not touch tool entries')
})

// 3. install.sh：安装 unit，但绝不 enable。
await check('install.sh installs the web unit without enabling it', () => {
  const script = read(installPath)
  assert(script.includes('WEB_UNIT_SRC='), 'install.sh must define WEB_UNIT_SRC')
  assert(script.includes('"$WEB_UNIT_SRC"'), 'preflight must include the web unit')
  assert(script.includes('/etc/systemd/system/dsh-wfxm-web.service'), 'install.sh must install the web unit')
  assert(!/systemctl\s+enable[^\n]*dsh-wfxm-web/.test(script), 'install.sh must not enable the web unit')
})

// 4. 管理面令牌有文档入口，但模板本身不带敏感项。
await check('docs describe the admin bearer token without putting it in the env template', () => {
  const env = read(envPath)
  assert(/dsh-wfxm-web/.test(env), 'env example must point at the web unit')
  assert(!/DSH_WFXM_ADMIN_TOKEN=/.test(env), 'env template must not carry the token value')
  const runbook = read(join(repoRoot, 'docs/16-部署与运行.md'))
  assert(runbook.includes('DSH_WFXM_ADMIN_TOKEN'), 'runbook must name the admin token')
  assert(runbook.includes('/admin/grants'), 'runbook must describe the admin surface')
})

// 5. 安装器：五个 bundle、幂等、拒绝非 @dsh-wfxm。
await check('installer mounts all five web bundles and stays idempotent', () => {
  const profile = makeProfile()
  const bundles = ['knowledge', 'mail', 'calendar', 'svcops', 'governance']
  for (const name of bundles) {
    const first = runInstaller([
      '--bundle', `@dsh-wfxm/${name}`,
      '--package-dir', join(repoRoot, 'plugins', name),
      '--profile-dir', profile,
    ])
    assert(first.status === 0, `install ${name} failed: ${first.stderr.trim()}`)
    const report = JSON.parse(first.stdout)
    assert(report.ok === true, `install ${name} did not report ok`)
  }
  const pkg = JSON.parse(read(join(profile, 'package.json')))
  for (const name of bundles) {
    assert(pkg.dependencies[`@dsh-wfxm/${name}`] === `link:${join(repoRoot, 'plugins', name)}`, `dependency ${name} missing`)
    assert(pkg.dsh.profile.bundles.includes(`@dsh-wfxm/${name}`), `bundle ${name} missing`)
    const link = join(profile, 'node_modules/@dsh-wfxm', name)
    assert(existsSync(link), `link ${name} missing`)
    assert(readlinkSync(link) === join(repoRoot, 'plugins', name), `link ${name} points elsewhere`)
  }
  const again = runInstaller([
    '--bundle', '@dsh-wfxm/knowledge',
    '--package-dir', join(repoRoot, 'plugins/knowledge'),
    '--profile-dir', profile,
  ])
  assert(again.status === 0, `second install failed: ${again.stderr.trim()}`)
  assert(JSON.parse(again.stdout).changed === false, 'second install must be a no-op')
  return `${bundles.length} bundles`
})

await check('installer rejects a non-@dsh-wfxm bundle', () => {
  const profile = makeProfile()
  const run = runInstaller([
    '--bundle', '@other/tasks',
    '--package-dir', join(repoRoot, 'plugins/tasks'),
    '--profile-dir', profile,
  ])
  assert(run.status !== 0, 'installer must fail for a foreign bundle')
  assert(/@dsh-wfxm/.test(run.stderr), `stderr must explain the prefix: ${run.stderr.trim()}`)
})

for (const dir of roots) rmSync(dir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
