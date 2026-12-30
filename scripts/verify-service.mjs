/**
 * Rootless service lifecycle verification (docs/16 §1.1, slice K).
 *
 * The real `serve.mjs` needs Feishu/dsh and a full startup; this suite drives
 * `service.mjs` against `scripts/lib/serve-stub.mjs`, which only implements the
 * lock/readiness contract. What is being verified is process supervision:
 * direct start/stop, restart backoff, the "already running" exit code, env-file
 * precedence, and the user-level directory bootstrap.
 *
 *   node scripts/verify-service.mjs
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const service = join(repoRoot, 'scripts', 'service.mjs')
const deployUser = join(repoRoot, 'scripts', 'deploy-user.mjs')
const stub = join(repoRoot, 'scripts', 'lib', 'serve-stub.mjs')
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
  const dir = mkdtempSync(join(tmpdir(), `wfxm-service-${label}-`))
  roots.push(dir)
  return dir
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const baseEnv = { ...process.env }
delete baseEnv.LD_LIBRARY_PATH

function run(args, env) {
  return spawnSync(process.execPath, [service, ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

/** One data dir + one env file; the file is the only place DATA_DIR is set. */
function fixture(label, extraEnv = {}) {
  const dataDir = tempDir(label)
  const home = join(dataDir, 'home')
  mkdirSync(home, { recursive: true })
  const envFile = join(dataDir, 'serve.env')
  writeFileSync(
    envFile,
    [`DSH_WFXM_DATA_DIR=${dataDir}`, `DSH_WFXM_NODE_BIN=${process.execPath}`, ''].join('\n'),
  )
  const env = {
    ...baseEnv,
    HOME: home,
    DSH_WFXM_SERVE_ENTRY: stub,
    DSH_WFXM_NODE_BIN: process.execPath,
    ...extraEnv,
  }
  return { dataDir, envFile, env }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

await check('status/start expose first-pairing next action from readiness', async () => {
  const { envFile, env } = fixture('pairing-hint', { STUB_PAIRING_REQUIRED: '1' })
  const started = run(['start', '--env-file', envFile, '--timeout', '15000'], env)
  assert(started.status === 0, `start failed: ${started.stdout}${started.stderr}`)
  assert(started.stdout.includes('pair.mjs'), `start lacks pair hint: ${started.stdout}`)
  const status = run(['status', '--env-file', envFile], env)
  assert(status.status === 0, `status failed: ${status.stderr}`)
  assert(status.stdout.includes('no Feishu user is bound'), `status lacks pair hint: ${status.stdout}`)
  const stopped = run(['stop', '--env-file', envFile], env)
  assert(stopped.status === 0, `stop failed: ${stopped.stdout}${stopped.stderr}`)
})

await check('direct start/status/stop', async () => {
  const { dataDir, envFile, env } = fixture('direct', { STUB_EXIT_SEQUENCE: '0' })
  const started = run(['start', '--env-file', envFile, '--timeout', '15000'], env)
  assert(started.status === 0, `start failed: ${started.stdout}${started.stderr}`)
  const status = run(['status', '--env-file', envFile], env)
  assert(status.stdout.includes('running pid'), `status: ${status.stdout}`)
  const lock = readJson(join(dataDir, 'serve.lock'))
  assert(lock?.pid !== undefined, 'serve.lock missing')
  const stopped = run(['stop', '--env-file', envFile], env)
  assert(stopped.status === 0, `stop failed: ${stopped.stdout}${stopped.stderr}`)
  assert(!existsSync(join(dataDir, 'serve.lock')), 'lock survived stop')
  return `pid ${lock.pid}`
})

await check('supervisor restarts then stops cleanly', async () => {
  const { dataDir, envFile, env } = fixture('supervise', { STUB_EXIT_SEQUENCE: '1,1,0' })
  const started = run(['start', '--supervise', '--env-file', envFile, '--timeout', '20000'], env)
  assert(started.status === 0, `supervised start failed: ${started.stdout}${started.stderr}`)
  await waitFor(
    () => (readJson(join(dataDir, 'supervisor.json'))?.restarts ?? 0) >= 2,
    15_000,
    'restarts >= 2',
  )
  const state = readJson(join(dataDir, 'supervisor.json'))
  assert(state !== null, 'supervisor.json missing')
  assert(isAlive(state.pid), `supervisor ${state.pid} is not alive`)
  const status = run(['status', '--env-file', envFile], env)
  assert(status.stdout.includes('supervisor'), `status: ${status.stdout}`)
  assert(status.stdout.includes('restarts 2'), `status: ${status.stdout}`)
  const childPid = state.childPid
  const stopped = run(['stop', '--env-file', envFile], env)
  assert(stopped.status === 0, `stop failed: ${stopped.stdout}${stopped.stderr}`)
  await waitFor(() => !isAlive(state.pid), 10_000, 'supervisor exit')
  assert(!existsSync(join(dataDir, 'supervisor.json')), 'supervisor.json survived stop')
  assert(childPid === null || !isAlive(childPid), `child ${childPid} survived stop`)
  return `restarts ${state.restarts}`
})

await check('exit code 3 stops retrying', async () => {
  const { dataDir, envFile, env } = fixture('already-running', { STUB_EXIT_SEQUENCE: '3' })
  const result = run(['supervise', '--env-file', envFile], env)
  assert(result.status === 3, `expected 3, got ${result.status}: ${result.stdout}${result.stderr}`)
  assert(!existsSync(join(dataDir, 'supervisor.json')), 'supervisor.json not cleaned up')
  return 'exit 3'
})

await check('a second start refuses with 3 and leaves the first instance alone', async () => {
  const { dataDir, envFile, env } = fixture('second-start', { STUB_EXIT_SEQUENCE: '0' })
  const first = run(['start', '--env-file', envFile, '--timeout', '15000'], env)
  assert(first.status === 0, `first start failed: ${first.stdout}${first.stderr}`)
  const lock = readJson(join(dataDir, 'serve.lock'))
  const again = run(['start', '--env-file', envFile, '--timeout', '15000'], env)
  assert(again.status === 3, `second start exited ${again.status}: ${again.stdout}${again.stderr}`)
  assert(again.stdout.includes(`pid ${lock.pid}`), `second start does not name the holder: ${again.stdout}`)
  assert(isAlive(lock.pid), 'the first instance died')
  assert(readJson(join(dataDir, 'serve.lock'))?.pid === lock.pid, 'lock holder changed')
  const supervised = run(['start', '--supervise', '--env-file', envFile, '--timeout', '15000'], env)
  assert(supervised.status === 3, `supervised over a direct serve exited ${supervised.status}`)
  assert(!existsSync(join(dataDir, 'supervisor.json')), 'refused start wrote supervisor.json')
  run(['stop', '--env-file', envFile], env)
  return `pid ${lock.pid} kept`
})

await check('a second supervisor cannot overwrite the live one', async () => {
  const { dataDir, envFile, env } = fixture('second-supervisor', { STUB_EXIT_SEQUENCE: '0' })
  const started = run(['start', '--supervise', '--env-file', envFile, '--timeout', '20000'], env)
  assert(started.status === 0, `supervised start failed: ${started.stdout}${started.stderr}`)
  const before = readJson(join(dataDir, 'supervisor.json'))
  const second = run(['supervise', '--env-file', envFile], env)
  assert(second.status === 3, `second supervisor exited ${second.status}: ${second.stdout}${second.stderr}`)
  const after = readJson(join(dataDir, 'supervisor.json'))
  assert(after?.pid === before?.pid, `supervisor.json was overwritten (${before?.pid} -> ${after?.pid})`)
  assert(isAlive(before.pid), 'the first supervisor died')
  run(['stop', '--env-file', envFile], env)
  return `supervisor ${before.pid} kept`
})

await check('status names the code root of a foreign instance', async () => {
  const { dataDir, envFile, env } = fixture('foreign-root')
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  try {
    writeFileSync(join(dataDir, 'supervisor.json'), `${JSON.stringify({
      pid: sleeper.pid,
      startedAt: new Date().toISOString(),
      childPid: null,
      restarts: 0,
      dataDir,
      codeRoot: '/opt/dsh-wfxm/app/dsh-wfxm-2026.12.14-8',
    })}\n`)
    const status = run(['status', '--env-file', envFile], env)
    assert(status.status === 0, `status failed: ${status.stdout}${status.stderr}`)
    assert(status.stdout.includes('from /opt/dsh-wfxm/app/dsh-wfxm-2026.12.14-8'),
      `status hides the foreign code root: ${status.stdout}`)
    return 'code root shown'
  } finally {
    sleeper.kill('SIGKILL')
    rmSync(join(dataDir, 'supervisor.json'), { force: true })
  }
})

await check('env file is overridden by process env', async () => {
  const fileDir = tempDir('env-file')
  const processDir = tempDir('env-process')
  const envFile = join(fileDir, 'serve.env')
  writeFileSync(envFile, `DSH_WFXM_DATA_DIR=${fileDir}\n`)
  const env = {
    ...baseEnv,
    DSH_WFXM_SERVE_ENTRY: stub,
    DSH_WFXM_NODE_BIN: process.execPath,
    DSH_WFXM_DATA_DIR: processDir,
  }
  const status = run(['status', '--env-file', envFile], env)
  assert(status.stdout.includes(`(${processDir})`), `process env did not win: ${status.stdout}`)
  assert(!status.stdout.includes(`(${fileDir})`), `file env won: ${status.stdout}`)
  return processDir
})

await check('daemon env drops LD_LIBRARY_PATH and SOCKS all_proxy', async () => {
  const snapshot = join(tempDir('env-snapshot'), 'env.json')
  const { envFile, env } = fixture('scrub', { STUB_ENV_FILE: snapshot })
  const started = run(['start', '--env-file', envFile, '--timeout', '15000'], {
    ...env,
    LD_LIBRARY_PATH: '/bad/lib',
    LD_PRELOAD: '/bad/preload.so',
    all_proxy: 'socks5://127.0.0.1:1080',
    https_proxy: 'http://127.0.0.1:8080',
  })
  assert(started.status === 0, `start exited ${started.status}: ${started.stdout}${started.stderr}`)
  const seen = JSON.parse(readFileSync(snapshot, 'utf8'))
  run(['stop', '--env-file', envFile], env)
  assert(seen.LD_LIBRARY_PATH === undefined, 'LD_LIBRARY_PATH leaked')
  assert(seen.LD_PRELOAD === undefined, 'LD_PRELOAD leaked')
  assert(seen.all_proxy === undefined, 'SOCKS all_proxy leaked')
  assert(seen.https_proxy === 'http://127.0.0.1:8080', 'https_proxy was not preserved')
  return 'scrubbed'
})

await check('serve.env discovery: DSH_WFXM_ENV_FILE then DSH_WFXM_CONFIG_DIR', async () => {
  const { dataDir, envFile, env } = fixture('env-discovery')
  const viaFile = { ...env, DSH_WFXM_ENV_FILE: envFile }
  const started = run(['start', '--timeout', '15000'], viaFile)
  assert(started.status === 0, `start via DSH_WFXM_ENV_FILE: ${started.stdout}${started.stderr}`)
  const status = run(['status'], viaFile)
  assert(status.status === 0 && existsSync(join(dataDir, 'serve.lock')),
    `DSH_WFXM_ENV_FILE not picked up: ${status.stdout}${status.stderr}`)
  run(['stop'], viaFile)

  const configDir = join(dataDir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'serve.env'), readFileSync(envFile, 'utf8'))
  const viaConfig = { ...env, DSH_WFXM_CONFIG_DIR: configDir, DSH_WFXM_ENV_FILE: '' }
  const started2 = run(['start', '--timeout', '15000'], viaConfig)
  assert(started2.status === 0, `start via DSH_WFXM_CONFIG_DIR: ${started2.stdout}${started2.stderr}`)
  const stopped2 = run(['stop'], viaConfig)
  assert(stopped2.status === 0, `stop via discovery: ${stopped2.stderr}`)
})

await check('restart applies wfxm.yaml first and refuses invalid yaml without stopping', async () => {
  const { dataDir, envFile, env } = fixture('restart-config')
  const yamlFile = join(dirname(envFile), 'wfxm.yaml')
  const dshHome = join(env.HOME, '.dsh')
  for (const profile of ['sdk', 'headless']) {
    const profileDir = join(dshHome, 'profiles', profile)
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}\n')
  }
  writeFileSync(yamlFile, [
    'schemaVersion: 1',
    'runtime:',
    '  channel: loopback',
    '  foreground: rule',
    `  dataDir: ${dataDir}`,
    `  dshHome: ${dshHome}`,
    'models: { frontdesk: { provider: p, model: m } }',
    '',
  ].join('\n'))
  const cfgEnv = { ...env }
  const started = run(['start', '--env-file', envFile, '--timeout', '15000'], cfgEnv)
  assert(started.status === 0, `start: ${started.stdout}${started.stderr}`)
  // A stale rendered value must not win over the edited yaml.
  writeFileSync(envFile, `${readFileSync(envFile, 'utf8')}DSH_WFXM_FOREGROUND=orchestrator\n`)
  const restarted = run(['restart', '--env-file', envFile], cfgEnv)
  assert(restarted.status === 0, `restart: ${restarted.stdout}${restarted.stderr}`)
  assert(readFileSync(envFile, 'utf8').includes('DSH_WFXM_CHANNEL=loopback'),
    'restart must render wfxm.yaml into serve.env')
  assert(readFileSync(envFile, 'utf8').includes('DSH_WFXM_FOREGROUND=rule'),
    'restart must let yaml override the stale serve.env foreground')
  const sdkPatch = readFileSync(join(dshHome, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8')
  assert(/model: m/.test(sdkPatch), `restart must apply models.*: ${sdkPatch}`)

  writeFileSync(yamlFile, 'schemaVersion: 1\nmodels: { frontdesk: { provider: p } }\n')
  const refused = run(['restart', '--env-file', envFile], cfgEnv)
  assert(refused.status === 2, `invalid yaml must refuse: ${refused.stdout}${refused.stderr}`)
  const status = run(['status', '--env-file', envFile], cfgEnv)
  assert(status.status === 0, 'refused restart must leave the service running')
  run(['stop', '--env-file', envFile], cfgEnv)
})

await check('changing dataDir stops the old supervised instance, not just starts a second', async () => {
  const { dataDir, envFile, env } = fixture('data-move')
  const yamlFile = join(dirname(envFile), 'wfxm.yaml')
  const dshHome = join(env.HOME, '.dsh')
  const yamlFor = (dir) => [
    'schemaVersion: 1',
    'runtime:',
    '  channel: loopback',
    '  foreground: rule',
    `  dataDir: ${dir}`,
    `  dshHome: ${dshHome}`,
    'models: { frontdesk: { provider: p, model: m } }',
    '',
  ].join('\n')
  writeFileSync(yamlFile, yamlFor(dataDir))
  const started = run(['start', '--supervise', '--env-file', envFile, '--timeout', '15000'], env)
  assert(started.status === 0, `start: ${started.stdout}${started.stderr}`)
  const old = readJson(join(dataDir, 'supervisor.json'))
  assert(old?.pid !== undefined, 'supervisor state written')

  const newDataDir = tempDir('data-move-target')
  writeFileSync(yamlFile, yamlFor(newDataDir))
  const restarted = run(['restart', '--env-file', envFile], env)
  assert(restarted.status === 0, `restart: ${restarted.stdout}${restarted.stderr}`)
  assert(!isAlive(old.pid), `old supervisor ${old.pid} must be stopped`)
  const status = run(['status', '--env-file', envFile], env)
  assert(status.stdout.includes(newDataDir), `status names the new data dir: ${status.stdout}`)
  assert(status.stdout.includes('supervisor'), `supervision is preserved: ${status.stdout}`)
  run(['stop', '--env-file', envFile], env)
})

await check('stop without a running instance is a no-op', async () => {
  const { envFile, env } = fixture('noop')
  const stopped = run(['stop', '--env-file', envFile], env)
  assert(stopped.status === 0, `stop exited ${stopped.status}: ${stopped.stdout}${stopped.stderr}`)
  assert(stopped.stdout.includes('not running'), `stop output: ${stopped.stdout}`)
  return 'not running'
})

await check('deploy-user creates private dirs and keeps an edited env', async () => {
  const home = tempDir('home')
  const first = spawnSync(process.execPath, [deployUser, '--home', home], {
    cwd: repoRoot,
    env: baseEnv,
    encoding: 'utf8',
  })
  assert(first.status === 0, `deploy-user failed: ${first.stdout}${first.stderr}`)
  const configDir = join(home, '.config', 'dsh-wfxm')
  const envPath = join(configDir, 'serve.env')
  const dataRoot = join(home, '.local', 'share', 'dsh-wfxm')
  assert(existsSync(envPath), 'serve.env missing')
  assert((statSync(configDir).mode & 0o777) === 0o700, 'config dir is not 0700')
  assert((statSync(envPath).mode & 0o777) === 0o600, 'serve.env is not 0600')
  assert((statSync(join(dataRoot, 'app')).mode & 0o777) === 0o700, 'app dir is not 0700')
  writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}# owner edit\n`)
  const second = spawnSync(process.execPath, [deployUser, '--home', home], {
    cwd: repoRoot,
    env: baseEnv,
    encoding: 'utf8',
  })
  assert(second.status === 0, `second deploy-user failed: ${second.stdout}${second.stderr}`)
  assert(readFileSync(envPath, 'utf8').includes('# owner edit'), 'serve.env was overwritten')
  return '0700/0600'
})

await check('deploy-user --dry-run writes nothing', async () => {
  const home = tempDir('home-dry')
  const result = spawnSync(process.execPath, [deployUser, '--home', home, '--dry-run'], {
    cwd: repoRoot,
    env: baseEnv,
    encoding: 'utf8',
  })
  assert(result.status === 0, `dry-run failed: ${result.stdout}${result.stderr}`)
  assert(!existsSync(join(home, '.config', 'dsh-wfxm')), 'dry-run created the config dir')
  return 'no files'
})

for (const root of roots) rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exit(1)
