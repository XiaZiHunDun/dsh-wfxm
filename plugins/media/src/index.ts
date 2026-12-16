/**
 * `@dsh-wfxm/media` bundle entry (docs/25 H-5/H-6).
 *
 * Mounted twice:
 * - task layer (`DSH_WFXM_MEDIA_MODE=workspace`): tools return paths that the
 *   executor may deliver with `[[ATTACH]]`;
 * - front desk (`DSH_WFXM_MEDIA_MODE=outbox`): `image_generate` also enqueues a
 *   `say` outbox row carrying `{kind:'image', filePath}`; the existing channel
 *   transport already knows how to upload it.
 *
 * A missing key does not throw: the tools register and fail with
 * `media-unconfigured`, so the front desk can tell the owner what is missing.
 */

import { createGatewayStore, gatewayDbPath } from '@dsh-wfxm/gateway'
import { readMediaConfig, type MediaMode } from './model.js'
import { createMediaStore } from './store.js'
import { registerMediaTools } from './tools.js'

export {
  DOCS_MAX_BYTES,
  DOCS_MAX_PAGES,
  DOCS_MAX_ROWS,
  DOCS_MODES,
  resolveDocsRoots,
  runDocsExtract,
  validateDocsArgs,
  validateDocsPath,
  type DocsExtractRequest,
  type DocsExtractResult,
  type DocsTable,
} from './docs.js'
export { MEDIA_TOOL_PORT, MEDIA_TOOL_RISK } from './tools.js'
export {
  WEATHER_DEFAULT_DAYS,
  WEATHER_MAX_DAYS,
  WEATHER_MAX_LOCATION_CHARS,
  airCategoryOf,
  geocode,
  validateWeatherArgs,
  weatherAir,
  weatherForecast,
  weatherTextOf,
  type GeoPlace,
  type WeatherAirResult,
  type WeatherDay,
  type WeatherForecastResult,
  type WeatherRequest,
} from './weather.js'

export const name = 'dsh-wfxm-media'

export const inject = ['tools']

interface Logger {
  info?(message: string): void
  warn?(message: string): void
}

interface ContextLike {
  tools?: { register(tool: import('@deepseek-ai/dsh-tools').ToolDefinition): void }
  logger?: Logger
  effect?(run: () => () => void): unknown
}

function readMode(env: NodeJS.ProcessEnv): MediaMode {
  return env.DSH_WFXM_MEDIA_MODE?.trim() === 'outbox' ? 'outbox' : 'workspace'
}

function readOnly(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env.DSH_WFXM_MEDIA_TOOL_ONLY
  if (raw === undefined || raw.trim() === '') return undefined
  return raw.split(',').map((item) => item.trim()).filter((item) => item !== '')
}

export function apply(ctx: ContextLike): void {
  const config = readMediaConfig()
  const store = createMediaStore(gatewayDbPath())
  ctx.effect?.(() => () => store.close())

  let gateway = null as ReturnType<typeof createGatewayStore> | null
  if (config.mode === 'outbox') {
    gateway = createGatewayStore(gatewayDbPath())
    ctx.effect?.(() => () => gateway?.close())
  }

  const only = readOnly(process.env)
  registerMediaTools(ctx, {
    config,
    store,
    ...(gateway === null ? {} : { gateway }),
    ...(only === undefined ? {} : { only }),
  })

  ctx.logger?.info?.(
    `[media] provider=${config.provider} mode=${config.mode} storage=${config.mediaDir}`
      + ` daily=${config.dailyUnits === 0 ? 'unlimited' : config.dailyUnits}`
      + ` key=${config.apiKey === null ? 'missing' : 'configured'}`
      + ` tools=${only === undefined ? 'both' : only.length === 0 ? 'none' : only.join(',')}`,
  )
  if (config.apiKey === null) {
    ctx.logger?.warn?.(
      `[media] 图片 API key 未配置（refs.${config.apiKeyRef}）；图片工具会失败并提示 media-unconfigured`,
    )
  }
}
