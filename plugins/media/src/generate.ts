/**
 * Image generation through MiniMax `image-01` / `image-01-live`.
 *
 * Files are written by the service, never by the model: the tool takes only a
 * prompt / ratio / reference path and returns generated paths. That keeps the
 * workspace boundary intact and makes the bytes auditable in `media/`.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { minimaxJson, type MinimaxRequestOptions } from './client.js'
import {
  ASPECT_RATIOS,
  IMAGE_STYLES,
  MAX_IMAGES_PER_CALL,
  MAX_OUTPUT_IMAGE_BYTES,
  MAX_PROMPT_CHARS,
  MediaError,
  mediaDay,
  type ImageStyle,
  type MediaConfig,
} from './model.js'
import { readLocalImage, sniffImage } from './understand.js'

export interface GeneratedFile {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

export interface GenerateResult {
  readonly files: GeneratedFile[]
  readonly model: string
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

/** Build the documented `/v1/image_generation` body; exported for golden tests. */
export function buildGenerateBody(input: {
  model: string
  prompt: string
  aspectRatio: string
  n: number
  style?: ImageStyle
  referenceImage?: string
}): Record<string, unknown> {
  return {
    model: input.model,
    prompt: input.prompt,
    aspect_ratio: input.aspectRatio,
    n: input.n,
    response_format: 'base64',
    ...(input.style === undefined
      ? {}
      : { style: { style_type: input.style, style_weight: 0.8 } }),
    ...(input.referenceImage === undefined
      ? {}
      : { subject_reference: [{ type: 'character', image_file: input.referenceImage }] }),
  }
}

function decodeBase64(value: string): Buffer {
  const cleaned = value.replace(/^data:[^;]+;base64,/, '')
  try {
    return Buffer.from(cleaned, 'base64')
  } catch {
    throw new MediaError('provider-error', 'MiniMax 返回的图片数据无法解码')
  }
}

export async function generateImage(input: {
  args: GenerateInput
  config: MediaConfig
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}): Promise<GenerateResult> {
  const prompt = input.args.prompt.trim()
  if (prompt === '') throw new MediaError('invalid-input', 'prompt 不能为空')
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new MediaError('invalid-input', `prompt 超过 ${MAX_PROMPT_CHARS} 字上限`)
  }
  const n = input.args.n ?? 1
  if (!Number.isInteger(n) || n < 1 || n > MAX_IMAGES_PER_CALL) {
    throw new MediaError('invalid-input', `n 必须在 1..${MAX_IMAGES_PER_CALL}`)
  }
  const aspectRatio = input.args.aspectRatio ?? '1:1'
  if (!(ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
    throw new MediaError('invalid-input', `不支持的 aspectRatio：${aspectRatio}`)
  }
  const model = input.args.model?.trim() || input.config.imageModel
  if (model.length === 0 || model.length > 64) {
    throw new MediaError('invalid-input', 'model 不合法')
  }
  if (aspectRatio === '21:9' && model !== 'image-01') {
    throw new MediaError('invalid-input', '21:9 只适用于 image-01')
  }
  const style = input.args.style?.trim()
  if (style !== undefined && style !== '') {
    if (!(IMAGE_STYLES as readonly string[]).includes(style)) {
      throw new MediaError('invalid-input', `不支持的画风：${style}`)
    }
    if (model !== 'image-01-live') {
      throw new MediaError('invalid-input', '画风设置只适用于 image-01-live')
    }
  }
  const referenceImage = input.args.referencePath === undefined
    ? undefined
    : readLocalImage(input.args.referencePath, input.config.readRoots, input.config.mediaDir).dataUrl

  const options: MinimaxRequestOptions = {
    apiKey: input.config.apiKey,
    baseUrl: input.config.baseUrl,
    timeoutMs: 60_000,
    // Generation costs money; never retry a request whose outcome is unknown.
    retries: 0,
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  }
  const response = await minimaxJson(
    '/v1/image_generation',
    buildGenerateBody({
      model,
      prompt,
      aspectRatio,
      n,
      ...(style === undefined || style === '' ? {} : { style: style as ImageStyle }),
      ...(referenceImage === undefined ? {} : { referenceImage }),
    }),
    options,
  )

  const data = typeof response.data === 'object' && response.data !== null
    ? response.data as Record<string, unknown>
    : {}
  const metadata = typeof response.metadata === 'object' && response.metadata !== null
    ? response.metadata as Record<string, unknown>
    : {}
  const failedCount = Number(metadata.failed_count ?? 0) || 0
  const base64 = Array.isArray(data.image_base64)
    ? data.image_base64.filter((item): item is string => typeof item === 'string' && item !== '')
    : []
  if (base64.length === 0) {
    if (failedCount > 0) {
      throw new MediaError('content-blocked', '图片被内容安全检查拦截，请换一个描述')
    }
    throw new MediaError('provider-error', 'MiniMax 没有返回图片数据')
  }

  const dayDir = join(input.config.mediaDir, mediaDay(input.config.now()))
  try {
    mkdirSync(dayDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new MediaError(
      'storage-error',
      `无法创建图片目录：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const files: GeneratedFile[] = []
  for (const encoded of base64.slice(0, n)) {
    const bytes = decodeBase64(encoded)
    if (bytes.length === 0) continue
    if (bytes.length > MAX_OUTPUT_IMAGE_BYTES) {
      throw new MediaError('storage-error', `生成图片超过 ${MAX_OUTPUT_IMAGE_BYTES} 字节上限`)
    }
    const sniffed = sniffImage(bytes)
    const extension = sniffed?.extension ?? 'png'
    const name = `${randomUUID()}.${extension}`
    const path = join(dayDir, name)
    try {
      writeFileSync(path, bytes, { mode: 0o600 })
    } catch (error) {
      throw new MediaError(
        'storage-error',
        `写入图片失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    files.push({ path, name, bytes: bytes.length })
  }
  if (files.length === 0) {
    throw new MediaError('provider-error', 'MiniMax 返回的图片为空')
  }
  return { files, model, failedCount }
}
