/**
 * One read path for release identity (docs/31 §4.1).
 *
 * Priority: release-manifest.json → runtime-manifest.json → release.json →
 * package.json. The first source that exists owns `version`/`commit`; lower
 * priority files only fill fields the owner omitted. A plain source checkout
 * falls back to git so `wfxm version` never prints `unknown` for a real repo.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function normalizePlatform(value) {
  if (!value) return null
  const match = String(value).match(/[a-z0-9]+\/[a-z0-9_]+/i)
  return match ? match[0] : null
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, LD_LIBRARY_PATH: '' },
  })
  return result.status === 0 ? (result.stdout ?? '').trim() : null
}

function finish(info) {
  info.platform = normalizePlatform(info.platform)
  return info
}

/**
 * @param {string} root directory containing package.json or a release manifest
 * @returns {{
 *   root: string, version: string|null, commit: string|null,
 *   kind: 'runtime'|'source'|'checkout', platform: string|null,
 *   node: string|null, dsh: string|null, artifactSchema: number|null,
 *   manifestPath: string|null, source: string
 * }}
 */
export function readReleaseInfo(root) {
  const dir = resolve(root)
  const releaseManifest = readJson(join(dir, 'release-manifest.json'))
  const runtimeManifest = readJson(join(dir, 'runtime-manifest.json'))
  const releaseJson = readJson(join(dir, 'release.json'))
  const pkg = readJson(join(dir, 'package.json')) ?? {}
  const runtimeBlock = pkg.dshWfxmRuntime ?? null
  const base = {
    root: dir,
    version: null,
    commit: null,
    kind: 'checkout',
    platform: null,
    node: null,
    dsh: null,
    artifactSchema: null,
    manifestPath: null,
    source: 'package.json',
  }

  if (releaseManifest) {
    const kind = releaseManifest.kind === 'dsh-wfxm-runtime-release'
      ? 'runtime'
      : releaseManifest.kind === 'dsh-wfxm-source-release' ? 'source' : 'source'
    return finish({
      ...base,
      kind,
      version: releaseManifest.version ?? null,
      commit: releaseManifest.commit ?? null,
      platform: releaseManifest.platform ?? null,
      node: releaseManifest.node ?? null,
      dsh: releaseManifest.dsh ?? null,
      artifactSchema: releaseManifest.artifactSchema ?? null,
      manifestPath: join(dir, 'release-manifest.json'),
      source: 'release-manifest.json',
    })
  }

  if (runtimeManifest) {
    return finish({
      ...base,
      kind: 'runtime',
      version: runtimeManifest.version ?? releaseJson?.version ?? pkg.version ?? null,
      commit: runtimeManifest.commit ?? releaseJson?.commit ?? runtimeBlock?.commit ?? null,
      platform: runtimeManifest.platform ?? runtimeBlock?.verifiedPlatform ?? null,
      node: runtimeManifest.node ?? runtimeBlock?.node ?? null,
      dsh: runtimeManifest.dsh ?? runtimeBlock?.dsh ?? null,
      artifactSchema: runtimeManifest.artifactSchema ?? null,
      manifestPath: join(dir, 'runtime-manifest.json'),
      source: 'runtime-manifest.json',
    })
  }

  if (releaseJson?.runtime || (pkg.version && runtimeBlock)) {
    return finish({
      ...base,
      kind: 'runtime',
      version: releaseJson?.version ?? runtimeBlock?.version ?? pkg.version ?? null,
      commit: releaseJson?.commit ?? runtimeBlock?.commit ?? null,
      platform: runtimeBlock?.verifiedPlatform ?? null,
      node: runtimeBlock?.node ?? null,
      dsh: runtimeBlock?.dsh ?? null,
      artifactSchema: runtimeBlock?.artifactSchema ?? null,
      manifestPath: releaseJson ? join(dir, 'release.json') : join(dir, 'package.json'),
      source: releaseJson ? 'release.json' : 'package.json',
    })
  }

  const info = finish({
    ...base,
    version: pkg.version ?? null,
    commit: runtimeBlock?.commit ?? null,
    kind: 'checkout',
  })
  if (existsSync(join(dir, '.git'))) {
    info.commit = git(dir, ['rev-parse', 'HEAD']) ?? info.commit
    const tag = git(dir, ['describe', '--tags', '--abbrev=0'])
    info.version = tag === null ? info.version : tag.replace(/^v/, '')
    if (git(dir, ['status', '--porcelain']) !== '') info.source = 'git+dirty'
  }
  return info
}
