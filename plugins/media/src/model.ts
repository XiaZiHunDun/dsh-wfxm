/**
 * Shared types and constants for the media capability (docs/25 H-5/H-6).
 *
 * The module talks to MiniMax only through its documented HTTP API:
 * - `POST /v1/chat/completions` with `MiniMax-M3` for image understanding;
 * - `POST /v1/image_generation` with `image-01` / `image-01-live` for generation.
 *
 * Nothing here imports dsh: the tool surface is registered from `tools.ts`.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_BASE_URL = 'https://api.minimaxi.com'
export const DEFAULT_IMAGE_MODEL = 'image-01'
export const DEFAULT_UNDERSTAND_MODEL = 'MiniMax-M3'
/** MiniMax caps local reference images at 10MB. */
export const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024
/** Our own cap for generated files (matches the task attachment ceiling). */
export const MAX_OUTPUT_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_PROMPT_CHARS = 1_500
export const MAX_IMAGES_PER_CALL = 4

export const ASPECT_RATIOS = ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'] as const
export type AspectRatio = (typeof ASPECT_RATIOS)[number]

export const IMAGE_MODELS = ['image-01', 'image-01-live'] as const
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
  /** Resolved key; null means every call fails visibly with `media-unconfigured`. */
  readonly apiKey: string | null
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

function resolveApiKey(env: NodeJS.ProcessEnv): string | null {
  const direct = readString(env, 'MINIMAX_API_KEY') ?? readString(env, 'DSH_WFXM_MINIMAX_API_KEY')
  if (direct !== null) return direct
  const explicit = readString(env, 'DSH_WFXM_CREDENTIALS') ?? readString(env, 'DSH_CREDENTIALS')
  const home = readString(env, 'DSH_HOME') ?? join(homedir(), '.dsh')
  const file = explicit ?? join(home, '.credentials.yaml')
  return readCredentialRef(file, 'MINIMAX_API_KEY')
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

export function readMediaConfig(env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): MediaConfig {
  const baseUrl = (readString(env, 'MINIMAX_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const mode = readString(env, 'DSH_WFXM_MEDIA_MODE') === 'outbox' ? 'outbox' : 'workspace'
  return {
    apiKey: resolveApiKey(env),
    baseUrl,
    imageModel: readString(env, 'MINIMAX_IMAGE_MODEL') ?? DEFAULT_IMAGE_MODEL,
    understandModel: readString(env, 'MINIMAX_UNDERSTAND_MODEL') ?? DEFAULT_UNDERSTAND_MODEL,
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
