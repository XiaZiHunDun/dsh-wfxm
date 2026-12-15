/**
 * Release asset download shared by `update` and its verification suite.
 *
 * curl first: it honours HTTPS_PROXY/NO_PROXY and retries, while Node's fetch
 * ignores proxy env vars and otherwise stalls until the abort timeout. Large
 * assets are written to `<dest>.part` and resumed (`curl -C -`), so one dropped
 * connection does not throw away a 130 MB transfer.
 */
import { spawnSync } from 'node:child_process'
import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const curlProbe = spawnSync('curl', ['--version'], { encoding: 'utf8', timeout: 10_000 })
export const useCurl = curlProbe.status === 0
// `--retry-all-errors` exists since curl 7.71; keep older curl working.
const curlHelp = useCurl
  ? spawnSync('curl', ['--help', 'all'], { encoding: 'utf8', timeout: 10_000 })
  : null
const curlRetryAll = Boolean(curlHelp?.stdout?.includes('--retry-all-errors'))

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
    const result = spawnSync('curl', [
      '-fL', '-C', '-', '--http1.1', '--retry', '5', '--retry-delay', '2',
      ...(curlRetryAll ? ['--retry-all-errors'] : []),
      '--connect-timeout', '20', '--max-time', '1800', '-o', part, url,
    ], { encoding: 'utf8', timeout: 1_900_000, maxBuffer: 8 * 1024 * 1024 })
    // On failure the .part file stays so the next run resumes instead of
    // starting the whole asset again.
    if (result.status !== 0) throw curlFailure(result, url)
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
