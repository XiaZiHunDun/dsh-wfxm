#!/usr/bin/env node
/**
 * docs/36 #6: unified memory export / import / verify against the agent-rag
 * MemoryService (the long-term memory source of truth).
 *
 *   dsh-wfxm memory export --out <path> [--force] [--env-file <path>]
 *   dsh-wfxm memory import --in <path> [--force] [--env-file <path>]
 *   dsh-wfxm memory verify --in <path>
 *
 * JSONL records keep the agent-rag chain fields (`supersedes`, `prevId`,
 * `validTo`, `tags`, `facts`, `checksum`) untouched; local-only memory_facts
 * fallbacks remain covered by `dsh-wfxm backup`.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

const USAGE = `usage: dsh-wfxm memory <export|import|verify> [options]

commands:
  export --out <path>      Export agent-rag memory as JSONL (mode 0600)
  import --in <path>       Idempotent JSONL import into agent-rag
  verify --in <path>       Check a JSONL export (records + version chain)

options:
  --out <path>             Export destination (refuses to overwrite unless --force)
  --in <path>              Import/verify source JSONL
  --force                  Export: overwrite existing file; import: overwrite checksum conflicts
  --scope user|project     Export only records in that scope
  --owner <id>             Override DSH_WFXM_AGENT_RAG_OWNER
  --url <url>              Override DSH_WFXM_AGENT_RAG_URL
  --token-file <path>      Override DSH_WFXM_AGENT_RAG_TOKEN_FILE
  --env-file <path>        Load KEY=VALUE variables (default ~/.config/dsh-wfxm/serve.env)
  --json                   Machine-readable output (JSON is always printed)
  -h, --help               Show this help
`

const VALUE_FLAGS = new Set(['out', 'in', 'scope', 'owner', 'url', 'token-file', 'env-file'])
const BOOL_FLAGS = new Set(['force', 'json', 'help'])

function fail(message, code = 1) {
  console.error(`memory: ${message}`)
  process.exit(code)
}

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    if (!raw.startsWith('--')) {
      args._.push(raw)
      continue
    }
    const eq = raw.indexOf('=')
    const name = (eq === -1 ? raw.slice(2) : raw.slice(2, eq)).trim()
    if (BOOL_FLAGS.has(name)) {
      args[name] = eq === -1 ? true : raw.slice(eq + 1) !== 'false'
      continue
    }
    if (!VALUE_FLAGS.has(name)) fail(`unknown option --${name} (try --help)`, 2)
    const value = eq === -1 ? argv[++i] : raw.slice(eq + 1)
    if (value === undefined || value.startsWith('--')) fail(`--${name} requires a value`, 2)
    args[name] = value
  }
  return args
}

function parseEnvFile(path) {
  const values = {}
  const content = readFileSync(path, 'utf8')
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (match === null) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    values[match[1]] = value
  }
  return values
}

function loadEnv(args) {
  const explicit = args['env-file'] ?? process.env.DSH_WFXM_ENV_FILE
  const defaultPath = resolve(homedir(), '.config', 'dsh-wfxm', 'serve.env')
  const path = explicit ?? (existsSync(defaultPath) ? defaultPath : null)
  if (path === null) return { ...process.env }
  const absolute = resolve(path)
  if (!existsSync(absolute)) fail(`env file not found: ${absolute}`)
  return { ...process.env, ...parseEnvFile(absolute) }
}

function connection(args, env) {
  const url = (args.url ?? env.DSH_WFXM_AGENT_RAG_URL ?? '').trim().replace(/\/+$/, '')
  if (url === '') {
    fail('DSH_WFXM_AGENT_RAG_URL is not configured; memory export/import targets agent-rag (use --env-file or --url)')
  }
  const tokenFile = args['token-file'] ?? env.DSH_WFXM_AGENT_RAG_TOKEN_FILE
  const token = env.DSH_WFXM_AGENT_RAG_TOKEN
    ?? (tokenFile && existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '')
  const owner = args.owner ?? env.DSH_WFXM_AGENT_RAG_OWNER
  const headers = { accept: 'application/json' }
  if (token !== '') headers.authorization = `Bearer ${token}`
  return { url, owner, headers }
}

async function readJsonResponse(response) {
  const text = await response.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  if (!response.ok) {
    const message = body && typeof body.error === 'string' ? body.error : `HTTP ${response.status}`
    throw new Error(message)
  }
  if (body === null || typeof body !== 'object') throw new Error('response is not valid JSON')
  return body
}

async function commandExport(args, env) {
  if (!args.out) fail('export requires --out <path>', 2)
  if (args.scope !== undefined && args.scope !== 'user' && args.scope !== 'project') {
    fail('--scope must be user or project', 2)
  }
  const { url, owner, headers } = connection(args, env)
  const params = new URLSearchParams()
  if (args.scope !== undefined) params.set('scope', args.scope)
  if (owner !== undefined && owner.trim() !== '') params.set('ownerId', owner.trim())
  const query = params.size > 0 ? `?${params.toString()}` : ''
  const response = await fetch(`${url}/v1/export${query}`, {
    headers,
    signal: AbortSignal.timeout(60_000),
  })
  const body = await readJsonResponse(response)
  if (body.format !== 'agent-rag-memory-jsonl' || typeof body.jsonl !== 'string') {
    throw new Error('unexpected export response format')
  }
  const checksum = createHash('sha256').update(body.jsonl).digest('hex')
  if (checksum !== body.checksum) {
    throw new Error(`export checksum mismatch: header ${String(body.checksum)} != ${checksum}`)
  }
  const out = resolve(args.out)
  if (existsSync(out) && args.force !== true) {
    fail(`refusing to overwrite existing file: ${out} (use --force)`)
  }
  writeFileSync(out, body.jsonl, {
    encoding: 'utf8',
    mode: 0o600,
    flag: args.force === true ? 'w' : 'wx',
  })
  chmodSync(out, 0o600)
  console.log(JSON.stringify({
    provider: 'agent-rag',
    exported: body.count,
    checksum,
    out,
  }, null, 2))
}

async function commandImport(args, env) {
  if (!args.in) fail('import requires --in <path>', 2)
  const source = resolve(args.in)
  if (!existsSync(source)) fail(`import file not found: ${source}`)
  const jsonl = readFileSync(source, 'utf8')
  const { url, headers } = connection(args, env)
  const response = await fetch(`${url}/v1/import`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonl, force: args.force === true }),
    signal: AbortSignal.timeout(60_000),
  })
  const body = await readJsonResponse(response)
  console.log(JSON.stringify({
    provider: 'agent-rag',
    imported: body.imported,
    skipped: body.skipped,
    overwritten: body.overwritten,
  }, null, 2))
}

function isIsoDate(value) {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))
}

function commandVerify(args) {
  if (!args.in) fail('verify requires --in <path>', 2)
  const source = resolve(args.in)
  if (!existsSync(source)) fail(`verify file not found: ${source}`)
  const lines = readFileSync(source, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  const ids = new Set()
  const issues = []
  let records = 0
  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1
    if (line.trim() === '') continue
    records += 1
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      issues.push(`line ${lineNo}: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
      continue
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      issues.push(`line ${lineNo}: record must be an object`)
      continue
    }
    if (record.schemaVersion !== 1) issues.push(`line ${lineNo}: schemaVersion must be 1`)
    if (typeof record.id !== 'string' || record.id.trim() === '') {
      issues.push(`line ${lineNo}: id is required`)
    } else if (ids.has(record.id)) {
      issues.push(`line ${lineNo}: duplicate id ${record.id}`)
    } else {
      ids.add(record.id)
    }
    if (record.scope !== 'user' && record.scope !== 'project') {
      issues.push(`line ${lineNo}: scope must be user or project`)
    }
    if (typeof record.ownerId !== 'string' || record.ownerId.trim() === '') {
      issues.push(`line ${lineNo}: ownerId is required`)
    }
    if (record.scope === 'project' && (typeof record.projectId !== 'string' || record.projectId.trim() === '')) {
      issues.push(`line ${lineNo}: projectId is required for project scope`)
    }
    if (typeof record.kind !== 'string' || record.kind.trim() === '') issues.push(`line ${lineNo}: kind is required`)
    if (typeof record.title !== 'string' || record.title.trim() === '') issues.push(`line ${lineNo}: title is required`)
    if (typeof record.text !== 'string' || record.text.trim() === '') issues.push(`line ${lineNo}: text is required`)
    if (typeof record.confidence !== 'number' || !Number.isFinite(record.confidence)) {
      issues.push(`line ${lineNo}: confidence must be a number`)
    }
    if (!isIsoDate(record.createdAt)) issues.push(`line ${lineNo}: createdAt must be an ISO date`)
    if (!isIsoDate(record.updatedAt)) issues.push(`line ${lineNo}: updatedAt must be an ISO date`)
    if (record.validFrom !== undefined && !isIsoDate(record.validFrom)) {
      issues.push(`line ${lineNo}: validFrom must be an ISO date`)
    }
    if (record.validTo !== undefined && !isIsoDate(record.validTo)) {
      issues.push(`line ${lineNo}: validTo must be an ISO date`)
    }
    if (isIsoDate(record.validFrom) && isIsoDate(record.validTo)
      && Date.parse(record.validTo) <= Date.parse(record.validFrom)) {
      issues.push(`line ${lineNo}: validTo must be later than validFrom`)
    }
    if (record.tags !== undefined) {
      if (!Array.isArray(record.tags) || !record.tags.every((tag) => typeof tag === 'string')) {
        issues.push(`line ${lineNo}: tags must be an array of strings`)
      }
    }
    if (record.supersedes !== undefined) {
      if (!Array.isArray(record.supersedes) || !record.supersedes.every((id) => typeof id === 'string')) {
        issues.push(`line ${lineNo}: supersedes must be an array of strings`)
      }
    }
    if (record.prevId !== undefined && typeof record.prevId !== 'string') {
      issues.push(`line ${lineNo}: prevId must be a string`)
    }
    if (typeof record.prevId === 'string' && Array.isArray(record.supersedes)
      && !record.supersedes.includes(record.prevId)) {
      issues.push(`line ${lineNo}: prevId ${record.prevId} is missing from supersedes`)
    }
  }
  console.log(JSON.stringify({ records, issues }, null, 2))
  if (issues.length > 0) process.exitCode = 1
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true || args._.length === 0) {
    console.log(USAGE)
    process.exit(args.help === true ? 0 : 2)
  }
  const [subcommand] = args._
  if (subcommand === 'verify') {
    commandVerify(args)
    return
  }
  const env = loadEnv(args)
  if (subcommand === 'export') {
    await commandExport(args, env)
    return
  }
  if (subcommand === 'import') {
    await commandImport(args, env)
    return
  }
  fail(`unknown memory command: ${subcommand} (try --help)`, 2)
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
