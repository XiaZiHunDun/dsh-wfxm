/**
 * Managed `agent-default-model` block in a dsh profile's user patch layer
 * (docs/31 S3).
 *
 * `wfxm setup` sets the front-desk and task model roles here. This is the
 * profile's own `cordis.patch.yml` — the layer dsh documents as "your patch
 * layer" — so the shipped profile templates and the plugins' `--patch`
 * overlays stay untouched, and no runtime rebuild is needed.
 *
 * Only the block between the markers is owned by setup. Everything before and
 * after it is preserved byte for byte, so hand-written entries (disabled flags,
 * inserts, `!!js` expressions) survive repeated setup runs.
 */

export const MODEL_BLOCK_BEGIN = '# >>> dsh-wfxm managed: agent-default-model (wfxm setup; edit wfxm.yaml instead)'
export const MODEL_BLOCK_END = '# <<< dsh-wfxm managed: agent-default-model'

/**
 * The headless bundle ships `credentials` disabled. Worker-spawned runs still
 * need the shared store (`$DSH_HOME/.credentials.yaml`, written by the web
 * Models page), otherwise a fresh install fails every task with
 * MISSING_CREDENTIAL. sdk leaves the service enabled, so only headless needs
 * this block.
 */
export const CREDENTIALS_BLOCK_BEGIN = '# >>> dsh-wfxm managed: local credentials (headless bundle disables it)'
export const CREDENTIALS_BLOCK_END = '# <<< dsh-wfxm managed: local credentials'


const SIMPLE_SCALAR = /^[A-Za-z0-9_./:@+-]+$/

function scalar(value) {
  const text = String(value ?? '')
  return SIMPLE_SCALAR.test(text) ? text : JSON.stringify(text)
}

/** Render one managed block for the given role (`provider`/`model` required). */
export function renderModelBlock(role) {
  const lines = [
    MODEL_BLOCK_BEGIN,
    '- id: agent-default-model',
    '  config:',
    `    provider: ${scalar(role.provider)}`,
    `    model: ${scalar(role.model)}`,
  ]
  if (typeof role.baseUrl === 'string' && role.baseUrl.trim() !== '') {
    lines.push(`    baseUrl: ${scalar(role.baseUrl.trim())}`)
  }
  lines.push(MODEL_BLOCK_END)
  return lines.join('\n')
}

/** Locate the managed block; returns `{start, end}` as line indexes. */
function locate(lines) {
  const start = lines.indexOf(MODEL_BLOCK_BEGIN)
  if (start === -1) return null
  const end = lines.indexOf(MODEL_BLOCK_END, start + 1)
  if (end === -1) {
    throw new Error(`managed model block starts at line ${start + 1} but has no end marker; refusing to rewrite`)
  }
  return { start, end }
}

/**
 * Replace the managed block, or append it when absent. The returned text keeps
 * the caller's surrounding content and line endings intact.
 */
export function applyModelBlock(text, role) {
  const block = renderModelBlock(role)
  const source = String(text ?? '')
  const lines = source === '' ? [] : source.replace(/\r\n/g, '\n').split('\n')
  // A trailing newline produces one empty final element; treat it separately so
  // appending does not create a blank line between the old content and block.
  const trailingNewline = lines.length > 0 && lines.at(-1) === ''
  if (trailingNewline) lines.pop()

  const found = locate(lines)
  if (found === null) {
    // A freshly initialized profile ships `[]`, an explicit empty document.
    // Appending entries after it would create a second YAML document, so the
    // empty placeholder is dropped. Comments and other entries are kept.
    const kept = lines.filter((line) => !/^\[\]\s*$/.test(line))
    if (kept.every((line) => line.trim() === '')) return `${block}\n`
    return `${kept.join('\n')}\n\n${block}\n`
  }
  const next = [...lines.slice(0, found.start), ...block.split('\n'), ...lines.slice(found.end + 1)]
  return `${next.join('\n')}\n`
}

/** Any hand-written or managed `- id: credentials` entry. */
export function hasCredentialsEntry(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  return lines.some((line) => /^\s*-\s+id:\s*credentials\s*$/.test(line))
}

function locateCredentials(lines) {
  const start = lines.indexOf(CREDENTIALS_BLOCK_BEGIN)
  if (start === -1) return null
  const end = lines.indexOf(CREDENTIALS_BLOCK_END, start + 1)
  if (end === -1) {
    throw new Error(`managed credentials block starts at line ${start + 1} but has no end marker; refusing to rewrite`)
  }
  return { start, end }
}

/**
 * Enable the local credentials store in a profile patch. A hand-written
 * `- id: credentials` entry is left untouched (the user may have configured
 * `disabled: false` already); only a profile without any entry gets the block.
 */
export function applyCredentialsBlock(text) {
  const block = [
    CREDENTIALS_BLOCK_BEGIN,
    '- id: credentials',
    '  disabled: false',
    CREDENTIALS_BLOCK_END,
  ].join('\n')
  const source = String(text ?? '')
  const lines = source === '' ? [] : source.replace(/\r\n/g, '\n').split('\n')
  const trailingNewline = lines.length > 0 && lines.at(-1) === ''
  if (trailingNewline) lines.pop()

  const found = locateCredentials(lines)
  if (found !== null) {
    const next = [...lines.slice(0, found.start), ...block.split('\n'), ...lines.slice(found.end + 1)]
    return `${next.join('\n')}\n`
  }
  if (hasCredentialsEntry(source)) return source

  const kept = lines.filter((line) => !/^\[\]\s*$/.test(line))
  if (kept.every((line) => line.trim() === '')) return `${block}\n`
  return `${kept.join('\n')}\n\n${block}\n`
}

/** Read back the managed role, or null when the block is missing. */
export function readModelBlock(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const found = locate(lines)
  if (found === null) return null
  const block = lines.slice(found.start, found.end + 1)
  const provider = block.find((line) => /^\s+provider:\s*/.test(line))?.replace(/^\s+provider:\s*/, '').trim()
  const model = block.find((line) => /^\s+model:\s*/.test(line))?.replace(/^\s+model:\s*/, '').trim()
  if (!provider || !model) return null
  return { provider: unquote(provider), model: unquote(model) }
}

function unquote(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    try {
      return JSON.parse(value.startsWith("'") ? `"${value.slice(1, -1).replace(/"/g, '\\"')}"` : value)
    } catch {
      return value.slice(1, -1)
    }
  }
  return value
}
