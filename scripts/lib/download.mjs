/**
 * Release asset download shared by `update` and its verification suite.
 *
 * curl first: it honours HTTPS_PROXY/NO_PROXY, while Node's fetch ignores proxy
 * env vars and otherwise stalls until the abort timeout. Large assets are
 * written to `<dest>.part` and resumed (`curl -C -`), so one dropped connection
 * does not throw away a 130 MB transfer.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const curlProbe = spawnSync('curl', ['--version'], { encoding: 'utf8', timeout: 10_000 })
export const useCurl = curlProbe.status === 0

/** The asset loop retries by hand: curl's own --retry restarts a resumed file. */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export function curlFailure(result, url) {
  const code = result.status
  const reasons = {
    6: 'cannot resolve host',
    7: 'cannot connect',
    22: 'HTTP error (missing asset or permission)',
    28: 'timed out',
    33: 'server does not support resuming',
    35: 'TLS handshake failed',
    56: 'connection reset while receiving',
    92: 'HTTP/2 protocol error',
  }
  const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-3).join(' ').slice(-500)
  const reason = code === null ? 'was killed' : `${code}${reasons[code] ? `, ${reasons[code]}` : ''}`
  return new Error(`download failed (curl exit ${reason})${detail ? `: ${detail}` : ` for ${url}`}`)
}

/**
 * @param {string} url
 * @param {string} dest final path; the transfer itself happens in `<dest>.part`
 * @param {{label?: string|null, size?: number|null, log?: (line: string) => void}} options
 */
export async function download(url, dest, { label = null, size = null, log = () => {} } = {}) {
  const humanSize = size === null ? '' : ` (${(size / 1048576).toFixed(1)} MB)`
  const name = label ?? basename(dest)
  log(`downloading ${name}${humanSize}`)
  const part = `${dest}.part`
  rmSync(dest, { force: true })
  if (useCurl) {
    const attempts = 5
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const partial = existsSync(part) ? statSync(part).size : 0
      if (partial > 0) {
        log(`resuming ${name} at ${(partial / 1048576).toFixed(1)} MB (attempt ${attempt})`)
      }
      // No curl --retry/--retry-all-errors here: on a retry curl reopens the
      // output file and can restart from byte 0. A fresh attempt re-reads the
      // .part size, so `-C -` always continues where the last one stopped.
      const result = spawnSync('curl', [
        '-fL', '-C', '-', '--http1.1', '--connect-timeout', '20', '--max-time', '1800',
        '-o', part, url,
      ], { encoding: 'utf8', timeout: 1_900_000, maxBuffer: 8 * 1024 * 1024 })
      if (result.status === 0) break
      if (attempt === attempts) throw curlFailure(result, url)
      sleepSync(2_000)
    }
    renameSync(part, dest)
  } else {
    const response = await fetch(url, {
      headers: { 'user-agent': 'dsh-wfxm-update' },
      signal: AbortSignal.timeout(1_800_000),
    })
    if (!response.ok) {
      throw new Error(
        `download failed: HTTP ${response.status}; if this host needs a proxy, install curl ` +
          '(Node fetch ignores HTTPS_PROXY) or pass --archive',
      )
    }
    const body = Buffer.from(await response.arrayBuffer())
    writeFileSync(dest, body, { mode: 0o600 })
  }
  const bytes = statSync(dest).size
  if (size !== null && bytes !== size) {
    rmSync(dest, { force: true })
    throw new Error(`download truncated: expected ${size} bytes, got ${bytes}`)
  }
  log(`downloaded ${name} (${(bytes / 1048576).toFixed(1)} MB)`)
  return dest
}
