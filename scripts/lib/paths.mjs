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

/**
 * serve.env used by service/update/config/model. One discovery order for every
 * command avoids "model finds it but service does not" surprises:
 * `DSH_WFXM_ENV_FILE` → `DSH_WFXM_CONFIG_DIR/serve.env` → for each root,
 * `<root>/config/serve.env`, `<root>/serve.env`, `<root>/.wfxm/serve.env` →
 * `~/.config/dsh-wfxm/serve.env`. Returns null when no candidate exists.
 *
 * Callers pass `roots` from most specific to broadest. An installed release at
 * `<app>/dsh-wfxm-<version>` finds the `install.sh` layout by passing
 * `[root, dirname(root), dirname(dirname(root))]` (→ `<app>/config/serve.env`
 * or `<app>/../config/serve.env`), so a non-default install needs no `export`.
 */
export function defaultEnvFile({ env = process.env, roots = [], repoRoot = null } = {}) {
  const explicit = env.DSH_WFXM_ENV_FILE?.trim()
  if (explicit) return resolve(explicit)
  const configDir = env.DSH_WFXM_CONFIG_DIR?.trim()
  if (configDir) {
    const candidate = join(resolve(configDir), 'serve.env')
    if (existsSync(candidate)) return candidate
  }
  // `repoRoot` is the older single-root form; expand it so callers that still
  // pass it also see the install.sh layout one and two levels up.
  const searchRoots = repoRoot === null
    ? roots
    : [repoRoot, dirname(repoRoot), dirname(dirname(repoRoot)), ...roots]
  for (const root of searchRoots) {
    if (!root) continue
    for (const candidate of [
      join(root, 'config', 'serve.env'),
      join(root, 'serve.env'),
      join(root, '.wfxm', 'serve.env'),
    ]) {
      if (existsSync(candidate)) return candidate
    }
  }
  const user = join(userConfigDir(env), 'serve.env')
  return existsSync(user) ? user : null
}

/**
 * `wfxm.yaml` that belongs to the discovered `serve.env`: install layouts keep
 * both in the same directory (`/srv/wfxm/config/serve.env` + `wfxm.yaml`), so a
 * deployment needs neither `DSH_WFXM_CONFIG_DIR` nor `--file`.
 * Precedence: `DSH_WFXM_CONFIG_FILE` → sibling of the resolved env file →
 * `DSH_WFXM_CONFIG_DIR`/XDG config dir.
 */
export function defaultConfigFile({ env = process.env, envFile = null } = {}) {
  const explicit = env.DSH_WFXM_CONFIG_FILE?.trim()
  if (explicit) return resolve(explicit)
  if (envFile) {
    const sibling = join(dirname(resolve(envFile)), 'wfxm.yaml')
    if (existsSync(sibling)) return sibling
  }
  return join(userConfigDir(env), 'wfxm.yaml')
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
