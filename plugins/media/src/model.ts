/**
 * Shared types and constants for the media capability (docs/25 H-5/H-6).
 *
 * The module speaks three documented HTTP shapes, selected by `provider`
 * (see `providers.ts`): MiniMax, OpenAI/OpenAI-compatible, and Gemini. No model
 * vendor name is hard-coded into the configuration surface any more: the
 * defaults below only describe each provider's documented wire format.
 *
 * Nothing here imports dsh: the tool surface is registered from `tools.ts`.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { PROVIDER_DEFAULTS } from './providers.js'

export const MEDIA_PROVIDERS = ['minimax', 'openai', 'google', 'openai-compatible'] as const
export type MediaProvider = (typeof MEDIA_PROVIDERS)[number]

/** Backwards-compatible single-value export (MiniMax was the first provider). */
export const DEFAULT_BASE_URL = 'https://api.minimaxi.com'
export const DEFAULT_IMAGE_MODEL = 'MiniMax-H3-Image'
export const DEFAULT_UNDERSTAND_MODEL = 'MiniMax-M3'
/** Providers cap local reference images; 10MB is the conservative common value. */
export const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024
/** Our own cap for generated files (matches the task attachment ceiling). */
export const MAX_OUTPUT_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_PROMPT_CHARS = 1_500
export const MAX_IMAGES_PER_CALL = 4

export const ASPECT_RATIOS = ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'] as const
export type AspectRatio = (typeof ASPECT_RATIOS)[number]

export const IMAGE_MODELS = ['MiniMax-H3-Image', 'image-01', 'image-01-live'] as const
export type ImageModel = (typeof IMAGE_MODELS)[number]

export const IMAGE_STYLES = ['漫画', '元气', '中世纪', '水彩'] as const
export type ImageStyle = (typeof IMAGE_STYLES)[number]

export type MediaMode = 'workspace' | 'outbox'
export type MediaKind = 'understand' | 'generate'

export type MediaErrorCode =
  | 'unconfigured'
  | 'auth'
  | 'quota'
  | 'rate-limited'
  | 'timeout'
  | 'content-blocked'
  | 'invalid-image'
  | 'invalid-input'
  // Slice S-AB: 只读 PDF 抽取的 20 MiB 上限（不是输入格式错，值得单独区分）。
  | 'too-large'
  | 'daily-limit'
  | 'provider-error'
  | 'storage-error'

export class MediaError extends Error {
  readonly code: MediaErrorCode
  readonly retryable: boolean
  readonly providerCode: number | null

  constructor(
    code: MediaErrorCode,
    message: string,
    options: { retryable?: boolean; providerCode?: number | null } = {},
  ) {
    super(message)
    this.name = 'MediaError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.providerCode = options.providerCode ?? null
  }
}

export interface MediaConfig {
  /** `minimax` | `openai` | `google` | `openai-compatible`. */
  readonly provider: MediaProvider
  /** Resolved key; null means every call fails visibly with `media-unconfigured`. */
  readonly apiKey: string | null
  /** Credentials ref this key was read from (or should be written to). */
  readonly apiKeyRef: string
  readonly baseUrl: string
  readonly imageModel: string
  readonly understandModel: string
  readonly mediaDir: string
  readonly dailyUnits: number
  readonly mode: MediaMode
  /** Local paths the tools may read (attachments / media / task workspace). */
  readonly readRoots: readonly string[]
  readonly now: () => Date
}

function readString(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = readString(env, key)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) return fallback
  return value
}

/** Minimal YAML `refs:` reader; avoids a YAML dependency for one key. */
function readCredentialRef(file: string, name: string): string | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let inRefs = false
  for (const line of text.split('\n')) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true
      continue
    }
    if (inRefs && /^\S/.test(line) && !line.startsWith('#')) break
    if (!inRefs) continue
    const match = new RegExp(`^\\s+${name}:\\s*(.+?)\\s*$`).exec(line)
    if (match === null) continue
    return match[1]!.replace(/^['"]|['"]$/g, '')
  }
  return null
}

export function parseMediaProvider(raw: string | null | undefined): MediaProvider {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return (MEDIA_PROVIDERS as readonly string[]).includes(value) ? value as MediaProvider : 'minimax'
}

function resolveApiKey(env: NodeJS.ProcessEnv, provider: MediaProvider, ref: string): string | null {
  const direct = readString(env, 'DSH_WFXM_IMAGE_API_KEY')
  if (direct !== null) return direct
  // Provider-native names are still honoured as a direct source; the config
  // surface itself never asks the user to name a vendor.
  for (const key of PROVIDER_DEFAULTS[provider].apiKeyEnv) {
    const value = readString(env, key)
    if (value !== null) return value
  }
  const explicit = readString(env, 'DSH_WFXM_CREDENTIALS') ?? readString(env, 'DSH_CREDENTIALS')
  const home = readString(env, 'DSH_HOME') ?? join(homedir(), '.dsh')
  const file = explicit ?? join(home, '.credentials.yaml')
  return readCredentialRef(file, ref)
}

function resolveMediaDir(env: NodeJS.ProcessEnv): string {
  const explicit = readString(env, 'DSH_WFXM_MEDIA_DIR')
  if (explicit !== null) return explicit
  const dataDir = readString(env, 'DSH_WFXM_DATA_DIR')
  if (dataDir !== null) return join(dataDir, 'media')
  return join(homedir(), '.local', 'share', 'dsh-wfxm', 'data', 'media')
}

function resolveReadRoots(env: NodeJS.ProcessEnv): string[] {
  const raw = readString(env, 'DSH_WFXM_MEDIA_READ_ROOTS')
  if (raw === null) return []
  return raw.split(':').map((item) => item.trim()).filter((item) => item !== '')
}

/** Generic first, then the legacy MiniMax aliases (one deprecation cycle). */
function readLegacy(env: NodeJS.ProcessEnv, provider: MediaProvider, legacyKey: string): string | null {
  return provider === 'minimax' ? readString(env, legacyKey) : null
}

export function readMediaConfig(env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): MediaConfig {
  const provider = parseMediaProvider(readString(env, 'DSH_WFXM_IMAGE_PROVIDER'))
  const defaults = PROVIDER_DEFAULTS[provider]
  const baseUrl = (
    readString(env, 'DSH_WFXM_IMAGE_BASE_URL')
    ?? readLegacy(env, provider, 'MINIMAX_BASE_URL')
    ?? defaults.baseUrl
  ).replace(/\/+$/, '')
  const apiKeyRef = readString(env, 'DSH_WFXM_IMAGE_API_KEY_REF') ?? defaults.apiKeyRef
  const mode = readString(env, 'DSH_WFXM_MEDIA_MODE') === 'outbox' ? 'outbox' : 'workspace'
  return {
    provider,
    apiKey: resolveApiKey(env, provider, apiKeyRef),
    apiKeyRef,
    baseUrl,
    imageModel: readString(env, 'DSH_WFXM_IMAGE_MODEL')
      ?? readLegacy(env, provider, 'MINIMAX_IMAGE_MODEL')
      ?? defaults.imageModel,
    understandModel: readString(env, 'DSH_WFXM_IMAGE_UNDERSTAND_MODEL')
      ?? readLegacy(env, provider, 'MINIMAX_UNDERSTAND_MODEL')
      ?? defaults.understandModel,
    mediaDir: resolveMediaDir(env),
    dailyUnits: readInt(env, 'DSH_WFXM_MEDIA_DAILY_UNITS', 100, 0, 1_000_000),
    mode,
    readRoots: resolveReadRoots(env),
    now,
  }
}

const SHANGHAI = 'Asia/Shanghai'

function shanghaiParts(now: Date): { year: string; month: string; day: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SHANGHAI,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '00'
  return { year: value('year'), month: value('month'), day: value('day') }
}

/** `YYYY-MM-DD` in Asia/Shanghai; used for the media sub-directory. */
export function mediaDay(now: Date): string {
  const { year, month, day } = shanghaiParts(now)
  return `${year}-${month}-${day}`
}

/**
 * UTC ISO of 00:00 Asia/Shanghai for the day containing `now`.
 * Shanghai has no DST, so a fixed +08:00 offset is exact.
 */
export function shanghaiDayStartIso(now: Date): string {
  const { year, month, day } = shanghaiParts(now)
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day)) - 8 * 3_600_000
  return new Date(utc).toISOString()
}
