/**
 * Filesystem locations shared by the CLI and maintenance scripts.
 *
 * A source checkout keeps development state under `.wfxm/` so running tests or
 * an ad-hoc `serve` cannot accidentally open the owner's real database. An
 * installed release lives outside its read-only code directory and defaults to
 * the invoking user's XDG data directory. systemd sets DSH_WFXM_DATA_DIR
 * explicitly to /var/lib/dsh-wfxm (docs/16 §三).
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function homeDir(env) {
  return env.HOME?.trim() || homedir()
}

export function userConfigDir(env = process.env) {
  const explicit = env.DSH_WFXM_CONFIG_DIR?.trim()
  if (explicit) return resolve(explicit)
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg ? resolve(xdg, 'dsh-wfxm') : join(homeDir(env), '.config', 'dsh-wfxm')
}

export function userDataRoot(env = process.env) {
  const xdg = env.XDG_DATA_HOME?.trim()
  return xdg ? resolve(xdg, 'dsh-wfxm') : join(homeDir(env), '.local', 'share', 'dsh-wfxm')
}

/** Update receipts/logs and the cached `update --check` result (docs/32 §4.2). */
export function userStateRoot(env = process.env) {
  const explicit = env.DSH_WFXM_STATE_DIR?.trim()
  if (explicit) return resolve(explicit)
  const xdg = env.XDG_STATE_HOME?.trim()
  return xdg ? resolve(xdg, 'dsh-wfxm') : join(homeDir(env), '.local', 'state', 'dsh-wfxm')
}

export function defaultDataDir({ release, repoRoot = sourceRoot, env = process.env } = {}) {
  const explicit = env.DSH_WFXM_DATA_DIR?.trim()
  if (explicit) return resolve(explicit)
  const isRelease = release ?? isReleaseCheckout(repoRoot)
  if (isRelease) return join(userDataRoot(env), 'data')
  return join(repoRoot, '.wfxm', 'serve')
}

export function defaultBackupDir({ release, repoRoot, env = process.env } = {}) {
  const explicit = env.DSH_WFXM_BACKUP_DIR?.trim()
  if (explicit) return resolve(explicit)
  // Keep backups next to the effective data root, including a source checkout
  // with an explicit DSH_WFXM_DATA_DIR from a generated rootless env file.
  const dataDir = defaultDataDir({ release, repoRoot, env })
  return join(dirname(dataDir), 'backups')
}

export function isReleaseCheckout(repoRoot) {
  // release.json is written only by `release prepare`; a normal git checkout
  // must not contain one (and it is excluded from source control).
  return Boolean(repoRoot) && existsSync(join(repoRoot, 'release.json'))
}
