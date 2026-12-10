/**
 * Single source of truth for runtime compatibility (docs/31 §4.1).
 *
 * Release manifests, `doctor`, `upgrade` and `wfxm version` all compare the
 * environment against these constants instead of hard-coding version strings
 * in each script. Keep this module dependency-free so it can run inside a
 * runtime archive with production-only dependencies.
 *
 * Pinned baseline (docs/31 §八.5): linux/x64 + Node >= 24.9 + dsh 0.2.1-rc.2.
 */

export const NODE_MIN_VERSION = '24.9.0'
export const NODE_VERIFIED_VERSION = '24.11.0'
export const DSH_PINNED_VERSION = '0.2.1-rc.2'
export const ARTIFACT_SCHEMA = 1
export const SUPPORTED_ARTIFACT_SCHEMAS = [1]
export const SUPPORTED_PLATFORM = 'linux/x64'

const VERSION_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/

export function parseVersion(text) {
  const match = String(text ?? '').match(VERSION_RE)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

/** Numeric semver comparison with a conservative prerelease order. */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) throw new Error(`cannot compare versions: ${left} vs ${right}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

/** Extract the `>=x.y.z` floor from manifests such as `>=24.9.0 (verified ...)`. */
export function requiredNodeFloor(requirement) {
  if (!requirement) return null
  const match = String(requirement).match(/(?:>=|>)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
  return match ? match[1] : null
}

/** Extract the pinned/required dsh version from a manifest string. */
export function requiredDshVersion(requirement) {
  if (!requirement) return null
  return String(requirement).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null
}

export function nodeSatisfies(version, minimum = NODE_MIN_VERSION) {
  if (parseVersion(version) === null) return false
  return compareVersions(version, minimum) >= 0
}

export function isSupportedPlatform(platform = process.platform, arch = process.arch) {
  return platform === 'linux' && arch === 'x64'
}

export function describePlatform(platform = process.platform, arch = process.arch) {
  return `${platform}/${arch}`
}

/**
 * Compare an extracted release manifest against the current environment.
 * Returns `{ ok, problems }`; each problem carries `id`, `level` and `message`.
 * A dsh version drift is a WARN because a compatible patch release may work,
 * while a wrong artifact schema/platform/Node floor cannot.
 */
export function checkManifestCompat(manifest, {
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
  dshVersion = null,
} = {}) {
  const problems = []
  if (!manifest) return { ok: true, problems, skipped: true }
  if (manifest.artifactSchema !== undefined && manifest.artifactSchema !== null
    && !SUPPORTED_ARTIFACT_SCHEMAS.includes(manifest.artifactSchema)) {
    problems.push({
      id: 'artifact-schema',
      level: 'FAIL',
      message: `artifact schema ${manifest.artifactSchema} 不在支持范围 ${SUPPORTED_ARTIFACT_SCHEMAS.join(',')}`,
    })
  }
  if (manifest.platform) {
    const [manifestPlatform, manifestArch] = String(manifest.platform).split('/')
    if (manifestPlatform && manifestArch
      && (manifestPlatform !== platform || manifestArch !== arch)) {
      problems.push({
        id: 'platform',
        level: 'FAIL',
        message: `制品平台 ${manifest.platform} 与当前 ${describePlatform(platform, arch)} 不一致`,
      })
    }
  }
  const nodeFloor = requiredNodeFloor(manifest.node)
  if (nodeFloor !== null && !nodeSatisfies(nodeVersion, nodeFloor)) {
    problems.push({
      id: 'node',
      level: 'FAIL',
      message: `需要 Node >= ${nodeFloor}，当前 ${nodeVersion}`,
    })
  }
  const dshRequired = requiredDshVersion(manifest.dsh)
  if (dshRequired !== null && dshVersion !== null && dshVersion !== dshRequired) {
    problems.push({
      id: 'dsh',
      level: 'WARN',
      message: `验证基线为 dsh ${dshRequired}，当前 ${dshVersion}`,
    })
  }
  return {
    ok: problems.every((problem) => problem.level !== 'FAIL'),
    problems,
  }
}

/** Manifest record shared by source/runtime release builders. */
export function compatManifestFields() {
  return {
    artifactSchema: ARTIFACT_SCHEMA,
    node: `>=${NODE_MIN_VERSION} (verified with ${NODE_VERIFIED_VERSION}; linux/x64)`,
    dsh: DSH_PINNED_VERSION,
    platform: SUPPORTED_PLATFORM,
  }
}
