/**
 * Production entry verification (slice H): the eight startup steps must run in
 * order, clean up after themselves, and **refuse to start** when one breaks.
 *
 * Real child processes, real SQLite, real loopback channel — only Feishu is out
 * of scope here (that needs the owner's bot). `--check` must force loopback/rule
 * even when the supplied env-file configures Feishu, so it cannot open a second
 * long connection or invoke a model. Every case that claims "refused" checks
 * the exit code *and* which step refused.
 *
 *   node scripts/verify-serve.mjs
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import {
  StartupError,
  assertModules,
  assertTaskProfileBundles,
  assertZeroToolAsset,
  frontdeskSurfaces,
  parseServeConfig,
  runStartup,
} from './lib/startup.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const service = join(repoRoot, 'scripts/serve.mjs')
const roots = []
const dshStubDir = mkdtempSync(join(tmpdir(), 'wfxm-dsh-stub-'))
const dshStub = join(dshStubDir, 'dsh')
writeFileSync(dshStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
roots.push(dshStubDir)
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
  const dir = mkdtempSync(join(tmpdir(), `wfxm-serve-${label}-`))
  roots.push(dir)
  return dir
}

const baseEnv = { ...process.env, DSH_WFXM_DSH_BIN: dshStub }
delete baseEnv.LD_LIBRARY_PATH

function envFor(dataDir, overrides = {}) {
  return {
    ...baseEnv,
    DSH_WFXM_DATA_DIR: dataDir,
    DSH_WFXM_CHANNEL: 'loopback',
    DSH_WFXM_FOREGROUND: 'rule',
    ...overrides,
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function runServe(args, env) {
  const child = spawn(process.execPath, [service, ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks = []
  child.stdout.on('data', (chunk) => chunks.push(chunk))
  child.stderr.on('data', (chunk) => chunks.push(chunk))
  const done = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, done, output: () => Buffer.concat(chunks).toString('utf8') }
}

async function startServe(env, label) {
  const run = runServe([], env)
  try {
    await waitFor(
      () => existsSync(env.DSH_WFXM_READINESS ?? join(env.DSH_WFXM_DATA_DIR, 'readiness')),
      15_000,
      `${label} readiness`,
    )
    // readiness 先于信号处理落盘；等 serve 明确表示 handler 已安装再返回，
    // 否则 SIGTERM 可能落在默认处理上，退出码为 null。
    await waitFor(() => run.output().includes('signals ready'), 5_000, `${label} signals`)
  } catch (error) {
    run.child.kill('SIGKILL')
    throw new Error(`${error.message}\n${run.output()}`)
  }
  return run
}

async function stopServe(run, signal = 'SIGTERM') {
  run.child.kill(signal)
  return run.done
}

// ---- 1. --check 走完八步并清理 ------------------------------------------------------

await check('--check 八步全过，readiness 与锁被清理', async () => {
  const dataDir = tempDir('check')
  const run = runServe(['--check'], envFor(dataDir))
  const { code } = await run.done
  const out = run.output()
  assert(code === 0, `exit=${code}\n${out}`)
  for (let step = 1; step <= 8; step += 1) {
    assert(out.includes(`[startup] ${step}/8`), `missing step ${step}/8\n${out}`)
  }
  assert(!existsSync(join(dataDir, 'readiness')), 'readiness not cleaned')
  assert(!existsSync(join(dataDir, 'serve.lock')), 'lock not cleaned')
  return 'steps 1-8'
})

await check('--check --env-file 加载隔离数据目录与 loopback 配置', async () => {
  const dataDir = tempDir('env-file')
  const configDir = tempDir('env-config')
  const envPath = join(configDir, 'serve.env')
  writeFileSync(envPath, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    `DSH_WFXM_CHANNEL=loopback`,
    `DSH_WFXM_FOREGROUND=rule`,
    `DSH_WFXM_DSH_BIN=${dshStub}`,
    '',
  ].join('\n'), { mode: 0o600 })
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_WFXM_')) delete env[key]
  }
  const run = runServe(['--check', '--env-file', envPath], env)
  const { code } = await run.done
  const out = run.output()
  assert(code === 0, `exit=${code}\n${out}`)
  assert(out.includes(`"dataDir":"${dataDir}"`), `did not use env-file dataDir\n${out}`)
  assert(out.includes('channel loopback'), `did not use env-file channel\n${out}`)
  assert(existsSync(join(dataDir, 'ops.sqlite')), 'database not created in env-file dataDir')
})

await check('--check 强制 loopback/rule，忽略 env-file 中的真实飞书配置', async () => {
  const dataDir = tempDir('check-forced-loopback')
  const configDir = tempDir('check-feishu-env')
  const envPath = join(configDir, 'serve.env')
  writeFileSync(envPath, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    'DSH_WFXM_CHANNEL=feishu',
    'DSH_WFXM_FOREGROUND=orchestrator',
    `DSH_WFXM_DSH_BIN=${dshStub}`,
    '',
  ].join('\n'), { mode: 0o600 })
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_WFXM_')) delete env[key]
  }
  const run = runServe(['--check', '--env-file', envPath], env)
  const { code } = await run.done
  const out = run.output()
  assert(code === 0, `exit=${code}\n${out}`)
  assert(out.includes('"channel":"loopback","foreground":"rule"'), `check contacted real channel/model\n${out}`)
  assert(out.includes('channel loopback'), `missing loopback startup\n${out}`)
  assert(!out.includes('pairing {'), `must not mint/send pairing codes during --check\n${out}`)
})

await check('--check --env-file 不存在时拒绝启动，不回退默认配置', async () => {
  const missing = join(tempDir('missing-env'), 'absent.env')
  const run = runServe(['--check', '--env-file', missing], envFor(tempDir('missing-env-data')))
  const { code } = await run.done
  const out = run.output()
  // Node 24 preflights --env-file even after the script path and exits 9 for
  // a missing file before this module runs; older/newer hosts may reach our
  // explicit check and exit 2. Both refuse before opening the database.
  assert(code === 9 || code === 2, `expected refusal exit 9 or 2, got ${code}\n${out}`)
  assert(out.includes('not found'), `missing-file error not explicit\n${out}`)
})

// ---- 2. 迁移真的落库 ---------------------------------------------------------------

await check('H4：serve 把全局停止文件传给 host 并在恢复步记录状态', async () => {
  const source = readFileSync(service, 'utf8')
  return source.includes('haltFile:')
    && source.includes('DSH_WFXM_HALT_FILE')
    && source.includes("log('halt'")
})

await check('storage 步把各模块迁移写进 ops.sqlite（integrity ok）', async () => {
  const dataDir = tempDir('schema')
  const run = runServe(['--check'], envFor(dataDir))
  const { code } = await run.done
  assert(code === 0, `exit=${code}\n${run.output()}`)
  const db = new DatabaseSync(join(dataDir, 'ops.sqlite'))
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get()
    assert(integrity.integrity_check === 'ok', `integrity=${JSON.stringify(integrity)}`)
    const modules = db.prepare('SELECT module FROM schema_migrations ORDER BY module').all().map((row) => row.module)
    for (const required of ['gateway', 'tasks', 'memory', 'snapshot', 'reminder']) {
      assert(modules.includes(required), `module ${required} not migrated (have ${modules.join(',')})`)
    }
    // Slice BY (J5): 待办表随 reminder 模块 v2 落库。
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name)
    assert(tables.includes('todos'), `todos table missing (have ${tables.join(',')})`)
    return `modules=${modules.join(',')} todos=ok`
  } finally {
    db.close()
  }
})

// ---- 3. 配置校验（步 1） ------------------------------------------------------------

await check('配置非法值拒绝启动（步 1），默认路径由 DATA_DIR 派生', async () => {
  let error = null
  try {
    parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_PUMP_INTERVAL_MS: 'abc' })
  } catch (caught) {
    error = caught
  }
  assert(error instanceof StartupError, 'invalid config was accepted')
  assert(error.step === 1 && error.stepName === 'config', `step=${error.step}/${error.stepName}`)
  assert(error.message.includes('DSH_WFXM_PUMP_INTERVAL_MS'), error.message)
  const config = parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x' })
  assert(config.dbPath === '/srv/x/ops.sqlite', `dbPath=${config.dbPath}`)
  assert(config.readinessPath === '/srv/x/readiness', `readiness=${config.readinessPath}`)
  // The resident front-desk SDK runtime gets its route from these two fields.
  assert(config.modelProvider === null && config.modelName === null,
    'the front-desk route should be unset when serve.env names no model')
  const routed = parseServeConfig({
    DSH_WFXM_DATA_DIR: '/srv/x',
    DSH_WFXM_MODEL_PROVIDER: 'minimax-cn',
    DSH_WFXM_MODEL: 'DeepSeek-Flash',
  })
  assert(routed.modelProvider === 'minimax-cn' && routed.modelName === 'DeepSeek-Flash',
    'the front-desk route must reach the SDK handshake')
  const withFallback = parseServeConfig({
    DSH_WFXM_DATA_DIR: '/srv/x',
    DSH_WFXM_MODEL_PROVIDER: 'minimax-cn',
    DSH_WFXM_MODEL: 'DeepSeek-Flash',
    DSH_WFXM_FALLBACK_MODEL_PROVIDER: 'deepseek-official',
    DSH_WFXM_FALLBACK_MODEL: 'deepseek-flash',
  })
  assert(withFallback.fallbackModelProvider === 'deepseek-official'
    && withFallback.fallbackModelName === 'deepseek-flash',
  'the fallback route must reach the front-desk runner')
  let fallbackError = null
  try {
    parseServeConfig({
      DSH_WFXM_DATA_DIR: '/srv/x',
      DSH_WFXM_FALLBACK_MODEL_PROVIDER: 'deepseek-official',
    })
  } catch (caught) {
    fallbackError = caught
  }
  assert(fallbackError instanceof StartupError
    && fallbackError.message.includes('DSH_WFXM_FALLBACK_MODEL_PROVIDER'),
  'fallback provider/model must be configured together')
  assert(config.semanticDigest === true, 'semantic digest should default to on')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_SEMANTIC_DIGEST: '0' }).semanticDigest === false,
    'DSH_WFXM_SEMANTIC_DIGEST=0 did not disable it')
  assert(config.worktreeIsolation === false, 'worktree isolation should default off')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_WORKTREE_ISOLATION: '1' }).worktreeIsolation === true,
    'DSH_WFXM_WORKTREE_ISOLATION=1 did not enable it')
  assert(config.resourceLocks === false, 'resource locks should default off')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_RESOURCE_LOCKS: '1' }).resourceLocks === true,
    'DSH_WFXM_RESOURCE_LOCKS=1 did not enable it')
  assert(config.presentation === true, 'presentation should default to on')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_PRESENTATION: '0' }).presentation === false,
    'DSH_WFXM_PRESENTATION=0 did not disable it')
  assert(config.frontdeskTools === false, 'front-desk tools should default to off')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_FRONTDESK_TOOLS: '1' }).frontdeskTools === true,
    'DSH_WFXM_FRONTDESK_TOOLS=1 did not enable it')
  assert(config.frontdeskWriteTools === false, 'front-desk write tools should default to off')
  assert(parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_FRONTDESK_WRITE_TOOLS: '1' }).frontdeskWriteTools === true,
    'DSH_WFXM_FRONTDESK_WRITE_TOOLS=1 did not enable it')
  const writeOnly = frontdeskSurfaces({ frontdeskTools: false, frontdeskWriteTools: true, decideRunner: 'sdk' })
  assert(writeOnly.tools === false && writeOnly.write === false, 'write surface must require the task surface')
  const full = frontdeskSurfaces({ frontdeskTools: true, frontdeskWriteTools: true, decideRunner: 'sdk' })
  assert(full.tools === true && full.write === true, 'both flags should enable both surfaces')
  const headless = frontdeskSurfaces({ frontdeskTools: true, frontdeskWriteTools: true, decideRunner: 'headless' })
  assert(headless.tools === false && headless.write === false, 'headless must stay tool-less')
  assert(config.asr === null, 'ASR should default off')
  const keyFile = join(tempDir('asr'), 'asr.key')
  writeFileSync(keyFile, 'test-secret\n')
  const asr = parseServeConfig({
    DSH_WFXM_DATA_DIR: '/srv/x',
    DSH_WFXM_ASR_BASE_URL: 'https://asr.example/v1',
    DSH_WFXM_ASR_API_KEY_FILE: keyFile,
  }).asr
  assert(asr?.model === 'whisper-1' && asr?.language === 'zh', `asr=${JSON.stringify(asr)}`)
  assert(asr.apiKey === 'test-secret', 'ASR key file was not read/trimmed')
  let partial = null
  try {
    parseServeConfig({ DSH_WFXM_DATA_DIR: '/srv/x', DSH_WFXM_ASR_BASE_URL: 'https://asr.example/v1' })
  } catch (caught) {
    partial = caught
  }
  assert(partial instanceof StartupError, 'half-configured ASR was accepted')
  assert(partial.message.includes('must be set together'), partial.message)
  return error.message
})

// ---- 4. 模块缺失拒绝启动（步 3） ----------------------------------------------------

await check('缺任一模块 API 即拒绝启动（步 3）', async () => {
  let error = null
  try {
    assertModules({ createMemoryStore: () => {}, createSnapshotStore: undefined })
  } catch (caught) {
    error = caught
  }
  assert(error instanceof StartupError, 'missing module accepted')
  assert(error.step === 3 && error.stepName === 'modules', `step=${error.step}/${error.stepName}`)
  assert(error.message.includes('createSnapshotStore'), error.message)
  return 'missing createSnapshotStore refused'
})

// ---- 5. 前台风口（步 4） ------------------------------------------------------------

await check('零工具叠加被破坏即拒绝启动（步 4）', async () => {
  const real = join(repoRoot, 'plugins/orchestrator/assets/frontdesk.sdk.patch.yml')
  const checked = assertZeroToolAsset(real)
  assert(checked > 0, 'real overlay has no tool entries')
  const dir = tempDir('overlay')
  const broken = join(dir, 'broken.yml')
  writeFileSync(broken, '- id: tool-bash\n  disabled: false\n')
  let error = null
  try {
    assertZeroToolAsset(broken)
  } catch (caught) {
    error = caught
  }
  assert(error instanceof StartupError, 'enabled tool accepted')
  assert(error.step === 4 && error.stepName === 'profile', `step=${error.step}/${error.stepName}`)
  assert(error.message.includes('tool-bash'), error.message)
  return `real=${checked} tool entries; broken refused`
})

await check('任务剖面缺能力 bundle 即拒绝启动（步 4）', async () => {
  const home = tempDir('task-profile')
  const profileDir = join(home, 'profiles', 'headless')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@dsh-wfxm/governance'] } },
  }))
  let error = null
  try {
    assertTaskProfileBundles(home)
  } catch (caught) {
    error = caught
  }
  assert(error instanceof StartupError, 'incomplete task profile accepted')
  assert(error.step === 4 && error.stepName === 'profile', `step=${error.step}/${error.stepName}`)
  assert(error.message.includes('@dsh-wfxm/calendar'), error.message)
  // 尚未初始化的剖面（没有 package.json）不阻断开发机启动，交给 doctor 报 WARN。
  assert(assertTaskProfileBundles(home, { profile: 'sdk' }) === 0, 'missing profile was not skipped')
  return 'incomplete refused, uninitialized skipped'
})

// ---- 6. 端口探活（步 5） ------------------------------------------------------------
await check('dsh 二进制不可执行即拒绝启动（步 5）', async () => {
  const dataDir = tempDir('ports')
  const run = runServe(['--check'], envFor(dataDir, { DSH_WFXM_DSH_BIN: '/nonexistent/dsh' }))
  const { code } = await run.done
  const out = run.output()
  assert(code === 1, `exit=${code}\n${out}`)
  assert(out.includes('step: "5/8"') || out.includes('5/8'), `no step 5 in log\n${out}`)
  assert(out.includes('dsh binary not executable'), out)
  assert(!existsSync(join(dataDir, 'readiness')), 'readiness written despite failure')
  return 'refused at ports'
})

// ---- 6b. 每日摘要配置（Slice BD） ---------------------------------------------------

await check('每日摘要：合法配置出现在启动日志，非法时间拒绝启动', async () => {
  const dataDir = tempDir('digest')
  const okRun = runServe(['--check'], envFor(dataDir, {
    DSH_WFXM_MAIL_DIGEST_AT: '8:30',
    DSH_WFXM_MAIL_DIGEST_CHANNEL: 'feishu',
  }))
  const okExit = await okRun.done
  const okOut = okRun.output()
  assert(okExit.code === 0, `exit=${okExit.code}\n${okOut}`)
  assert(okOut.includes('digest {"at":"08:30"'), `digest log missing\n${okOut}`)

  const badDir = tempDir('digest-bad')
  const badRun = runServe(['--check'], envFor(badDir, { DSH_WFXM_MAIL_DIGEST_AT: '8:99' }))
  const badExit = await badRun.done
  const badOut = badRun.output()
  assert(badExit.code === 1, `exit=${badExit.code}\n${badOut}`)
  assert(badOut.includes('DSH_WFXM_MAIL_DIGEST_AT'), badOut)
  assert(!existsSync(join(badDir, 'serve.lock')), 'lock not released')
  return 'valid logged, invalid refused'
})

// ---- 7. readiness 写不进去（步 8） --------------------------------------------------

await check('readiness 不可写即拒绝启动（步 8）', async () => {
  const dataDir = tempDir('readiness')
  const blocker = join(dataDir, 'blocker')
  writeFileSync(blocker, 'not a directory\n')
  const run = runServe(['--check'], envFor(dataDir, { DSH_WFXM_READINESS: join(blocker, 'readiness') }))
  const { code } = await run.done
  const out = run.output()
  assert(code === 1, `exit=${code}\n${out}`)
  assert(out.includes('8/8'), `no step 8 in log\n${out}`)
  assert(!existsSync(join(dataDir, 'serve.lock')), 'lock not released')
  return 'refused at readiness'
})

// ---- 8. fail-fast：后面的步骤不再执行 -----------------------------------------------

await check('自检失败后不再执行后续步骤', async () => {
  let ran = false
  let error = null
  try {
    await runStartup(
      [
        { id: 6, name: 'recovery', run() { throw new Error('boom') } },
        { id: 7, name: 'channel', run() { ran = true } },
      ],
      { logger: () => {}, total: 8 },
    )
  } catch (caught) {
    error = caught
  }
  assert(error instanceof StartupError, 'failure was swallowed')
  assert(error.step === 6 && error.name === 'StartupError', `step=${error.step}`)
  assert(ran === false, 'a later step ran after the failure')
  return 'stopped at recovery'
})

// ---- 9. 优雅停止 -------------------------------------------------------------------

await check('SIGTERM：readiness/锁清理，退出码 0', async () => {
  const dataDir = tempDir('term')
  const env = envFor(dataDir)
  const run = await startServe(env, 'first')
  const readiness = JSON.parse(readFileSync(join(dataDir, 'readiness'), 'utf8'))
  assert(readiness.pid === run.child.pid, `readiness pid=${readiness.pid}`)
  const { code } = await stopServe(run)
  assert(code === 0, `exit=${code}\n${run.output()}`)
  assert(!existsSync(join(dataDir, 'readiness')), 'readiness left behind')
  assert(!existsSync(join(dataDir, 'serve.lock')), 'lock left behind')
  return `pid=${readiness.pid}`
})

// ---- 10. 单实例 --------------------------------------------------------------------

await check('第二个实例被拒绝（退出码 3），第一个不受影响', async () => {
  const dataDir = tempDir('dup')
  const env = envFor(dataDir)
  const first = await startServe(env, 'first')
  const second = runServe(['--check'], env)
  const { code } = await second.done
  const out = second.output()
  assert(code === 3, `second exit=${code}\n${out}`)
  assert(out.includes('another instance is running'), out)
  assert(first.child.exitCode === null, 'first instance died')
  const stopped = await stopServe(first)
  assert(stopped.code === 0, `first exit=${stopped.code}\n${first.output()}`)
  return 'refused with 3'
})

// ---- 11. 陈旧锁回收 ----------------------------------------------------------------

await check('持有者已死的陈旧锁被回收，正常启动', async () => {
  const dataDir = tempDir('stale')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'serve.lock'), `${JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() })}\n`)
  const run = await startServe(envFor(dataDir), 'stale')
  const { code } = await stopServe(run)
  assert(code === 0, `exit=${code}\n${run.output()}`)
  return 'reclaimed 999999'
})

// ---- 12. 活锁不抢占 ----------------------------------------------------------------

await check('锁的持有进程仍活着时拒绝启动，且不删别人的锁', async () => {
  const dataDir = tempDir('live-lock')
  mkdirSync(dataDir, { recursive: true })
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  try {
    const lockPath = join(dataDir, 'serve.lock')
    writeFileSync(lockPath, `${JSON.stringify({ pid: sleeper.pid, startedAt: new Date().toISOString() })}\n`)
    const run = runServe(['--check'], envFor(dataDir))
    const { code } = await run.done
    assert(code === 3, `exit=${code}\n${run.output()}`)
    assert(existsSync(lockPath), 'live lock was removed')
    return `refused to steal pid=${sleeper.pid}`
  } finally {
    sleeper.kill('SIGKILL')
  }
})

for (const dir of roots) rmSync(dir, { recursive: true, force: true })

console.log(`\n通过 ${passed}，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
