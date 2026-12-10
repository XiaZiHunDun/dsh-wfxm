#!/usr/bin/env node
/**
 * Release identity and compatibility tests (docs/31 S1).
 *
 * Fixtures only: no network, no real dsh, no owner data. Verifies that every
 * install shape (source/runtime archive, source checkout) exposes one version
 * truth and that incompatible manifests are rejected before an upgrade.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ARTIFACT_SCHEMA,
  DSH_PINNED_VERSION,
  NODE_MIN_VERSION,
  checkManifestCompat,
  compareVersions,
  nodeSatisfies,
  requiredDshVersion,
  requiredNodeFloor,
} from './lib/compat.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const versionScript = join(root, 'scripts', 'version.mjs')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-release-info-${label}-`))
  temps.push(dir)
  return dir
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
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

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`)
}

function runVersion(args) {
  return spawnSync(process.execPath, [versionScript, ...args], {
    cwd: root,
    env: { ...process.env, LD_LIBRARY_PATH: '' },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

try {
  check('release manifest owns version/commit/kind over every lower-priority file', () => {
    const dir = temp('release')
    writeJson(dir, 'release-manifest.json', {
      kind: 'dsh-wfxm-runtime-release', version: '2026.12.10-9', commit: 'deadbeef',
      artifactSchema: 1, platform: 'linux/x64', node: '>=24.9.0', dsh: '0.2.1-rc.2',
    })
    writeJson(dir, 'runtime-manifest.json', { version: '2026.12.09-1', commit: 'old' })
    writeJson(dir, 'package.json', { name: 'x', version: '1.0.0' })
    const info = readReleaseInfo(dir)
    equal(info.version, '2026.12.10-9', 'version')
    equal(info.commit, 'deadbeef', 'commit')
    equal(info.kind, 'runtime', 'kind')
    equal(info.source, 'release-manifest.json', 'source')
    equal(info.platform, 'linux/x64', 'platform')
  })

  check('runtime manifest fills missing fields from release.json/package.json', () => {
    const dir = temp('runtime')
    writeJson(dir, 'runtime-manifest.json', { kind: 'dsh-wfxm-runtime', version: null, commit: null })
    writeJson(dir, 'release.json', { version: '2026.12.08-2', commit: 'cafebabe', runtime: true })
    writeJson(dir, 'package.json', {
      name: 'x',
      dshWfxmRuntime: { kind: 'dsh-wfxm-runtime', node: '>=24.9.0', dsh: '0.2.1-rc.2', verifiedPlatform: 'linux/x64, Node ABI 137' },
    })
    const info = readReleaseInfo(dir)
    equal(info.kind, 'runtime', 'kind')
    equal(info.version, '2026.12.08-2', 'version fallback')
    equal(info.commit, 'cafebabe', 'commit fallback')
    equal(info.platform, 'linux/x64', 'platform normalized from legacy string')
  })

  check('source archive is distinguished from runtime', () => {
    const dir = temp('source')
    writeJson(dir, 'release-manifest.json', {
      kind: 'dsh-wfxm-source-release', version: '2026.12.10-1', commit: 'abc', artifactSchema: 1,
    })
    const info = readReleaseInfo(dir)
    equal(info.kind, 'source', 'kind')
    equal(info.version, '2026.12.10-1', 'version')
  })

  check('plain checkout without git reports kind=checkout and no invented version', () => {
    const dir = temp('checkout')
    writeJson(dir, 'package.json', { name: 'dsh-wfxm', private: true })
    const info = readReleaseInfo(dir)
    equal(info.kind, 'checkout', 'kind')
    equal(info.version, null, 'version')
    equal(info.manifestPath, null, 'manifest path')
  })

  check('git checkout reports nearest tag and commit', () => {
    const dir = temp('git')
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
      return result.stdout.trim()
    }
    git('init', '-q')
    git('config', 'user.email', 'release-info@example.invalid')
    git('config', 'user.name', 'Release Info')
    writeJson(dir, 'package.json', { name: 'dsh-wfxm' })
    git('add', '.')
    git('commit', '-qm', 'init')
    git('tag', 'v2026.12.10-9')
    const info = readReleaseInfo(dir)
    equal(info.version, '2026.12.10-9', 'nearest tag')
    equal(info.commit, git('rev-parse', 'HEAD'), 'commit')
  })

  check('semver helpers compare node and requirement strings', () => {
    equal(compareVersions('24.9.0', '24.11.0'), -1, 'minor order')
    equal(compareVersions('24.11.0', '24.9.0'), 1, 'reverse order')
    equal(compareVersions('0.2.1-rc.2', '0.2.1'), -1, 'prerelease lower than release')
    assert(nodeSatisfies('24.9.0'), '24.9.0 satisfies floor')
    assert(!nodeSatisfies('24.8.9'), '24.8.9 below floor')
    equal(requiredNodeFloor('>=24.9.0 (verified with 24.11.0)'), '24.9.0', 'node floor')
    equal(requiredDshVersion('0.2.1-rc.2 (external runtime prerequisite)'), '0.2.1-rc.2', 'dsh version')
  })

  check('compat rejects wrong schema/platform/node and warns on dsh drift', () => {
    const bad = checkManifestCompat({
      artifactSchema: 99, platform: 'darwin/arm64', node: '>=99.0.0', dsh: DSH_PINNED_VERSION,
    }, { dshVersion: '0.2.1-rc.1', platform: 'linux', arch: 'x64', nodeVersion: '24.11.0' })
    equal(bad.ok, false, 'incompatible manifest')
    const ids = bad.problems.map((problem) => problem.id).sort()
    equal(ids.join(','), 'artifact-schema,dsh,node,platform', 'all problem ids')
    equal(bad.problems.find((problem) => problem.id === 'dsh').level, 'WARN', 'dsh drift is warn')
    const good = checkManifestCompat({
      artifactSchema: ARTIFACT_SCHEMA, platform: 'linux/x64', node: `>=${NODE_MIN_VERSION}`, dsh: DSH_PINNED_VERSION,
    }, { dshVersion: DSH_PINNED_VERSION, platform: 'linux', arch: 'x64', nodeVersion: '24.11.0' })
    equal(good.ok, true, 'matching manifest')
    equal(good.problems.length, 0, 'no problems')
  })

  check('version.mjs --json reports identity and exit code for a release fixture', () => {
    const dir = temp('cli')
    writeJson(dir, 'release-manifest.json', {
      kind: 'dsh-wfxm-runtime-release', version: '2026.12.10-3', commit: 'feedface',
      artifactSchema: 1, platform: 'linux/x64', node: '>=24.9.0', dsh: '0.2.1-rc.2',
    })
    const result = runVersion(['--root', dir, '--json'])
    equal(result.status, 0, `version exit: ${result.stderr}`)
    const report = JSON.parse(result.stdout)
    equal(report.version, '2026.12.10-3', 'version')
    equal(report.kind, 'runtime', 'kind')
    equal(report.ok, true, 'compat ok')
    const text = runVersion(['--root', dir])
    equal(text.status, 0, 'text exit')
    assert(text.stdout.includes('2026.12.10-3'), 'text prints version')
  })

  check('version.mjs rejects unknown arguments with exit 2', () => {
    const result = runVersion(['--nope'])
    equal(result.status, 2, 'unknown argument')
  })

  console.log(`\n${passed} passed · ${failed} failed`)
} finally {
  for (const dir of temps.reverse()) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1
