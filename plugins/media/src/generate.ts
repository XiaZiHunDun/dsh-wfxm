/**
 * Image generation through one of three documented provider shapes.
 *
 * Files are written by the service, never by the model: the tool takes only a
 * prompt / ratio / reference path and returns generated paths. That keeps the
 * workspace boundary intact and makes the bytes auditable in `media/`.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { requestJson, type MediaRequestOptions } from './client.js'
import {
  ASPECT_RATIOS,
  IMAGE_STYLES,
  MAX_IMAGES_PER_CALL,
  MAX_OUTPUT_IMAGE_BYTES,
  MAX_PROMPT_CHARS,
  MediaError,
  mediaDay,
  type MediaConfig,
  type MediaProvider,
} from './model.js'
import {
  buildGoogleBody,
  buildMinimaxBody,
  buildOpenAiBody,
  parseGeneratedImages,
  PROVIDER_DEFAULTS,
  providerLabel,
  unsupportedResponseHint,
} from './providers.js'
import { readLocalImage, sniffImage } from './understand.js'

export interface GeneratedFile {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

export interface GenerateResult {
  readonly files: GeneratedFile[]
  readonly model: string
  readonly provider: MediaProvider
  readonly failedCount: number
}

export interface GenerateInput {
  readonly prompt: string
  readonly model?: string
  readonly aspectRatio?: string
  readonly n?: number
  readonly style?: string
  readonly referencePath?: string
}

export interface GenerateBodyInput {
  model: string
  prompt: string
  aspectRatio: string
  n: number
  style?: string
  referenceImage?: string
}

/** MiniMax body builder, kept under its historical name for golden tests. */
export function buildGenerateBody(input: GenerateBodyInput): Record<string, unknown> {
  return buildMinimaxBody(input)
}

function bodyFor(provider: MediaProvider, input: GenerateBodyInput): Record<string, unknown> {
  if (provider === 'minimax') return buildMinimaxBody(input)
  if (provider === 'google') return buildGoogleBody(input)
  return buildOpenAiBody(input)
}

function pathFor(provider: MediaProvider, model: string): string {
  return PROVIDER_DEFAULTS[provider].imagePath(model)
}

function decodeBase64(value: string, provider: MediaProvider): Buffer {
  const cleaned = value.replace(/^data:[^;]+;base64,/, '')
  try {
    return Buffer.from(cleaned, 'base64')
  } catch {
    throw new MediaError('provider-error', `${providerLabel(provider)} 返回的图片数据无法解码`)
  }
}

function validate(input: GenerateInput, config: MediaConfig): {
  prompt: string
  n: number
  aspectRatio: string
  model: string
  style: string | undefined
} {
  const prompt = input.prompt.trim()
  if (prompt === '') throw new MediaError('invalid-input', 'prompt 不能为空')
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new MediaError('invalid-input', `prompt 超过 ${MAX_PROMPT_CHARS} 字上限`)
  }
  const n = input.n ?? 1
  if (!Number.isInteger(n) || n < 1 || n > MAX_IMAGES_PER_CALL) {
    throw new MediaError('invalid-input', `n 必须在 1..${MAX_IMAGES_PER_CALL}`)
  }
  const aspectRatio = input.aspectRatio ?? '1:1'
  if (!(ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
    throw new MediaError('invalid-input', `不支持的 aspectRatio：${aspectRatio}`)
  }
  const model = input.model?.trim() || config.imageModel
  if (model.length === 0 || model.length > 64) {
    throw new MediaError('invalid-input', 'model 不合法')
  }
  const style = input.style?.trim()
  if (style !== undefined && style !== '') {
    if (!(IMAGE_STYLES as readonly string[]).includes(style)) {
      throw new MediaError('invalid-input', `不支持的画风：${style}`)
    }
    // Art-style presets are a MiniMax `image-01-live` feature only.
    if (config.provider !== 'minimax' || model !== 'image-01-live') {
      throw new MediaError('invalid-input', '画风设置只适用于 MiniMax image-01-live')
    }
  }
  // 21:9 is not part of the other providers' documented size buckets.
  if (aspectRatio === '21:9' && !(config.provider === 'minimax' && model === 'image-01')) {
    throw new MediaError('invalid-input', '21:9 只适用于 MiniMax image-01')
  }
  return { prompt, n, aspectRatio, model, style }
}

export async function generateImage(input: {
  args: GenerateInput
  config: MediaConfig
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}): Promise<GenerateResult> {
  const { config } = input
  const { prompt, n, aspectRatio, model, style } = validate(input.args, config)

  if (input.args.referencePath !== undefined && config.provider !== 'minimax') {
    throw new MediaError('invalid-input', '参考图只支持 MiniMax；其他 provider 请用文字描述')
  }
  const referenceImage = input.args.referencePath === undefined
    ? undefined
    : readLocalImage(input.args.referencePath, config.readRoots, config.mediaDir).dataUrl

  const options: MediaRequestOptions = {
    provider: config.provider,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: 60_000,
    // Generation costs money; never retry a request whose outcome is unknown.
    retries: 0,
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  }
  const body = bodyFor(config.provider, {
    model,
    prompt,
    aspectRatio,
    n,
    ...(style === undefined || style === '' ? {} : { style }),
    ...(referenceImage === undefined ? {} : { referenceImage }),
  })
  const path = pathFor(config.provider, model)

  // Gemini answers with one image per call, so `n` becomes several requests;
  // MiniMax and OpenAI take `n` in the body and return them together.
  const calls = config.provider === 'google' ? n : 1
  const encoded: string[] = []
  let failedCount = 0
  for (let index = 0; index < calls; index += 1) {
    const response = await requestJson(path, body, options)
    const parsed = parseGeneratedImages(config.provider, response)
    encoded.push(...parsed.images)
    failedCount += parsed.failedCount
  }
  const base64 = encoded.slice(0, n)
  if (base64.length === 0) {
    if (failedCount > 0) {
      throw new MediaError(
        'content-blocked',
        config.provider === 'minimax'
          ? '图片被内容安全检查拦截，请换一个描述'
          : `${providerLabel(config.provider)} 没有返回图片：${unsupportedResponseHint(config.provider)}`,
      )
    }
    throw new MediaError(
      'provider-error',
      `${providerLabel(config.provider)} 没有返回图片数据：${unsupportedResponseHint(config.provider)}`,
    )
  }

  const dayDir = join(config.mediaDir, mediaDay(config.now()))
  try {
    mkdirSync(dayDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new MediaError(
      'storage-error',
      `无法创建图片目录：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const files: GeneratedFile[] = []
  for (const value of base64) {
    const bytes = decodeBase64(value, config.provider)
    if (bytes.length === 0) continue
    if (bytes.length > MAX_OUTPUT_IMAGE_BYTES) {
      throw new MediaError('storage-error', `生成图片超过 ${MAX_OUTPUT_IMAGE_BYTES} 字节上限`)
    }
    const sniffed = sniffImage(bytes)
    const extension = sniffed?.extension ?? 'png'
    const name = `${randomUUID()}.${extension}`
    const filePath = join(dayDir, name)
    try {
      writeFileSync(filePath, bytes, { mode: 0o600 })
    } catch (error) {
      throw new MediaError(
        'storage-error',
        `写入图片失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    files.push({ path: filePath, name, bytes: bytes.length })
  }
  if (files.length === 0) {
    throw new MediaError('provider-error', `${providerLabel(config.provider)} 返回的图片为空`)
  }
  return { files, model, provider: config.provider, failedCount }
}
