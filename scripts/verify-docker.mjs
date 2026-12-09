#!/usr/bin/env node
/**
 * Docker/Compose core verification (docs/30 P2).
 *
 * Default: static contract + `docker compose config` when Docker is available.
 * Optional real daemon run:
 *   DSH_WFXM_VERIFY_DOCKER_RUN=1 node scripts/verify-docker.mjs
 *
 * The run mode uses an isolated project name and named volumes, publishes no
 * ports, and never mounts the host Docker socket. It does not touch production
 * containers or data.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const composePath = resolve(root, 'compose.yaml')
const dockerfilePath = resolve(root, 'Dockerfile')
const entrypointPath = resolve(root, 'deploy/docker/docker-entrypoint.sh')
const healthPath = resolve(root, 'deploy/docker/container-healthcheck.mjs')

let passed = 0
let failed = 0
let skipped = 0

function check(name, fn) {
  try {
    const detail = fn()
    passed += 1
    console.log(`PASS  ${name}${detail === undefined ? '' : `  ${detail}`}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

function skip(name, reason) {
  skipped += 1
  console.log(`SKIP  ${name}  ${reason}`)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 180_000, ...options })
}

function commandAvailable(command) {
  return run('sh', ['-c', `command -v ${command}`]).status === 0
}

const compose = readFileSync(composePath, 'utf8')
const dockerfile = readFileSync(dockerfilePath, 'utf8')
const entrypoint = readFileSync(entrypointPath, 'utf8')
const dockerignore = readFileSync(resolve(root, '.dockerignore'), 'utf8')

check('Dockerfile: multi-stage build, pinned dsh baseline, non-root runtime and production entrypoint', () => {
  const required = [
    'FROM node:${NODE_VERSION} AS build',
    'FROM node:${NODE_VERSION} AS runtime',
    'corepack pnpm install --frozen-lockfile --prod=false',
    'corepack pnpm install --prod --frozen-lockfile --node-linker=hoisted',
    "p.version!=='0.2.1-rc.2'",
    '/app/node_modules/@deepseek-ai/dsh/lib/bin.js',
    "await import('/app/plugins/calendar/lib/tools.js')",
    'dsh-wfxm-healthcheck.mjs',
    'tini tar ca-certificates passwd',
    'USER 10001:10001',
    'ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/dsh-wfxm-entrypoint"]',
    'VOLUME ["/data", "/backups"]',
  ]
  const missing = required.filter((text) => !dockerfile.includes(text))
  assert(missing.length === 0, `missing: ${missing.join(' | ')}`)
  assert(!/^USER root/m.test(dockerfile), 'runtime must not switch to root')
  assert(existsSync(healthPath), 'container healthcheck missing')
})

check('Compose: read-only root, all capabilities dropped, no privilege escalation', () => {
  for (const text of [
    'read_only: true',
    'cap_drop:',
    '- ALL',
    'no-new-privileges:true',
    'user: "10001:10001"',
    'init: true',
    'stop_grace_period: 35s',
  ]) assert(compose.includes(text), `missing ${text}`)
  assert(!/privileged:\s*true/.test(compose), 'privileged must stay off')
  assert(!/network_mode:\s*host/.test(compose), 'host networking is not allowed by default')
  assert(!/pid:\s*host/.test(compose), 'host PID namespace is not allowed')
  assert(!/\/var\/run\/docker\.sock/.test(compose), 'docker.sock must not be mounted')
})

check('Compose: persistent data/backups and no published management port', () => {
  assert(/- data:\/data/.test(compose), 'data volume missing')
  assert(/- backups:\/backups/.test(compose), 'backup volume missing')
  assert(!/^\s*ports:\s*$/m.test(compose), 'core service must not publish host ports')
  assert(/DSH_WFXM_CHANNEL:\s*\$\{DSH_WFXM_CHANNEL:-loopback\}/.test(compose), 'safe default channel')
  assert(/DSH_WFXM_FOREGROUND:\s*\$\{DSH_WFXM_FOREGROUND:-rule\}/.test(compose), 'safe default foreground')
  assert(/DSH_WFXM_FEISHU_CONFIG:\s*\$\{DSH_WFXM_FEISHU_CONFIG:-\}/.test(compose), 'missing credential path must default to empty for loopback startup')
  assert(/DSH_WFXM_CREDENTIALS:\s*\$\{DSH_WFXM_CREDENTIALS:-\}/.test(compose), 'missing credentials path must default to empty for loopback startup')
  assert(!/DEEPSEEK_API_KEY=|FEISHU_APP_SECRET=/.test(compose), 'secrets must not be hardcoded')
})

check('.dockerignore: local state, env and credential files stay out of the build context', () => {
  for (const pattern of ['.wfxm', 'node_modules', '.env', '**/.env', '**/credentials/**', '**/credentials.yaml', '**/feishu.json']) {
    assert(dockerignore.includes(pattern), `missing ${pattern}`)
  }
})

check('entrypoint: profile bootstrap + supported operational commands only', () => {
  for (const text of [
    'node scripts/install-profiles.mjs --fix',
    'exec node scripts/serve.mjs',
    'serve-check|check',
    'backup)',
    'restore-drill)',
    'unsupported command',
  ]) assert(entrypoint.includes(text), `missing ${text}`)
  assert(!/exec "\$@"/.test(entrypoint), 'generic arbitrary command passthrough would weaken the interface')
  const syntax = run('sh', ['-n', entrypointPath])
  assert(syntax.status === 0, syntax.stderr)
})

if (commandAvailable('docker')) {
  check('docker compose config parses with the safe default environment', () => {
    const result = run('docker', ['compose', '-f', composePath, 'config', '--quiet'])
    assert(result.status === 0, result.stderr || result.stdout)
  })
} else {
  skip('docker compose config', 'docker CLI not installed')
}

const runMode = process.env.DSH_WFXM_VERIFY_DOCKER_RUN === '1'
if (runMode && commandAvailable('docker')) {
  const project = `wfxm-docker-verify-${process.pid}`
  const image = `dsh-wfxm:verify-${process.pid}`
  const composeEnv = { ...process.env, DSH_WFXM_IMAGE: image }
  const compose = (args, options = {}) => run('docker', ['compose', '-p', project, '-f', composePath, ...args], { env: composeEnv, ...options })
  const sleep = (seconds) => run('sleep', [String(seconds)])
  const waitHealthy = () => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const cid = compose(['ps', '-q', 'dsh-wfxm']).stdout.trim()
      if (cid) {
        const health = run('docker', ['inspect', cid, '--format', '{{.State.Health.Status}}'])
        if (health.stdout.trim() === 'healthy') return cid
      }
      sleep(3)
    }
    throw new Error('container did not become healthy within 120s')
  }
  try {
    const up = compose(['up', '-d', '--build'], { timeout: 600_000 })
    assert(up.status === 0, `compose up failed: ${up.stdout}\n${up.stderr}`)
    const cid = waitHealthy()
    const inspect = compose(['exec', '-T', 'dsh-wfxm', 'id'])
    assert(/uid=10001/.test(inspect.stdout), `unexpected runtime user: ${inspect.stdout}${inspect.stderr}`)
    const hostInspect = run('docker', ['inspect', cid, '--format', '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{json .HostConfig.CapDrop}}'])
    assert(/^true false \["ALL"\]/.test(hostInspect.stdout.trim()), `runtime hardening not applied: ${hostInspect.stdout}`)
    passed += 1
    console.log('PASS  real container: healthy + uid 10001 + read-only root + cap_drop ALL')

    compose(['stop', 'dsh-wfxm'])
    const check = compose(['run', '--rm', '--no-deps', '-T', 'dsh-wfxm', 'serve-check'], { timeout: 300_000 })
    assert(check.status === 0 && /8\/8|--check passed/.test(check.stdout + check.stderr), `isolated startup failed: ${check.stdout}\n${check.stderr}`)
    compose(['start', 'dsh-wfxm'])
    waitHealthy()
    passed += 1
    console.log('PASS  real container: isolated serve --check + restart on same volume')

    const backup = compose(['exec', '-T', 'dsh-wfxm', 'node', 'scripts/backup.mjs', '--no-prune', '--json'], { timeout: 300_000 })
    assert(backup.status === 0, `backup failed: ${backup.stdout}\n${backup.stderr}`)
    const report = JSON.parse(backup.stdout.trim())
    const drill = compose(['exec', '-T', 'dsh-wfxm', 'node', 'scripts/restore-drill.mjs', '--archive', report.archive], { timeout: 300_000 })
    assert(drill.status === 0 && /startup 8\/8 ok/.test(drill.stdout + drill.stderr), `restore drill failed: ${drill.stdout}\n${drill.stderr}`)
    passed += 1
    console.log('PASS  real container: backup archive + restore-drill startup 8/8')
  } catch (error) {
    failed += 1
    console.error(`FAIL  real container run\n        ${error.message}`)
    const logs = compose(['logs', '--tail', '80'])
    if (logs.stdout) console.error(logs.stdout.slice(-6000))
  } finally {
    run('docker', ['compose', '-p', project, '-f', composePath, 'down', '-v', '--remove-orphans'], { timeout: 180_000 })
    run('docker', ['image', 'rm', image], { timeout: 120_000 })
  }
} else if (runMode) {
  failed += 1
  console.error('FAIL  real container run requested, but docker CLI is unavailable')
} else {
  skip('real container run', 'set DSH_WFXM_VERIFY_DOCKER_RUN=1 to build/start an isolated project')
}

console.log(`\n${passed} passed · ${failed} failed · ${skipped} skipped`)
if (failed > 0) process.exitCode = 1
