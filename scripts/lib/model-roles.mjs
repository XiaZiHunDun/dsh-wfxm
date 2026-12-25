/**
 * Apply `wfxm.yaml` model roles to the dsh profile patches (docs/16 §2.4).
 *
 * Configuration changes follow one path: edit `wfxm.yaml`, then
 * `wfxm restart`/`wfxm apply`. Upgrade commands never call this module — they
 * only switch the dsh-wfxm version.
 *
 * Mapping matches setup: front desk → `sdk`, task (or the inherited front desk)
 * → `headless`. Only the managed `agent-default-model` block is rewritten; a
 * missing profile or key ref is reported, never guessed.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { readRefsFile, writePrivateFile } from './feishu-config.mjs'
import { keyRefFor } from './model-catalog.mjs'
import { applyModelBlock } from './profile-patch.mjs'
import { backupPathFor } from './wfxm-config.mjs'

function credentialsFor(roles, dshHome) {
  let refs = new Map()
  try {
    refs = readRefsFile(join(dshHome, '.credentials.yaml')).refs
  } catch {
    // An unreadable store is a warning here; the service itself reports it.
  }
  const seen = new Set()
  const out = []
  for (const role of roles) {
    if (!role || typeof role.provider !== 'string') continue
    const ref = String(role.apiKeyRef ?? keyRefFor(role.provider))
    if (seen.has(ref)) continue
    seen.add(ref)
    out.push({ provider: role.provider, ref, present: refs.has(ref) })
  }
  return out
}

/**
 * @returns {{
 *   applied: string[], unchanged: string[], missingProfiles: string[],
 *   credentials: {provider: string, ref: string, present: boolean}[],
 *   configured: boolean
 * }}
 */
/** verify / doctor 用的占位模型（勿写入真实 profile）。 */
export function isVerifyPlaceholderModelRole(role) {
  if (!role || typeof role !== 'object') return false
  return role.provider === 'p' && role.model === 'm'
}

export function applyModelRoles(config, { dshHome }) {
  const frontdesk = config.models?.frontdesk ?? null
  if (!frontdesk) {
    return { applied: [], unchanged: [], missingProfiles: [], credentials: [], configured: false }
  }
  const task = config.models?.task ?? frontdesk
  const targets = [
    { profile: 'sdk', role: frontdesk },
    { profile: 'headless', role: task },
  ]
  const applied = []
  const unchanged = []
  const missingProfiles = []
  for (const { profile, role } of targets) {
    const dir = join(dshHome, 'profiles', profile)
    if (!existsSync(join(dir, 'package.json'))) {
      missingProfiles.push(profile)
      continue
    }
    const patchPath = join(dir, 'cordis.patch.yml')
    const previous = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
    const next = applyModelBlock(previous, role)
    if (next === previous) {
      unchanged.push(profile)
      continue
    }
    if (existsSync(patchPath)) {
      const backup = backupPathFor(patchPath)
      copyFileSync(patchPath, backup)
      chmodSync(backup, 0o600)
    }
    writePrivateFile(patchPath, next, { mode: 0o600 })
    applied.push(profile)
  }
  return {
    applied,
    unchanged,
    missingProfiles,
    credentials: credentialsFor([frontdesk, task], dshHome),
    configured: true,
  }
}

/** Human-readable warnings shared by `config apply` and `service restart`. */
export function modelRoleWarnings(result) {
  const warnings = []
  if (result.missingProfiles.length > 0) {
    warnings.push(`dsh profile 未初始化：${result.missingProfiles.join(', ')}；先运行 wfxm setup --stage profiles`)
  }
  for (const item of result.credentials) {
    if (!item.present) warnings.push(`缺少 key ref ${item.ref}（provider ${item.provider}）；模型调用会失败`)
  }
  return warnings
}
