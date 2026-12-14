/**
 * Provider adapters for the media capability (docs/25 H-5/H-6).
 *
 * Only three wire formats are implemented, because they cover the mainstream
 * services:
 * - `minimax`  — MiniMax `POST /v1/image_generation` (+ `base_resp` envelope);
 * - `openai` / `openai-compatible` — `POST /v1/images/generations`, the shape
 *   every OpenAI-compatible gateway speaks (vLLM, one-api, Azure proxies …);
 * - `google`   — Gemini `:generateContent` with `responseModalities: IMAGE`.
 *
 * Image understanding always goes through the OpenAI chat shape. Gemini ships an
 * OpenAI-compatible endpoint, so one reader covers all providers.
 */

import type { MediaProvider } from './model.js'

export interface ProviderDefaults {
  /** Used when neither wfxm.yaml nor the environment sets a base URL. */
  readonly baseUrl: string
  readonly imageModel: string
  readonly understandModel: string
  /** Direct env values, in priority order, before the credentials store. */
  readonly apiKeyEnv: readonly string[]
  /** Credentials ref name used when the config does not name one. */
  readonly apiKeyRef: string
  readonly chatPath: string
  /** Native image endpoint; `google` needs the model inside the path. */
  readonly imagePath: (model: string) => string
}

export const PROVIDER_DEFAULTS: Record<MediaProvider, ProviderDefaults> = {
  minimax: {
    baseUrl: 'https://api.minimaxi.com',
    imageModel: 'MiniMax-H3-Image',
    understandModel: 'MiniMax-M4',
    apiKeyEnv: ['MINIMAX_API_KEY', 'DSH_WFXM_MINIMAX_API_KEY'],
    apiKeyRef: 'MINIMAX_API_KEY',
    chatPath: '/v1/chat/completions',
    imagePath: () => '/v1/image_generation',
  },
  openai: {
    baseUrl: 'https://api.openai.com',
    imageModel: 'gpt-image-1',
    understandModel: 'gpt-4.1-mini',
    apiKeyEnv: ['OPENAI_API_KEY'],
    apiKeyRef: 'OPENAI_API_KEY',
    chatPath: '/v1/chat/completions',
    imagePath: () => '/v1/images/generations',
  },
  google: {
    baseUrl: 'https://generativelanguage.googleapis.com',
    imageModel: 'gemini-2.5-flash-image',
    understandModel: 'gemini-2.5-flash',
    apiKeyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    apiKeyRef: 'GEMINI_API_KEY',
    chatPath: '/v1beta/openai/chat/completions',
    imagePath: (model) => `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
  },
  'openai-compatible': {
    // A self-hosted gateway has no canonical address; the user must set one.
    baseUrl: '',
    imageModel: 'gpt-image-1',
    understandModel: 'gpt-4.1-mini',
    apiKeyEnv: ['OPENAI_API_KEY'],
    apiKeyRef: 'OPENAI_API_KEY',
    chatPath: '/v1/chat/completions',
    imagePath: () => '/v1/images/generations',
  },
}

export function providerLabel(provider: MediaProvider): string {
  switch (provider) {
    case 'minimax':
      return 'MiniMax'
    case 'openai':
      return 'OpenAI'
    case 'google':
      return 'Google Gemini'
    default:
      return 'OpenAI-compatible provider'
  }
}

export function authHeaders(provider: MediaProvider, apiKey: string): Record<string, string> {
  // Gemini's native endpoint reads `x-goog-api-key`; its OpenAI-compatible one
  // reads `Authorization`. Sending both keeps a single code path correct.
  if (provider === 'google') {
    return { 'x-goog-api-key': apiKey, authorization: `Bearer ${apiKey}` }
  }
  return { authorization: `Bearer ${apiKey}` }
}

/** OpenAI-compatible size bucket for each documented aspect ratio. */
export function openAiSize(aspectRatio: string): string {
  switch (aspectRatio) {
    case '9:16':
    case '2:3':
    case '3:4':
      return '1024x1536'
    case '1:1':
      return '1024x1024'
    default:
      return '1536x1024'
  }
}

export interface GenerateBodyInput {
  readonly model: string
  readonly prompt: string
  readonly aspectRatio: string
  readonly n: number
  readonly style?: string | undefined
  readonly referenceImage?: string | undefined
}

/** MiniMax documented `/v1/image_generation` body; exported for golden tests. */
export function buildMinimaxBody(input: GenerateBodyInput): Record<string, unknown> {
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

/** `POST /v1/images/generations`; exported for golden tests. */
export function buildOpenAiBody(input: GenerateBodyInput): Record<string, unknown> {
  return {
    model: input.model,
    prompt: input.prompt,
    n: input.n,
    size: openAiSize(input.aspectRatio),
    response_format: 'b64_json',
  }
}

/** Gemini `:generateContent`; exported for golden tests. */
export function buildGoogleBody(input: GenerateBodyInput): Record<string, unknown> {
  // Gemini takes the ratio as text guidance; an unknown `imageConfig` field
  // would be a hard 400 on models that do not document it yet.
  const prompt = input.aspectRatio === '1:1'
    ? input.prompt
    : `${input.prompt}\n\nOutput aspect ratio: ${input.aspectRatio}.`
  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  }
}

export interface ParsedImages {
  readonly images: string[]
  readonly failedCount: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function nonEmptyStrings(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === 'string' && item !== '')
}

/** Extract base64 payloads from a provider response; never throws on shape. */
export function parseGeneratedImages(
  provider: MediaProvider,
  response: Record<string, unknown>,
): ParsedImages {
  if (provider === 'minimax') {
    const data = asRecord(response.data)
    const metadata = asRecord(response.metadata)
    return {
      images: nonEmptyStrings(data.image_base64),
      failedCount: Number(metadata.failed_count ?? 0) || 0,
    }
  }
  if (provider === 'google') {
    const candidates = asArray(response.candidates)
    const first = asRecord(candidates[0])
    const content = asRecord(first.content)
    const images: string[] = []
    for (const part of asArray(content.parts)) {
      const record = asRecord(part)
      const inline = asRecord(record.inlineData ?? record.inline_data)
      const data = inline.data
      if (typeof data === 'string' && data !== '') images.push(data)
    }
    return { images, failedCount: 0 }
  }
  const images: string[] = []
  let failedCount = 0
  for (const item of asArray(response.data)) {
    const record = asRecord(item)
    if (typeof record.b64_json === 'string' && record.b64_json !== '') images.push(record.b64_json)
    else if (record.url !== undefined) failedCount += 1
  }
  return { images, failedCount }
}

/**
 * `response_format: b64_json` is requested, but a gateway may still answer with
 * a URL. Reporting it as a failed count lets the caller explain the mismatch.
 */
export function unsupportedResponseHint(provider: MediaProvider): string {
  if (provider === 'openai' || provider === 'openai-compatible') {
    return '服务端返回了图片 URL 而不是 base64；请确认网关支持 response_format=b64_json'
  }
  return '服务端没有返回图片数据'
}
