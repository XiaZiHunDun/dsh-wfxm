#!/usr/bin/env node
/**
 * Upgrade preflight/backup orchestration tests. Uses an isolated migrated DB,
 * fake service lock/process state and a target directory fixture; no production
 * service, Feishu, model, live migration or real data.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts', 'upgrade.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-upgrade-${label}-`))
  temps.push(dir)
  return dir
}
function assert(ok, message) { if (!ok) throw new Error(message) }
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: ${actual} !== ${expected}`)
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
function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 300_000,
    env: { ...process.env, LD_LIBRARY_PATH: '', ...env },
  })
}
function fixture(label) {
  const dir = temp(label)
  const dataDir = join(dir, 'data')
  const configDir = join(dir, 'config')
  const backupDir = join(dir, 'backups')
  const targetDir = join(dir, 'target')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(targetDir, 'scripts'), { recursive: true })
  writeFileSync(join(targetDir, 'package.json'), JSON.stringify({ name: 'target', version: '999.0.0-1' }))
  writeFileSync(join(targetDir, 'scripts', 'serve.mjs'), 'export {}\n')
  const envFile = join(dir, 'serve.env')
  writeFileSync(envFile, [
    `DSH_WFXM_DATA_DIR=${dataDir}`,
    `DSH_WFXM_CONFIG_DIR=${configDir}`,
    `DSH_WFXM_BACKUP_DIR=${backupDir}`,
    'DSH_WFXM_CHANNEL=loopback',
    'DSH_WFXM_FOREGROUND=rule',
    // The restore drill starts serve with the parent environment, not this
    // test's process env. Keep the dsh stub in the isolated env-file so CI
    // without a global dsh exercises the same path as local development.
    `DSH_WFXM_DSH_BIN=${process.env.DSH_WFXM_DSH_BIN ?? process.execPath}`,
    '',
  ].join('\n'), { mode: 0o600 })
  return { dir, dataDir, configDir, backupDir, targetDir, envFile }
}

try {
  check('preflight is read-only and rejects invalid target only when blocking', () => {
    const f = fixture('preflight')
    const before = JSON.stringify(process.env)
    const result = run(['--env-file', f.envFile, '--target-dir', f.targetDir, '--json'], { HOME: f.dir })
    equal(result.status, 0, `preflight: ${result.stdout}${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'preflight', 'stage')
    assert(report.checks.some((c) => c.id === 'target-dir' && c.status === 'PASS'), 'target pass')
    assert(!report.checks.some((c) => c.id === 'service-stop'), 'no stop in preflight')
    assert(!report.backup, 'no backup in preflight')
    assert(JSON.stringify(process.env) === before, 'parent process env untouched')
    const bad = run(['--env-file', f.envFile, '--target-dir', join(f.dir, 'missing'), '--json'])
    equal(bad.status, 1, 'bad target blocks')
    const badReport = JSON.parse(bad.stdout)
    equal(badReport.ok, false, 'not ok')
  })

  check('apply requires --yes and valid target before stopping anything', () => {
    const f = fixture('yes')
    const result = run(['--apply', '--env-file', f.envFile, '--target-dir', f.targetDir])
    equal(result.status, 2, 'apply without yes exits 2')
    assert(/requires --yes/.test(result.stderr), 'clear safety gate')
    const blocked = run(['--apply', '--yes', '--env-file', f.envFile, '--target-dir', join(f.dir, 'missing')])
    equal(blocked.status, 1, 'invalid target blocks apply')
    assert(!/backup OK/.test(blocked.stdout), 'no backup after blocked preflight')
  })

  // This case needs a real migrated DB and is async only because check() is sync;
  // spawnSync still keeps the test simple.
  check('apply backs up isolated DB, runs restore drill and records old/new paths', () => {
    const f = fixture('apply')
    // Use the current serve startup in a child to create a valid empty DB without
    // opening Feishu or touching owner data.
    const init = spawnSync(process.execPath, [join(root, 'scripts', 'serve.mjs'), '--check'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 180_000,
      env: {
        ...process.env,
        LD_LIBRARY_PATH: '',
        DSH_WFXM_DATA_DIR: f.dataDir,
        DSH_WFXM_CONFIG_DIR: f.configDir,
        DSH_WFXM_CHANNEL: 'loopback',
        DSH_WFXM_FOREGROUND: 'rule',
        DSH_WFXM_DSH_BIN: process.execPath,
      },
    })
    equal(init.status, 0, `init isolated DB: ${init.stdout}${init.stderr}`)
    const unacknowledged = run([
      '--apply', '--yes', '--env-file', f.envFile, '--target-dir', f.targetDir,
    ], { HOME: f.dir })
    equal(unacknowledged.status, 1, 'existing workspace blocks implicit partial backup')
    assert(/preflight blocked/.test(unacknowledged.stderr), 'external data warning shown')
    const result = run([
      '--apply', '--yes', '--ack-external-data', '--env-file', f.envFile,
      '--target-dir', f.targetDir, '--json',
    ], { HOME: f.dir })
    equal(result.status, 0, `apply: ${result.stdout}\n${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.stage, 'ready-for-manual-migration-and-start', 'stops before live migration')
    assert(report.backup?.archive, 'backup archive recorded')
    assert(report.restoreDrill?.status === 'PASS', 'restore drill pass')
    assert(existsSync(report.statePath), 'state file written')
    const state = JSON.parse(readFileSync(report.statePath, 'utf8'))
    equal(state.root, root, 'old root recorded')
    equal(state.targetDir, f.targetDir, 'target recorded')
    assert(state.runbook.some((line) => line.includes('serve.mjs --check')), 'manual migration check listed')
    assert(state.runbook.some((line) => line.startsWith('rollback:')), 'rollback warning listed')
  })
} finally {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed · ${failed} failed`)
if (failed > 0) process.exitCode = 1
