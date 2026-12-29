#!/usr/bin/env node
/**
 * Hermetic acceptance for `dsh-wfxm memory export|import|verify` (docs/36 #6).
 *
 * A local stub HTTP server speaks the agent-rag `/v1/export` + `/v1/import`
 * protocol; the CLI is exercised through scripts/wfxm.mjs so the wiring,
 * checksum verification, file permissions, conflict handling and chain-field
 * checks are all covered without touching production memory.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const cli = join(root, 'scripts', 'wfxm.mjs')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    const ok = await fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'memory-transfer-'))
const tokenFile = join(dir, 'token')
writeFileSync(tokenFile, 'test-token\n', { mode: 0o600 })

const recordV1 = {
  id: 'mem_v1',
  schemaVersion: 1,
  scope: 'project',
  ownerId: 'owner-1',
  projectId: 'proj-1',
  kind: 'decision',
  title: 'dsh-wfxm.doc.aaaa',
  text: '采用 SQLite WAL 作为唯一正本',
  facts: { stage: 1 },
  tags: ['doc:docs/36.md#L10', 'source:doc'],
  source: { kind: 'manual', ref: 'test:v1' },
  confidence: 0.9,
  sensitivity: 'normal',
  status: 'superseded',
  validFrom: '2026-12-01T00:00:00.000Z',
  validTo: '2026-12-31T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  reason: 'revised:mem_v2',
  checksum: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
}
const recordV2 = {
  ...recordV1,
  id: 'mem_v2',
  status: 'confirmed',
  title: 'dsh-wfxm.doc.bbbb',
  text: '采用 SQLite WAL 作为唯一正本（修订）',
  supersedes: ['mem_v1'],
  prevId: 'mem_v1',
  reason: undefined,
  checksum: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
}
delete recordV2.reason
const exportJsonl = `${JSON.stringify(recordV1)}\n${JSON.stringify(recordV2)}\n`
const exportChecksum = createHash('sha256').update(exportJsonl).digest('hex')

let exportRequests = []
let importRequests = []
let forceConflict = false
const server = createServer((request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(`${JSON.stringify(body)}\n`)
  }
  const auth = request.headers.authorization
  if (auth !== 'Bearer test-token') {
    send(401, { error: 'unauthorized' })
    return
  }
  const url = new URL(request.url ?? '/', 'http://localhost')
  if (request.method === 'GET' && url.pathname === '/v1/export') {
    exportRequests.push(url.searchParams.toString())
    send(200, {
      format: 'agent-rag-memory-jsonl',
      version: 1,
      count: 2,
      checksum: exportChecksum,
      jsonl: exportJsonl,
    })
    return
  }
  if (request.method === 'POST' && url.pathname === '/v1/import') {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      importRequests.push(body)
      if (forceConflict && body.force !== true) {
        send(400, { error: 'import conflict: 1 record(s) already exist with a different checksum' })
        return
      }
      if (body.jsonl !== exportJsonl) {
        send(400, { error: 'unexpected jsonl' })
        return
      }
      send(200, body.force === true
        ? { imported: 0, skipped: 1, overwritten: 1 }
        : { imported: 0, skipped: 2, overwritten: 0 })
    })
    return
  }
  send(404, { error: 'not found' })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const envFile = join(dir, 'serve.env')
writeFileSync(envFile, [
  `DSH_WFXM_AGENT_RAG_URL=http://127.0.0.1:${port}`,
  `DSH_WFXM_AGENT_RAG_TOKEN_FILE=${tokenFile}`,
  'DSH_WFXM_AGENT_RAG_OWNER=owner-1',
  '',
].join('\n'))

function run(args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'memory', ...args], {
      cwd: root,
      env,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

try {
  await check('memory export writes verified JSONL with mode 0600', async () => {
    const out = join(dir, 'export.jsonl')
    const result = await run(['export', '--out', out, '--env-file', envFile])
    assert.equal(result.status, 0, result.stderr)
    const payload = JSON.parse(result.stdout)
    const stat = statSync(out)
    return payload.provider === 'agent-rag'
      && payload.exported === 2
      && payload.checksum === exportChecksum
      && readFileSync(out, 'utf8') === exportJsonl
      && (stat.mode & 0o777) === 0o600
      && exportRequests[0].includes('ownerId=owner-1')
  })

  await check('memory export refuses overwrite unless --force and passes scope', async () => {
    const out = join(dir, 'export.jsonl')
    const refused = await run(['export', '--out', out, '--env-file', envFile])
    const forced = await run(['export', '--out', out, '--force', '--scope', 'project', '--env-file', envFile])
    return refused.status === 1
      && refused.stderr.includes('refusing to overwrite')
      && forced.status === 0
      && exportRequests.at(-1).includes('scope=project')
  })

  await check('memory verify accepts a valid chain export and flags corrupt records', async () => {
    const out = join(dir, 'export.jsonl')
    const ok = await run(['verify', '--in', out])
    const payload = JSON.parse(ok.stdout)
    const badPath = join(dir, 'bad.jsonl')
    writeFileSync(badPath, [
      JSON.stringify({ ...recordV2, prevId: 'missing', supersedes: [] }),
      '{not json}',
    ].join('\n'))
    const bad = await run(['verify', '--in', badPath])
    const badPayload = JSON.parse(bad.stdout)
    return ok.status === 0
      && payload.records === 2
      && payload.issues.length === 0
      && bad.status === 1
      && badPayload.issues.some((issue) => issue.includes('missing from supersedes'))
      && badPayload.issues.some((issue) => issue.includes('invalid JSON'))
  })

  await check('memory import is idempotent and passes force for conflicts', async () => {
    const out = join(dir, 'export.jsonl')
    const imported = await run(['import', '--in', out, '--env-file', envFile])
    const payload = JSON.parse(imported.stdout)
    forceConflict = true
    const conflict = await run(['import', '--in', out, '--env-file', envFile])
    const forced = await run(['import', '--in', out, '--force', '--env-file', envFile])
    const forcedPayload = JSON.parse(forced.stdout)
    forceConflict = false
    return imported.status === 0
      && payload.provider === 'agent-rag'
      && payload.imported === 0
      && payload.skipped === 2
      && conflict.status === 1
      && conflict.stderr.includes('import conflict')
      && forced.status === 0
      && forcedPayload.overwritten === 1
      && importRequests[0].force === false
      && importRequests.at(-1).force === true
  })

  await check('memory commands fail clearly without an agent-rag URL', async () => {
    const out = join(dir, 'missing-url.jsonl')
    const result = await run(['export', '--out', out], { ...process.env, HOME: dir })
    return result.status === 1
      && result.stderr.includes('DSH_WFXM_AGENT_RAG_URL is not configured')
      && !existsSync(out)
  })
} finally {
  server.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${pass} passed · ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
