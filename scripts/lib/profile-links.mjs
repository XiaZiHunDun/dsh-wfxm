/**
 * Profile links vs. release pruning (Slice S-BN).
 *
 * dsh profiles (`<DSH_HOME>/profiles/<name>/node_modules/@dsh-wfxm/<pkg>`) hold
 * absolute symlinks into a *versioned* release dir. `update --keep N` prunes old
 * releases, so a link pointing at a pruned version dangles and `doctor` fails
 * (`@dsh-wfxm/knowledge（链接不可解析）`). 2026-12-18 真机: `2026.12.18-6` deploy
 * was rolled back for exactly this, and the same dangling links meant a plain
 * machine restart would have loaded no workspace plugins at all.
 *
 * Two guards live here:
 * - `relinkProfiles` repoints every version-pinned link at `<prefix>/current/...`
 *   (immune to pruning), run right after `switch`.
 * - `referencedReleases` reports which release dirs links still need, so `prune`
 *   can keep them even if relinking was skipped.
 */

import { existsSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** `<prefix>/dsh-wfxm-<version>` → `<version>`, else null. */
export function versionOfReleaseLink(target, prefix) {
  const absolute = resolve(target)
  const base = absolute.slice(prefix.length + 1)
  if (!absolute.startsWith(`${prefix}/`)) return null
  const match = /^dsh-wfxm-(.+)$/.exec(base)
  return match === null ? null : match[1]
}

/** Every `@dsh-wfxm` link under the profiles dir, resolved or not. */
export function listProfileLinks(dshHome) {
  const profilesDir = join(dshHome, 'profiles')
  if (!existsSync(profilesDir)) return []
  const links = []
  for (const profile of readdirSync(profilesDir)) {
    const scope = join(profilesDir, profile, 'node_modules', '@dsh-wfxm')
    if (!existsSync(scope)) continue
    for (const name of readdirSync(scope)) {
      const path = join(scope, name)
      let target = null
      try {
        target = readlinkSync(path)
      } catch {
        continue
      }
      links.push({ profile, name, path, target })
    }
  }
  return links
}

/** Release versions still needed by a profile link (prune must not remove them). */
export function referencedReleases({ dshHome, prefix }) {
  const versions = new Set()
  for (const link of listProfileLinks(dshHome)) {
    const version = versionOfReleaseLink(link.target, prefix)
    if (version !== null) versions.add(version)
  }
  return versions
}

/**
 * Repoint version-pinned links at `<prefix>/current/plugins/<pkg>`. Links that
 * already point at `current` (or anywhere else) are left alone. A missing
 * `current/plugins/<pkg>` keeps the old link: better a stale-but-present module
 * than a link into nothing.
 */
export function relinkProfiles({ dshHome, prefix }) {
  const currentRoot = join(prefix, 'current')
  const relinked = []
  for (const link of listProfileLinks(dshHome)) {
    if (versionOfReleaseLink(link.target, prefix) === null) continue
    const wanted = join(currentRoot, 'plugins', link.name)
    if (!existsSync(wanted)) continue
    unlinkSync(link.path)
    symlinkSync(wanted, link.path, 'dir')
    relinked.push({ profile: link.profile, name: link.name, from: link.target, to: wanted })
  }
  return relinked
}
