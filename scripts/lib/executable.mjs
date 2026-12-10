/**
 * Resolve a command name to an absolute executable path (linux PATH semantics).
 *
 * Setup writes the result into `serve.env`; a bare `dsh` would otherwise be
 * resolved against whatever PATH the service inherits later (cron, a different
 * shell, an nvm shim), which can select a different dsh than the one validated
 * during installation.
 */
import { accessSync, constants } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

export function resolveExecutable(name, env = process.env) {
  if (typeof name !== 'string' || name.trim() === '') return null
  if (name.includes('/')) {
    try {
      accessSync(name, constants.X_OK)
      return resolve(name)
    } catch {
      return null
    }
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
}
