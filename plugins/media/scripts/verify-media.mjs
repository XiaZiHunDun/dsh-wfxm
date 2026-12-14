#!/usr/bin/env node
/**
 * docs/25 H-5 / H-6: image understanding and generation.
 *
 * Every case uses an injected fetch; no MiniMax key and no network are needed.
 * Run: node plugins/media/scripts/verify-media.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  MediaError,
  mediaDay,
  readMediaConfig,
  shanghaiDayStartIso,
} from '../lib/model.js'
import { requestJson } from '../lib/client.js'
import { assertPublicHttps, sniffImage, stripThinking, understandImage } from '../lib/understand.js'
import {
  buildGenerateBody,
  generateImage,
} from '../lib/generate.js'
import {
  buildGoogleBody,
  buildMinimaxBody,
  buildOpenAiBody,
  PROVIDER_DEFAULTS,
} from '../lib/providers.js'
import { createMediaStore } from '../lib/store.js'
import { MEDIA_TOOL_RISK, registerMediaTools } from '../lib/tools.js'
import { apply, name as pluginName } from '../lib/index.js'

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

const ROOT = mkdtempSync(join(tmpdir(), 'media-'))
const NOW = new Date('2026-12-03T04:00:00.000Z')
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function config(overrides = {}) {
  return {
    provider: 'minimax',
    apiKey: 'test-key',
    apiKeyRef: 'IMAGE_API_KEY',
    baseUrl: 'https://api.minimaxi.com',
    imageModel: 'image-01',
    understandModel: 'MiniMax-M3',
    mediaDir: join(ROOT, 'media'),
    dailyUnits: 100,
    mode: 'workspace',
    readRoots: [ROOT],
    now: () => NOW,
    ...overrides,
  }
}

function requestOptions(overrides = {}) {
  return {
    provider: 'minimax',
    apiKey: 'k',
    baseUrl: 'https://api.minimaxi.com',
    timeoutMs: 1000,
    ...overrides,
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, body: init?.body === undefined ? null : JSON.parse(init.body) })
    return handler(url, init, calls.length)
  }
  impl.calls = calls
  return impl
}

async function expectCode(code, fn) {
  try {
    await fn()
    return false
  } catch (error) {
    return error instanceof MediaError && error.code === code
  }
}

await check('unconfigured key fails visibly', () => expectCode('unconfigured', () => requestJson(
  '/v1/image_generation',
  {},
  requestOptions({ apiKey: null }),
)))

await check('unconfigured base URL fails visibly for a custom gateway', () => expectCode('unconfigured', () => requestJson(
  '/v1/images/generations',
  {},
  requestOptions({ provider: 'openai-compatible', baseUrl: '' }),
)))

await check('provider quota code 1008 maps to media quota', () => expectCode('quota', () => requestJson(
  '/v1/image_generation',
  {},
  requestOptions({
    fetchImpl: async () => jsonResponse({ base_resp: { status_code: 1008, status_msg: 'no balance' } }),
  }),
)))

await check('generic provider maps HTTP 401/429/500 without a MiniMax envelope', async () => (
  await expectCode('auth', () => requestJson('/v1/images/generations', {}, requestOptions({
    provider: 'openai',
    baseUrl: 'https://api.openai.com',
    fetchImpl: async () => jsonResponse({ error: { message: 'bad key' } }, 401),
  })))
  && await expectCode('rate-limited', () => requestJson('/v1/images/generations', {}, requestOptions({
    provider: 'openai',
    baseUrl: 'https://api.openai.com',
    retries: 0,
    fetchImpl: async () => jsonResponse({ error: { message: 'slow down' } }, 429),
  })))
  && await expectCode('provider-error', () => requestJson('/v1beta/models/x:generateContent', {}, requestOptions({
    provider: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com',
    retries: 0,
    fetchImpl: async () => jsonResponse({ error: {} }, 500),
  })))
))

await check('shanghai day boundary is 16:00Z of the previous day', () => (
  mediaDay(new Date('2026-12-02T17:30:00.000Z')) === '2026-12-03'
  && shanghaiDayStartIso(new Date('2026-12-03T04:00:00.000Z')) === '2026-12-02T16:00:00.000Z'
))

await check('PNG / JPEG / WebP sniffing', () => (
  sniffImage(PNG)?.extension === 'png'
  && sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0x00]))?.extension === 'jpg'
  && sniffImage(Buffer.from('RIFF0000WEBP', 'ascii'))?.extension === 'webp'
  && sniffImage(Buffer.from('GIF89a', 'ascii')) === null
))

await check('generate body follows the documented contract', () => {
  const body = buildGenerateBody({
    model: 'image-01', prompt: 'a cat', aspectRatio: '16:9', n: 2,
  })
  return body.model === 'image-01'
    && body.prompt === 'a cat'
    && body.aspect_ratio === '16:9'
    && body.n === 2
    && body.response_format === 'base64'
    && body.style === undefined
    && body.subject_reference === undefined
})

await check('generate writes a generated file under media/<day>/', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    data: { image_base64: [PNG.toString('base64')] },
    metadata: { failed_count: '0', success_count: '1' },
    base_resp: { status_code: 0, status_msg: 'success' },
  }))
  const result = await generateImage({ args: { prompt: 'a cat' }, config: config(), fetchImpl })
  const file = result.files[0]
  return result.model === 'image-01'
    && file !== undefined
    && file.path.startsWith(join(config().mediaDir, mediaDay(NOW)))
    && existsSync(file.path)
    && statSync(file.path).size === PNG.length
    && (statSync(file.path).mode & 0o777) === 0o600
    && fetchImpl.calls[0].url === 'https://api.minimaxi.com/v1/image_generation'
    && fetchImpl.calls[0].init.headers.authorization === 'Bearer test-key'
})

await check('provider bodies follow each documented contract', () => {
  const openai = buildOpenAiBody({ model: 'gpt-image-1', prompt: 'a cat', aspectRatio: '9:16', n: 1 })
  const google = buildGoogleBody({ model: 'gemini-2.5-flash-image', prompt: 'a cat', aspectRatio: '16:9', n: 1 })
  const minimax = buildMinimaxBody({ model: 'image-01', prompt: 'a cat', aspectRatio: '1:1', n: 1 })
  return openai.size === '1024x1536'
    && openai.response_format === 'b64_json'
    && !('aspect_ratio' in openai)
    && google.generationConfig.responseModalities.join(',') === 'TEXT,IMAGE'
    && google.contents[0].parts[0].text.includes('16:9')
    && minimax.response_format === 'base64'
    && PROVIDER_DEFAULTS.google.chatPath === '/v1beta/openai/chat/completions'
    && PROVIDER_DEFAULTS.openai.imagePath('gpt-image-1') === '/v1/images/generations'
})

await check('openai provider posts to /v1/images/generations and writes files', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ data: [{ b64_json: PNG.toString('base64') }] }))
  const result = await generateImage({
    args: { prompt: 'a cat', aspectRatio: '9:16' },
    config: config({ provider: 'openai', baseUrl: 'https://api.openai.com', imageModel: 'gpt-image-1' }),
    fetchImpl,
  })
  const call = fetchImpl.calls[0]
  return result.provider === 'openai'
    && result.files.length === 1
    && call.url === 'https://api.openai.com/v1/images/generations'
    && call.body.size === '1024x1536'
    && call.body.response_format === 'b64_json'
})

await check('google provider loops n times over :generateContent', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }],
  }))
  const result = await generateImage({
    args: { prompt: 'a cat', n: 2, aspectRatio: '16:9' },
    config: config({
      provider: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com',
      imageModel: 'gemini-2.5-flash-image',
    }),
    fetchImpl,
  })
  return result.provider === 'google'
    && result.files.length === 2
    && fetchImpl.calls.length === 2
    && fetchImpl.calls[0].url.includes(':generateContent')
    && fetchImpl.calls[0].init.headers['x-goog-api-key'] === 'test-key'
})

await check('minimax-only features are rejected on other providers', async () => (
  await expectCode('invalid-input', () => generateImage({
    args: { prompt: 'a cat', style: '漫画' },
    config: config({ provider: 'openai' }),
    fetchImpl: fakeFetch(() => jsonResponse({})),
  }))
  && await expectCode('invalid-input', () => generateImage({
    args: { prompt: 'a cat', aspectRatio: '21:9' },
    config: config({ provider: 'openai' }),
    fetchImpl: fakeFetch(() => jsonResponse({})),
  }))
  && await expectCode('invalid-input', () => generateImage({
    args: { prompt: 'a cat', referencePath: join(ROOT, 'ref.png') },
    config: config({ provider: 'google' }),
    fetchImpl: fakeFetch(() => jsonResponse({})),
  }))
))

await check('generate rejects style on image-01', () => expectCode('invalid-input', () => generateImage({
  args: { prompt: 'a cat', style: '漫画' },
  config: config(),
  fetchImpl: fakeFetch(() => jsonResponse({})),
})))

await check('generate rejects prompt over 1500 chars', () => expectCode('invalid-input', () => generateImage({
  args: { prompt: 'x'.repeat(1501) },
  config: config(),
  fetchImpl: fakeFetch(() => jsonResponse({})),
})))

await check('generate rejects n > 4', () => expectCode('invalid-input', () => generateImage({
  args: { prompt: 'a cat', n: 5 },
  config: config(),
  fetchImpl: fakeFetch(() => jsonResponse({})),
})))

await check('content safety failure maps to content-blocked', () => expectCode('content-blocked', () => generateImage({
  args: { prompt: 'a cat' },
  config: config(),
  fetchImpl: fakeFetch(() => jsonResponse({
    data: { image_base64: [] },
    metadata: { failed_count: '1' },
    base_resp: { status_code: 0, status_msg: 'success' },
  })),
})))

await check('understand sends a data URL and returns text', async () => {
  const dir = join(ROOT, 'pics')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'cat.png')
  writeFileSync(file, PNG)
  const fetchImpl = fakeFetch(() => jsonResponse({
    choices: [{ message: { content: '一只白色的猫。' } }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
    base_resp: { status_code: 0, status_msg: 'success' },
  }))
  const result = await understandImage({
    source: { kind: 'path', value: file },
    question: '这是什么？',
    config: config(),
    fetchImpl,
  })
  const body = fetchImpl.calls[0].body
  const imagePart = body.messages[0].content.find((part) => part.type === 'image_url')
  return result.text === '一只白色的猫。'
    && result.usage.inputTokens === 12
    && imagePart.image_url.url.startsWith('data:image/png;base64,')
    && body.model === 'MiniMax-M3'
})

await check('M3 inline thinking is stripped from the answer', () => (
  stripThinking('<think>secret reasoning</think>\n\n一只红苹果。') === '一只红苹果。'
  && stripThinking('<thinking>a</thinking>答案') === '答案'
  && stripThinking('<think>unfinished') === ''
))

await check('understand rejects a path outside the allowed roots', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'media-outside-'))
  const file = join(outside, 'secret.png')
  writeFileSync(file, PNG)
  return expectCode('invalid-image', () => understandImage({
    source: { kind: 'path', value: file },
    question: '',
    config: config({ readRoots: [join(ROOT, 'pics')] }),
    fetchImpl: fakeFetch(() => jsonResponse({})),
  }))
})

await check('understand rejects private / non-https URLs', () => (
  expectCode('invalid-input', async () => assertPublicHttps('http://example.com/a.png'))
  && expectCode('invalid-input', async () => assertPublicHttps('https://127.0.0.1/a.png'))
  && assertPublicHttps('https://cdn.example.com/a.png') === 'https://cdn.example.com/a.png'
))

await check('understand rejects images over 10MB', async () => {
  const dir = join(ROOT, 'large')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'big.png')
  writeFileSync(file, Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]))
  return expectCode('invalid-image', () => understandImage({
    source: { kind: 'path', value: file },
    question: '',
    config: config({ readRoots: [dir] }),
    fetchImpl: fakeFetch(() => jsonResponse({})),
  }))
})

function captureTools(deps) {
  const tools = new Map()
  registerMediaTools({ tools: { register: (tool) => tools.set(tool.name, tool) } }, deps)
  return tools
}

await check('tool registration carries risk baselines for both tools', () => {
  const store = createMediaStore(':memory:')
  const tools = captureTools({ config: config(), store })
  const ok = MEDIA_TOOL_RISK.image_understand === 'R0'
    && MEDIA_TOOL_RISK.image_generate === 'R1'
    && tools.has('image_understand')
    && tools.has('image_generate')
  store.close()
  return ok
})

await check('TOOL_ONLY=none registers no media tools', () => {
  const store = createMediaStore(':memory:')
  const tools = captureTools({ config: config(), store, only: ['none'] })
  const ok = tools.size === 0
  store.close()
  return ok
})

await check('daily quota blocks the next call before the provider is reached', async () => {
  const dbPath = join(ROOT, 'quota.sqlite')
  const store = createMediaStore(dbPath)
  store.recordUsage({ kind: 'generate', model: 'image-01', units: 1, status: 'ok', now: NOW })
  const fetchImpl = fakeFetch(() => jsonResponse({ data: { image_base64: [PNG.toString('base64')] } }))
  const tools = captureTools({ config: config({ dailyUnits: 1 }), store, fetchImpl })
  const blocked = await expectCode('daily-limit', () => tools.get('image_generate').execute({ prompt: 'a cat' }))
  const audit = new Database(dbPath, { readonly: true })
  const failed = audit.prepare("SELECT COUNT(*) AS n FROM media_usage WHERE status='failed' AND error_code='daily-limit'").get()
  audit.close()
  store.close()
  return blocked && fetchImpl.calls.length === 0 && failed.n === 1
})

await check('outbox mode enqueues a say/image row with the turn thread', async () => {
  const store = createMediaStore(':memory:')
  const enqueued = []
  const inbox = {
    id: 'i1', threadId: 't1', msgId: 'm1', replyToMsgId: null,
    content: { externalMsgId: 'om_1' },
  }
  const gateway = {
    getInbox: (id) => (id === 'i1' ? inbox : null),
    listInbox: ({ threadId }) => (threadId === 't1' ? [inbox] : []),
    enqueueOutbox: (input) => {
      enqueued.push(input)
      return { id: `o${enqueued.length}` }
    },
  }
  const fetchImpl = fakeFetch(() => jsonResponse({
    data: { image_base64: [PNG.toString('base64')] },
    metadata: { failed_count: '0' },
    base_resp: { status_code: 0, status_msg: 'success' },
  }))
  const tools = captureTools({
    config: config({ mode: 'outbox' }),
    store,
    gateway,
    fetchImpl,
  })
  const result = await tools.get('image_generate').execute({
    prompt: 'a cat',
    caption: '画好了',
    turnId: 'i1',
  })
  const row = enqueued[0]
  const audit = store.sumUnitsSince('2000-01-01T00:00:00.000Z')
  store.close()
  return result.outboxIds.length === 1
    && row.topic === 'say'
    && row.payload.kind === 'image'
    && row.payload.fileName === result.files[0].name
    && row.payload.text === '画好了'
    && row.threadId === 't1'
    && row.replyToMsgId === 'om_1'
    && audit === 1
})

await check('workspace mode returns paths without touching the outbox', async () => {
  const store = createMediaStore(':memory:')
  const fetchImpl = fakeFetch(() => jsonResponse({
    data: { image_base64: [PNG.toString('base64')] },
    metadata: { failed_count: '0' },
    base_resp: { status_code: 0, status_msg: 'success' },
  }))
  const tools = captureTools({ config: config(), store, fetchImpl })
  const result = await tools.get('image_generate').execute({ prompt: 'a cat' })
  store.close()
  return result.outboxIds.length === 0
    && result.files.length === 1
    && existsSync(result.files[0].path)
})

await check('readMediaConfig resolves generic names, provider defaults and legacy aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-cred-'))
  const file = join(dir, '.credentials.yaml')
  writeFileSync(file, 'refs:\n  DEEPSEEK_API_KEY: sk-deep\n  IMAGE_API_KEY: "img-123"\n  MINIMAX_API_KEY: "mm-123"\nother: x\n')
  const openai = readMediaConfig({
    DSH_WFXM_CREDENTIALS: file,
    DSH_WFXM_DATA_DIR: join(dir, 'data'),
    DSH_WFXM_IMAGE_PROVIDER: 'openai',
    DSH_WFXM_IMAGE_API_KEY_REF: 'IMAGE_API_KEY',
  })
  const legacy = readMediaConfig({
    DSH_WFXM_CREDENTIALS: file,
    DSH_WFXM_DATA_DIR: join(dir, 'data'),
    MINIMAX_API_KEY: 'direct-legacy',
    MINIMAX_IMAGE_MODEL: 'image-01-live',
  })
  const google = readMediaConfig({
    DSH_WFXM_CREDENTIALS: file,
    DSH_WFXM_IMAGE_PROVIDER: 'google',
    DSH_WFXM_IMAGE_API_KEY_REF: 'IMAGE_API_KEY',
  })
  return openai.provider === 'openai'
    && openai.apiKey === 'img-123'
    && openai.apiKeyRef === 'IMAGE_API_KEY'
    && openai.baseUrl === 'https://api.openai.com'
    && openai.imageModel === 'gpt-image-1'
    && openai.mediaDir === join(dir, 'data', 'media')
    && openai.dailyUnits === 100
    && openai.mode === 'workspace'
    && legacy.provider === 'minimax'
    && legacy.apiKey === 'direct-legacy'
    && legacy.apiKeyRef === 'MINIMAX_API_KEY'
    && legacy.imageModel === 'image-01-live'
    && google.provider === 'google'
    && google.understandModel === 'gemini-2.5-flash'
    && google.baseUrl === 'https://generativelanguage.googleapis.com'
})

await check('migration creates the media_usage table', () => {
  const dbPath = join(ROOT, 'migrate.sqlite')
  const store = createMediaStore(dbPath)
  store.recordUsage({ kind: 'understand', model: 'MiniMax-M3', units: 1, status: 'ok', now: NOW })
  const db = new Database(dbPath, { readonly: true })
  const row = db.prepare('SELECT kind, units FROM media_usage').get()
  const version = db.prepare("SELECT version FROM schema_migrations WHERE module='media'").get()
  db.close()
  store.close()
  return row?.kind === 'understand' && row.units === 1 && Number(version?.version) === 1
})

await check('apply honors TOOL_ONLY and registers cleanup effects', () => {
  const home = mkdtempSync(join(tmpdir(), 'media-apply-'))
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_WFXM_MEDIA_DIR: process.env.DSH_WFXM_MEDIA_DIR,
    DSH_WFXM_MEDIA_TOOL_ONLY: process.env.DSH_WFXM_MEDIA_TOOL_ONLY,
    DSH_WFXM_MEDIA_MODE: process.env.DSH_WFXM_MEDIA_MODE,
    DSH_WFXM_IMAGE_API_KEY: process.env.DSH_WFXM_IMAGE_API_KEY,
    MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
  }
  process.env.DSH_HOME = home
  process.env.DSH_WFXM_MEDIA_DIR = join(home, 'media')
  process.env.DSH_WFXM_MEDIA_TOOL_ONLY = 'image_understand'
  process.env.DSH_WFXM_MEDIA_MODE = 'workspace'
  delete process.env.DSH_WFXM_IMAGE_API_KEY
  delete process.env.MINIMAX_API_KEY
  const tools = new Map()
  const cleanups = []
  const logs = []
  try {
    apply({
      tools: { register: (tool) => tools.set(tool.name, tool) },
      logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
      effect: (run) => { cleanups.push(run()) },
    })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  for (const cleanup of cleanups) cleanup()
  return pluginName === 'dsh-wfxm-media'
    && tools.size === 1
    && tools.has('image_understand')
    && logs.some((line) => line.includes('[media] provider=minimax mode=workspace'))
    && logs.some((line) => line.includes('key=missing'))
})

await check('generated file bytes stay readable after write', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    data: { image_base64: [PNG.toString('base64')] },
    metadata: { failed_count: '0' },
    base_resp: { status_code: 0, status_msg: 'success' },
  }))
  const result = await generateImage({ args: { prompt: 'a cat' }, config: config(), fetchImpl })
  return readFileSync(result.files[0].path).equals(PNG)
})

console.log(`\n${pass} passed, ${fail} failed`)
assert.equal(fail, 0)
