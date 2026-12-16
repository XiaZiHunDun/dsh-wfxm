#!/usr/bin/env node
/**
 * docs/25 H-5 / H-6 + Slice S-AB / S-AC / S-AD: image understanding, generation,
 * PDF text/table extraction with scanned-page OCR fallback, and the read-only
 * Open-Meteo weather / air-quality calls.
 *
 * Every image case uses an injected fetch; no MiniMax key and no network are
 * needed. The weather cases inject a fake fetch too, so the gate never leaves
 * the box. The PDF cases build a hand-written one-page PDF and call the real
 * `python3` + `pdfplumber`; the OCR cases render a real picture-only PDF with
 * Pillow + `pypdfium2` and inject a fake `understand`, so no vision call leaves
 * the box. Missing Python libraries print SKIP instead of failing, so the
 * pure-JS checks stay green on a bare host.
 * Run: node plugins/media/scripts/verify-media.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  DOCS_MAX_BYTES,
  runDocsExtract,
  validateDocsArgs,
  validateDocsPath,
} from '../lib/docs.js'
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
import {
  airCategoryOf,
  geocode,
  validateWeatherArgs,
  weatherAir,
  weatherForecast,
  weatherTextOf,
} from '../lib/weather.js'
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

/** 只对「本机缺 pdfplumber」的用例：打印跳过，不计入通过/失败。 */
function skip(name, reason) {
  console.log(`SKIP  ${name} — ${reason}`)
  return true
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

/**
 * Slice S-AB：手写单页 PDF —— 两条表格行（Name/Amount、Coffee/12.50）+ 表格线。
 * 不引第三方 PDF 库：对象体是固定文本，xref 偏移按已写字节数算（latin1 一字符一字节）。
 */
function buildTestPdf(lines) {
  const content = `${lines.join('\n')}\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]'
      + ' /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'))
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const RECEIPT_PDF = buildTestPdf([
  'BT /F1 12 Tf 78 758 Td (Name) Tj ET',
  'BT /F1 12 Tf 300 758 Td (Amount) Tj ET',
  '72 775 m 420 775 l S',
  '72 748 m 420 748 l S',
  '72 720 m 420 720 l S',
  '72 775 m 72 720 l S',
  '290 775 m 290 720 l S',
  '420 775 m 420 720 l S',
  'BT /F1 12 Tf 78 730 Td (Coffee) Tj ET',
  'BT /F1 12 Tf 300 730 Td (12.50) Tj ET',
])

const DOCS_DIR = join(ROOT, 'docs-pdf')
mkdirSync(DOCS_DIR, { recursive: true })
const PDF_FILE = join(DOCS_DIR, 'receipt.pdf')
writeFileSync(PDF_FILE, RECEIPT_PDF)
/** 只有允许根里的文件才认；测试用 `DSH_WFXM_DOCS_ROOTS` 指向临时目录。 */
const DOCS_ENV = { DSH_WFXM_DOCS_ROOTS: DOCS_DIR }
const HAS_PYTHON = spawnSync('python3', ['-c', 'import pdfplumber'], { encoding: 'utf8' }).status === 0
/** S-AC：要真渲染扫描件，需要 Pillow（造样本）与 pypdfium2（渲页）。 */
const HAS_RENDER = spawnSync('python3', ['-c', 'import PIL, pypdfium2'], { encoding: 'utf8' }).status === 0
const PDF_SCRIPT = fileURLToPath(new URL('../scripts/pdf-extract.py', import.meta.url))

/** 用 Pillow 造一份纯图片 PDF：页面只有边框和一行字，没有文本层。 */
function buildScannedPdf(file, pages = 1) {
  const code = [
    'import sys',
    'from PIL import Image, ImageDraw',
    'out, count = sys.argv[1], int(sys.argv[2])',
    'images = []',
    'for index in range(count):',
    "    image = Image.new('RGB', (600, 800), 'white')",
    '    draw = ImageDraw.Draw(image)',
    "    draw.rectangle([40, 40, 560, 760], outline='black')",
    "    draw.text((70, 90), 'Scanned receipt %d' % (index + 1), fill='black')",
    '    images.append(image)',
    "images[0].save(out, 'PDF', resolution=72.0, save_all=count > 1, append_images=images[1:])",
  ].join('\n')
  return spawnSync('python3', ['-c', code, file, String(pages)], { encoding: 'utf8' })
}

/** 直接跑 Python 脚本，用来看 Node 侧不透出的字段（`ocrSkipped` / `ocrAvailable`）。 */
function runPdfScript(payload) {
  const run = spawnSync('python3', [PDF_SCRIPT], { input: JSON.stringify(payload), encoding: 'utf8' })
  return { status: run.status, parsed: run.stdout.trim() === '' ? null : JSON.parse(run.stdout) }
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
  const docs = tools.get('docs_extract')
  const withRows = docs.output.render({ mode: 'both' }, {
    path: '/tmp/x.pdf',
    pages: 3,
    tables: [{ page: 1, rows: [['Name', 'Amount']] }],
    text: '',
    truncated: true,
    ocrPages: [],
    ocrError: '',
  })[0].text.split('\n')[0]
  const empty = docs.output.render({ mode: 'tables' }, {
    path: '/tmp/x.pdf', pages: 1, tables: [], text: '', truncated: false, ocrPages: [], ocrError: '',
  })[0].text
  const withOcr = docs.output.render({ mode: 'both' }, {
    path: '/tmp/x.pdf',
    pages: 2,
    tables: [],
    text: '扫描件正文',
    truncated: false,
    ocrPages: [1],
    ocrError: '第2页：超时',
  })[0].text.split('\n')[0]
  const ok = MEDIA_TOOL_RISK.image_understand === 'R0'
    && MEDIA_TOOL_RISK.image_generate === 'R1'
    && MEDIA_TOOL_RISK.docs_extract === 'R0'
    && tools.has('image_understand')
    && tools.has('image_generate')
    && docs !== undefined
    && docs.description
      === 'Read-only PDF text/table extraction. Does not write files. Scanned pages fall back to OCR through the vision model (max 3 pages by default); pass ocr:"off" to skip.'
    && docs.parameters.properties.ocr.enum.join(',') === 'auto,off'
    && docs.output.schema.required.includes('ocrPages')
    && docs.output.schema.required.includes('ocrError')
    && withRows === 'PDF：3 页，1 个表格（共 1 行）；已截断'
    && empty === 'PDF：1 页，未识别到表格（可能是扫描件）'
    && withOcr === 'PDF：2 页，未识别到表格（可能是扫描件）；OCR 1 页；部分页 OCR 失败'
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

// ---- Slice S-AB: PDF text / table extraction ----------------------------------------

await check('docs_extract 真实 PDF：表格行按页返回', async () => {
  if (!HAS_PYTHON) return skip('docs_extract 真实 PDF：表格行按页返回', 'python3 缺 pdfplumber')
  const result = await runDocsExtract(validateDocsArgs({ path: PDF_FILE }, DOCS_ENV))
  const first = result.tables[0]
  return result.pages === 1
    && result.truncated === false
    && first !== undefined
    && first.page === 1
    && JSON.stringify(first.rows) === JSON.stringify([['Name', 'Amount'], ['Coffee', '12.50']])
    && result.path === realpathSync(PDF_FILE)
})

await check('docs_extract mode=text 只回正文、不回表格', async () => {
  if (!HAS_PYTHON) return skip('docs_extract mode=text 只回正文、不回表格', 'python3 缺 pdfplumber')
  const result = await runDocsExtract(validateDocsArgs({ path: PDF_FILE, mode: 'text' }, DOCS_ENV))
  return result.tables.length === 0
    && result.text.includes('Coffee')
    && result.text.includes('12.50')
    && result.truncated === false
})

await check('docs_extract 路径校验：相对路径 / 根外 / 符号链接逃逸都拒绝', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'media-docs-outside-'))
  const secret = join(outside, 'secret.pdf')
  writeFileSync(secret, RECEIPT_PDF)
  const link = join(DOCS_DIR, 'escape.pdf')
  if (existsSync(link)) unlinkSync(link)
  symlinkSync(secret, link)
  const ok = await expectCode('invalid-input', () => validateDocsPath('receipt.pdf', DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsPath(secret, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsPath(link, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsPath(join(DOCS_DIR, 'missing.pdf'), DOCS_ENV))
    && validateDocsPath(PDF_FILE, DOCS_ENV) === realpathSync(PDF_FILE)
  unlinkSync(link)
  return ok
})

await check('docs_extract 拒绝超过 20 MiB 的 PDF', async () => {
  const big = join(DOCS_DIR, 'big.pdf')
  writeFileSync(big, RECEIPT_PDF)
  // 稀疏文件：只改大小，不真写 20 MiB。
  truncateSync(big, DOCS_MAX_BYTES + 1)
  return expectCode('too-large', () => validateDocsPath(big, DOCS_ENV))
})

await check('docs_extract Python 协议：JSON / 非 JSON / 超时 / 缺库', async () => {
  if (!HAS_PYTHON) return skip('docs_extract Python 协议：JSON / 非 JSON / 超时 / 缺库', 'python3 缺 pdfplumber')
  const dir = mkdtempSync(join(tmpdir(), 'media-docs-py-'))
  const write = (name, body) => {
    const file = join(dir, name)
    writeFileSync(file, body)
    return file
  }
  // 假脚本回吐 stdin 里的请求字段，证明协议传的是 path/mode/maxPages/maxRows。
  const good = write('good.py', 'import json, sys\n'
    + 'payload = json.load(sys.stdin)\n'
    + 'print(json.dumps({"ok": True, "pages": payload["maxPages"], '
    + '"tables": [{"page": 1, "rows": [["A", "B"]]}], "text": payload["mode"], '
    + '"truncated": payload["maxRows"] == 100}))\n')
  const bad = write('bad.py', 'print("not json")\n')
  const slow = write('slow.py', 'import time\ntime.sleep(5)\n')
  const dependency = write('dependency.py', 'import json\n'
    + 'print(json.dumps({"ok": False, "code": "dependency", "message": "需要 python3 pdfplumber"}))\n')
  const request = { path: PDF_FILE, mode: 'both', maxPages: 20, maxRows: 100 }
  const parsed = await runDocsExtract(request, { scriptPath: good })
  return parsed.tables[0].rows[0].join(',') === 'A,B'
    && parsed.pages === 20
    && parsed.text === 'both'
    && parsed.truncated === true
    && parsed.path === PDF_FILE
    && await expectCode('provider-error', () => runDocsExtract(request, { scriptPath: bad }))
    && await expectCode('timeout', () => runDocsExtract(request, { scriptPath: slow, timeoutMs: 300 }))
    && await expectCode('unconfigured', () => runDocsExtract(request, { scriptPath: dependency }))
})

await check('docs_extract 参数越界：maxPages / maxRows / mode / ocr / maxOcrPages', async () => {
  const ok = await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxPages: 0 }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxPages: 51 }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxRows: 0 }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxRows: 501 }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, mode: 'ocr' }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, ocr: 'always' }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxOcrPages: 0 }, DOCS_ENV))
    && await expectCode('invalid-input', () => validateDocsArgs({ path: PDF_FILE, maxOcrPages: 11 }, DOCS_ENV))
  const request = validateDocsArgs({ path: PDF_FILE }, DOCS_ENV)
  return ok
    && request.mode === 'both'
    && request.maxPages === 20
    && request.maxRows === 100
    && request.ocr === 'auto'
    && request.maxOcrPages === 3
})

// ---- Slice S-AC: 扫描件 OCR 兜底 ----------------------------------------------------

await check('docs_extract 扫描件 OCR：渲染图片页后由视觉模型读出文字', async () => {
  if (!HAS_PYTHON || !HAS_RENDER) {
    return skip('docs_extract 扫描件 OCR：渲染图片页后由视觉模型读出文字', 'python3 缺 pdfplumber / PIL / pypdfium2')
  }
  const file = join(DOCS_DIR, 'scan-1.pdf')
  const built = buildScannedPdf(file)
  if (built.status !== 0) return skip('docs_extract 扫描件 OCR：渲染图片页后由视觉模型读出文字', 'Pillow 生成扫描件失败')
  const calls = []
  const result = await runDocsExtract(validateDocsArgs({ path: file }, DOCS_ENV), {
    config: config(),
    understand: async (input) => {
      calls.push({
        question: input.question,
        path: input.source.value,
        existed: existsSync(input.source.value),
      })
      return { text: '扫描件正文' }
    },
  })
  const dir = calls.length === 0 ? '' : dirname(calls[0].path)
  return result.ocrPages.join(',') === '1'
    && result.text.includes('[第1页 OCR]')
    && result.text.includes('扫描件正文')
    && result.ocrError === ''
    && calls.length === 1
    && calls[0].existed === true
    && calls[0].question.includes('逐字提取')
    && calls[0].path.startsWith(join(config().mediaDir, 'docs-ocr-'))
    && dir !== ''
    && !existsSync(dir)
})

await check('docs_extract 文本 PDF 不触发 OCR', async () => {
  if (!HAS_PYTHON) return skip('docs_extract 文本 PDF 不触发 OCR', 'python3 缺 pdfplumber')
  let calls = 0
  const result = await runDocsExtract(validateDocsArgs({ path: PDF_FILE }, DOCS_ENV), {
    config: config(),
    understand: async () => {
      calls += 1
      return { text: '不该被调用' }
    },
  })
  return calls === 0
    && result.ocrPages.length === 0
    && result.ocrError === ''
    && result.text.includes('Coffee')
})

await check('docs_extract ocr=off 时扫描件不调视觉模型', async () => {
  if (!HAS_PYTHON || !HAS_RENDER) return skip('docs_extract ocr=off 时扫描件不调视觉模型', 'python3 缺 pdfplumber / PIL / pypdfium2')
  const file = join(DOCS_DIR, 'scan-1.pdf')
  const built = buildScannedPdf(file)
  if (built.status !== 0) return skip('docs_extract ocr=off 时扫描件不调视觉模型', 'Pillow 生成扫描件失败')
  let calls = 0
  const result = await runDocsExtract(validateDocsArgs({ path: file, ocr: 'off' }, DOCS_ENV), {
    config: config(),
    understand: async () => {
      calls += 1
      return { text: '不该被调用' }
    },
  })
  return calls === 0
    && result.ocrPages.length === 0
    && result.text === ''
    && result.ocrError === ''
})

await check('docs_extract maxOcrPages=1：3 页扫描件只渲染第 1 页', async () => {
  if (!HAS_PYTHON || !HAS_RENDER) return skip('docs_extract maxOcrPages=1：3 页扫描件只渲染第 1 页', 'python3 缺 pdfplumber / PIL / pypdfium2')
  const file = join(DOCS_DIR, 'scan-3.pdf')
  const built = buildScannedPdf(file, 3)
  if (built.status !== 0) return skip('docs_extract maxOcrPages=1：3 页扫描件只渲染第 1 页', 'Pillow 生成扫描件失败')
  const imageDir = join(ROOT, 'ocr-script-out')
  mkdirSync(imageDir, { recursive: true })
  const request = validateDocsArgs({ path: file, maxOcrPages: 1 }, DOCS_ENV)
  const { parsed } = runPdfScript({ ...request, imageDir })
  const files = readdirSync(imageDir).sort()
  return parsed !== null
    && parsed.ok === true
    && parsed.ocrAvailable === true
    && parsed.ocrPages.length === 1
    && parsed.ocrPages[0].page === 1
    && parsed.ocrSkipped === 2
    && files.join(',') === 'page-1.png'
})

await check('docs_extract 单页 OCR 失败不推翻已抽到的正文', async () => {
  if (!HAS_PYTHON || !HAS_RENDER) return skip('docs_extract 单页 OCR 失败不推翻已抽到的正文', 'python3 缺 pdfplumber / PIL / pypdfium2')
  const file = join(DOCS_DIR, 'scan-2.pdf')
  const built = buildScannedPdf(file, 2)
  if (built.status !== 0) return skip('docs_extract 单页 OCR 失败不推翻已抽到的正文', 'Pillow 生成扫描件失败')
  let calls = 0
  const result = await runDocsExtract(validateDocsArgs({ path: file }, DOCS_ENV), {
    config: config(),
    understand: async () => {
      calls += 1
      if (calls === 1) return { text: '第一页正文' }
      throw new MediaError('provider-error', '视觉模型超时')
    },
  })
  return calls === 2
    && result.ocrPages.join(',') === '1'
    && result.text.includes('第一页正文')
    && Array.isArray(result.tables)
    && result.tables.length === 0
    && result.ocrError.includes('第2页')
    && result.ocrError.includes('视觉模型超时')
})

// ---- Slice S-AD: 天气与空气质量（Open-Meteo 只读） -----------------------------------

const GEO_FIXTURE = {
  results: [{
    id: 1816670,
    name: '北京',
    latitude: 39.9075,
    longitude: 116.3972,
    admin1: '北京市',
    country: '中国',
  }],
}

/** 七天固定样本：0 晴、2 多云、61 雨、71 雪、80 阵雨、95 雷雨、45 雾。 */
const FORECAST_FIXTURE = {
  latitude: 39.9075,
  longitude: 116.3972,
  timezone: 'Asia/Shanghai',
  daily: {
    time: [
      '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21',
      '2026-12-22', '2026-12-23', '2026-12-24',
    ],
    weather_code: [0, 2, 61, 71, 80, 95, 45],
    temperature_2m_max: [5.4, 4, 3.2, 0, 6, 8.6, 2],
    temperature_2m_min: [-3.1, -2, -1.4, -8, 1, 2.2, -4],
    precipitation_probability_max: [10, 20, 80, 60, 40, 90, 5],
    precipitation_sum: [0, 0, 4.2, 1.5, 0.3, 12, 0],
  },
}

/** 按 URL 分派的假天气服务：地理编码 / 逐日预报 / 空气质量。 */
function weatherFetch(overrides = {}) {
  return fakeFetch((url) => {
    const text = String(url)
    if (text.includes('geocoding')) return overrides.geo ?? jsonResponse(GEO_FIXTURE)
    if (text.includes('air-quality')) {
      return overrides.air ?? jsonResponse({ current: { pm2_5: 32, pm10: 58, us_aqi: 58 } })
    }
    return overrides.forecast ?? jsonResponse(FORECAST_FIXTURE)
  })
}

await check('weather_forecast 城市 → 地理编码 + 3 天预报（WMO 中文映射）', async () => {
  const fetchImpl = weatherFetch()
  const result = await weatherForecast({ location: ' 北京 ' }, { fetchImpl })
  const [geoCall, forecastCall] = fetchImpl.calls
  const geo = new URL(geoCall.url)
  return result.location === '北京'
    && result.latitude === 39.9075
    && result.longitude === 116.3972
    && result.days.length === 3
    && result.days[0].date === '2026-12-18'
    && result.days[0].weather === '晴'
    && result.days[1].weather === '多云'
    && result.days[2].weather === '雨'
    && result.days[0].precipProbability === 10
    && result.days[0].tempMax === 5.4
    && result.days[0].tempMin === -3.1
    && result.days[0].precipitationMm === 0
    && geo.searchParams.get('name') === '北京'
    && geo.searchParams.get('count') === '1'
    && geo.searchParams.get('language') === 'zh'
    && geo.searchParams.get('format') === 'json'
    && forecastCall.url.includes('forecast_days=3')
    && forecastCall.url.includes('timezone=Asia%2FShanghai')
    && new URL(forecastCall.url).searchParams.get('daily').includes('precipitation_probability_max')
    && weatherTextOf(45) === '雾'
    && weatherTextOf(48) === '雾'
    && weatherTextOf(57) === '毛毛雨'
    && weatherTextOf(67) === '雨'
    && weatherTextOf(77) === '雪'
    && weatherTextOf(82) === '阵雨'
    && weatherTextOf(86) === '阵雪'
    && weatherTextOf(99) === '雷雨'
    && weatherTextOf(7) === '未知'
})

await check('weather_forecast 天数边界：1 与 7 可用，0 / 8 拒绝', async () => {
  const oneFetch = weatherFetch()
  const one = await weatherForecast({ location: '北京', days: 1 }, { fetchImpl: oneFetch })
  const sevenFetch = weatherFetch()
  const seven = await weatherForecast({ location: '北京', days: 7 }, { fetchImpl: sevenFetch })
  const fallback = validateWeatherArgs({ location: '北京' })
  const rejected = await expectCode('invalid-input', () => weatherForecast(
    { location: '北京', days: 0 },
    { fetchImpl: weatherFetch() },
  ))
    && await expectCode('invalid-input', () => weatherForecast(
      { location: '北京', days: 8 },
      { fetchImpl: weatherFetch() },
    ))
    && await expectCode('invalid-input', () => weatherForecast(
      { location: '北京', days: 2.5 },
      { fetchImpl: weatherFetch() },
    ))
  return one.days.length === 1
    && oneFetch.calls[1].url.includes('forecast_days=1')
    && seven.days.length === 7
    && seven.days[6].weather === '雾'
    && sevenFetch.calls[1].url.includes('forecast_days=7')
    && fallback.days === 3
    && rejected
})

await check('weather 城市找不到 → invalid-input', async () => {
  const empty = await expectCode('invalid-input', () => geocode(
    '不存在的地方',
    { fetchImpl: fakeFetch(() => jsonResponse({ results: [] })) },
  ))
  const missing = await expectCode('invalid-input', () => weatherForecast(
    { location: '不存在的地方' },
    { fetchImpl: fakeFetch(() => jsonResponse({ generationtime_ms: 0.1 })) },
  ))
  const blank = await expectCode('invalid-input', () => weatherForecast(
    { location: '   ' },
    { fetchImpl: weatherFetch() },
  ))
  return empty && missing && blank
})

await check('weather HTTP 500 与非 JSON → provider-error', async () => {
  const geoOk = await expectCode('provider-error', () => weatherForecast(
    { location: '北京' },
    { fetchImpl: weatherFetch({ forecast: jsonResponse({ reason: 'boom' }, 500) }) },
  ))
  const geoBad = await expectCode('provider-error', () => geocode(
    '北京',
    { fetchImpl: fakeFetch(() => jsonResponse({ reason: 'boom' }, 500)) },
  ))
  const notJson = await expectCode('provider-error', () => weatherAir(
    { location: '北京' },
    { fetchImpl: weatherFetch({ air: new Response('<html>bad gateway</html>', { status: 200 }) }) },
  ))
  return geoOk && geoBad && notJson
})

await check('weather_air 按 PM2.5 分级：32 优、160 重度污染', async () => {
  const clean = await weatherAir({ location: '北京' }, { fetchImpl: weatherFetch() })
  const dirty = await weatherAir(
    { location: '北京' },
    { fetchImpl: weatherFetch({ air: jsonResponse({ current: { pm2_5: 160, pm10: 210, us_aqi: 205 } }) }) },
  )
  return clean.category === '优'
    && clean.advice === '适合开窗通风'
    && clean.pm25 === 32
    && clean.usAqi === 58
    && dirty.category === '重度污染'
    && dirty.advice === '建议关窗、减少户外活动'
    && airCategoryOf(35).category === '优'
    && airCategoryOf(75).category === '良'
    && airCategoryOf(115).category === '轻度污染'
    && airCategoryOf(150).category === '中度污染'
    && airCategoryOf(150).advice === '建议关窗、减少户外活动'
    && airCategoryOf(250).category === '重度污染'
    && airCategoryOf(251).category === '严重污染'
    && airCategoryOf(80).advice === '敏感人群减少户外活动'
})

await check('weather 工具面：R0 风险、全 required 输出与 render 文案', async () => {
  const store = createMediaStore(':memory:')
  const tools = captureTools({ config: config(), store, fetchImpl: weatherFetch() })
  const forecastTool = tools.get('weather_forecast')
  const airTool = tools.get('weather_air')
  const forecast = await forecastTool.execute({ location: '北京' })
  const air = await airTool.execute({ location: '北京' })
  const forecastText = forecastTool.output.render({}, forecast)[0].text
  const airText = airTool.output.render({}, air)[0].text
  const ok = MEDIA_TOOL_RISK.weather_forecast === 'R0'
    && MEDIA_TOOL_RISK.weather_air === 'R0'
    && forecastTool.description
      === 'Read-only daily weather forecast via Open-Meteo. No booking, no reminders, no writes.'
    && airTool.description === 'Read-only current air quality via Open-Meteo. No writes.'
    && forecastTool.parameters.required.join(',') === 'location'
    && airTool.parameters.required.join(',') === 'location'
    && forecastTool.output.schema.additionalProperties === false
    && forecastTool.output.schema.required.join(',') === 'location,latitude,longitude,days'
    && forecastTool.output.schema.properties.days.items.required.join(',')
      === 'date,weather,precipProbability,tempMax,tempMin,precipitationMm'
    && airTool.output.schema.required.join(',')
      === 'location,latitude,longitude,pm25,pm10,usAqi,category,advice'
    && forecastText.split('\n').length === 3
    && forecastText.split('\n')[0] === '北京：12-18 晴，降水概率 10%'
    && forecastText.split('\n')[2] === '北京：12-20 雨，降水概率 80%'
    && airText === '北京：PM2.5 32，US AQI 58（优）；适合开窗通风'
  store.close()
  return ok
})

console.log(`\n${pass} passed, ${fail} failed`)
assert.equal(fail, 0)
