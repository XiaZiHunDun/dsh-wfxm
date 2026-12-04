#!/usr/bin/env node
/**
 * docs/29 P1+P2 acceptance: incidents table, refs, stats, evidence bundles and
 * the host-side recording boundary.
 *
 * Runs hermetically: real SQLite, a stub executor and a temp data dir. No
 * network, no model, no dsh process.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..', '..')

for (const pkg of ['gateway', 'host']) {
  const libFile = join(root, 'plugins', pkg, 'lib', 'index.js')
  const srcFile = join(root, 'plugins', pkg, 'src', 'index.ts')
  const stale = !existsSync(libFile) || statSync(libFile).mtimeMs < statSync(srcFile).mtimeMs
  if (stale) {
    const tsc = join(root, 'plugins', 'executor', 'node_modules', 'typescript', 'bin', 'tsc')
    execFileSync(process.execPath, [tsc, '-p', join(root, 'plugins', pkg, 'tsconfig.json')], {
      stdio: 'inherit',
    })
  }
}

const {
  buildIncidentBundle,
  createGatewayStore,
  incidentRefFrom,
  writeIncidentBundle,
} = await import('@dsh-wfxm/gateway')
const { createWfxmHost } = await import('@dsh-wfxm/host')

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
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'incidents-'))
const store = createGatewayStore(join(dir, 'incidents.sqlite'))

await check('P1-1: an incident gets a short ref and a stable row', () => {
  const inboxId = '01a24007-27ed-7d5d-a511-149e1ca1236a'
  const incident = store.recordIncident({
    surface: 'ingress',
    errorCode: 'rate-limited',
    summary: '接入未处理：rate-limited',
    inboxId,
    msgId: 'om_1',
    chatId: 'oc_1',
    threadId: 'th_1',
  })
  const loaded = store.getIncident(incident.ref)
  return incident.ref === incidentRefFrom(inboxId)
    && incident.status === 'open'
    && incident.reportedBy === 'auto'
    && loaded !== null
    && loaded.summary === incident.summary
})

await check('P1-1: a colliding ref is extended, never overwritten', () => {
  const inboxId = '01a24007-27ed-7d5d-a511-149e1ca1236a'
  const second = store.recordIncident({
    surface: 'route',
    summary: '第二次失败',
    inboxId,
  })
  const third = store.recordIncident({
    surface: 'task',
    summary: '第三次失败',
    ref: second.ref,
  })
  return second.ref !== third.ref
    && second.ref.startsWith(incidentRefFrom(inboxId))
    && third.ref.startsWith(second.ref)
    && store.listIncidents().length === 3
})

await check('P1-1: filters and stats group by code and surface', () => {
  const all = store.listIncidents({ limit: 10 })
  const ingress = store.listIncidents({ surface: 'ingress' })
  const stats = store.incidentStats()
  return all.length === 3
    && ingress.length === 1
    && stats.total === 3
    && stats.open === 3
    && stats.byCode.some((item) => item.key === 'rate-limited' && item.count === 1)
    && stats.bySurface.some((item) => item.key === 'task' && item.count === 1)
})

await check('P1-1: status transitions and bundle paths persist', () => {
  const [first] = store.listIncidents({ limit: 1 })
  const acked = store.resolveIncident({ ref: first.ref, status: 'ack', actor: 'owner' })
  const resolved = store.resolveIncident({ ref: first.ref, status: 'resolved', actor: 'owner' })
  const bundled = store.setIncidentBundle(first.ref, '/tmp/example.json')
  return acked.status === 'ack'
    && resolved.status === 'resolved'
    && resolved.resolvedAt !== null
    && resolved.resolvedBy === 'owner'
    && bundled.bundlePath === '/tmp/example.json'
})

await check('P1-2: the bundle is redacted and keeps the identity chain', () => {
  const incident = store.recordIncident({
    surface: 'model',
    errorCode: 'auth-failed',
    summary: 'provider key=AKIAABCDEFGHIJKLMNOP rejected',
    inboxId: '01a24007-0000-0000-0000-000000000001',
    taskId: 'task_1',
    traceId: 'trace_1',
  })
  const bundle = buildIncidentBundle({
    incident,
    inbox: {
      id: '01a24007-0000-0000-0000-000000000001',
      kind: 'message',
      content: { text: 'please use key=AKIAABCDEFGHIJKLMNOP' },
      chatId: 'oc_1',
      threadId: 'th_1',
      msgId: 'om_2',
      replyToMsgId: null,
      receivedAt: '2026-12-04T00:00:00.000Z',
    },
    routeDecisions: [{ action: 'accept', reason: 'route ok' }],
    traceEvents: [{ event: 'model.request', error: { code: 'auth-failed', message: 'password=hunter2hunter2' } }],
    error: { code: 'auth-failed', message: 'password=hunter2hunter2', retryable: false },
  })
  const text = JSON.stringify(bundle)
  return bundle.ref === incident.ref
    && bundle.identity.inboxId === incident.inboxId
    && bundle.identity.taskId === 'task_1'
    && bundle.error.code === 'auth-failed'
    && !text.includes('AKIAABCDEFGHIJKLMNOP')
    && !text.includes('hunter2hunter2')
    && text.includes('[redacted:')
})

await check('P1-2: bundle files are owner-only and readable JSON', () => {
  const incident = store.listIncidents({ limit: 1 })[0]
  const file = writeIncidentBundle(join(dir, 'bundles'), incident.ref, { ref: incident.ref })
  const mode = statSync(file).mode & 0o777
  return existsSync(file)
    && mode === 0o600
    && existsSync(join(dir, 'bundles'))
})

// ---- host boundary: an unpaired message is an ingress incident + bundle ------

const hostDir = mkdtempSync(join(tmpdir(), 'incidents-host-'))
const host = createWfxmHost({
  dbPath: join(hostDir, 'ops.sqlite'),
  executor: async () => ({ status: 'succeeded', summary: 'unused' }),
  incidents: { dir: join(hostDir, 'incidents') },
})

await check('P1-2: host records an ingress failure and writes its bundle', async () => {
  await host.ingest({
    channelId: 'feishu',
    msgId: 'evt_unpaired',
    externalUserId: 'ou_stranger',
    content: { text: 'key=AKIAABCDEFGHIJKLMNOP' },
    chatId: 'oc_main',
  })
  const rows = host.stores.gateway.listIncidents()
  const incident = rows[0]
  const bundlePath = incident?.bundlePath ?? ''
  const bundle = bundlePath === '' || !existsSync(bundlePath)
    ? null
    : JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(bundlePath, 'utf8')))
  const text = bundle === null ? '' : JSON.stringify(bundle)
  return rows.length === 1
    && incident.surface === 'ingress'
    && incident.errorCode === 'unpaired'
    && incident.severity === 'warn'
    && bundle !== null
    && bundle.identity.inboxId === incident.inboxId
    && !text.includes('AKIAABCDEFGHIJKLMNOP')
    && (statSync(bundlePath).mode & 0o777) === 0o600
})

host.close()
store.close()

console.log(`\nincidents: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
