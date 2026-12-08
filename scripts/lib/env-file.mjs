/** Minimal KEY=VALUE loader shared by service and doctor. No expansion. */
import { existsSync, readFileSync } from 'node:fs'

export function loadEnvFile(path) {
  const values = {}
  if (path === null || path === undefined || !existsSync(path)) return values
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const index = text.indexOf('=')
    if (index < 1) continue
    const key = text.slice(0, index).trim()
    let value = text.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}
