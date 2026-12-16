/**
 * `weather_forecast` / `weather_air`（Slice S-AD）：Open-Meteo 的**只读**天气与空气质量。
 *
 * Open-Meteo 的公开端点免密钥（地理编码 / 预报 / 空气各一个），所以这里没有凭据、
 * 没有账号、也没有重试：一次 8 秒超时，失败就明确报 `provider-error`，绝不猜天气。
 * 三个端点都是 GET + query 参数：城市名先经地理编码换成经纬度，再查逐日预报或当前空气。
 *
 * 放在 `plugins/media` 只是权宜归属（该包已在 headless 与 sdk profile 里，省掉重装），
 * 语义上属于「外部只读信息」；未来拆到独立包时工具名 `weather_forecast` / `weather_air`
 * 不变。
 *
 * 只读 R0：不写库、不发消息、不建任务、不预约；返回的天气文案只是数据。
 */

import { MediaError } from './model.js'

/** 城市名去空白后的长度上限：再长就不是城市名了。 */
export const WEATHER_MAX_LOCATION_CHARS = 30
export const WEATHER_MAX_DAYS = 7
export const WEATHER_DEFAULT_DAYS = 3
/** 外部只读查询的硬上限：宁可报错，也不要让管家卡住。 */
export const WEATHER_TIMEOUT_MS = 8_000

const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
const AIR_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality'
const TIMEZONE = 'Asia/Shanghai'
const DAILY_FIELDS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_probability_max',
  'precipitation_sum',
].join(',')
const AIR_FIELDS = 'pm2_5,pm10,us_aqi'

export interface WeatherDeps {
  /** 可注入的 fetch；默认全局 `fetch`。 */
  readonly fetchImpl?: typeof fetch
  /** 基础 URL 覆盖入口（测试与自建网关用）；默认取 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv
}

export interface WeatherRequest {
  readonly location: string
  readonly days: number
}

export interface GeoPlace {
  readonly name: string
  readonly latitude: number
  readonly longitude: number
  readonly admin1?: string
  readonly country?: string
}

export interface WeatherDay {
  readonly date: string
  readonly weather: string
  readonly precipProbability: number
  readonly tempMax: number
  readonly tempMin: number
  readonly precipitationMm: number
}

export interface WeatherForecastResult {
  readonly location: string
  readonly latitude: number
  readonly longitude: number
  readonly days: WeatherDay[]
}

export interface WeatherAirResult {
  readonly location: string
  readonly latitude: number
  readonly longitude: number
  readonly pm25: number
  readonly pm10: number
  readonly usAqi: number
  readonly category: string
  readonly advice: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 城市名：去空白后 1..30 字。 */
function cleanLocation(location: unknown): string {
  const raw = typeof location === 'string' ? location.trim() : ''
  if (raw === '') throw new MediaError('invalid-input', '请给一个城市名，例如「北京」')
  if (raw.length > WEATHER_MAX_LOCATION_CHARS) {
    throw new MediaError('invalid-input', `城市名最多 ${WEATHER_MAX_LOCATION_CHARS} 个字`)
  }
  return raw
}

/** 预报与空气共用：`days` 缺省 3，给了就必须是 1..7 的整数。 */
export function validateWeatherArgs(args: { location?: unknown; days?: unknown }): WeatherRequest {
  const location = cleanLocation(args.location)
  const raw = args.days === undefined || args.days === null ? WEATHER_DEFAULT_DAYS : args.days
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > WEATHER_MAX_DAYS) {
    throw new MediaError('invalid-input', `天数必须是 1..${WEATHER_MAX_DAYS} 的整数`)
  }
  return { location, days: raw }
}

function baseUrl(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key]
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed === '' ? fallback : trimmed.replace(/\/+$/, '')
}

/** 一次 GET + JSON；非 2xx 与非 JSON 都说清楚是哪一步失败。 */
async function getJson(url: string, deps: WeatherDeps, what: string): Promise<Record<string, unknown>> {
  const fetchImpl = deps.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) })
  } catch (error) {
    throw new MediaError('provider-error', `${what}请求失败：${messageOf(error)}`)
  }
  if (!response.ok) throw new MediaError('provider-error', `天气服务返回 HTTP ${response.status}（${what}）`)
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new MediaError('provider-error', `天气服务返回的不是 JSON（${what}）：${messageOf(error)}`)
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new MediaError('provider-error', `天气服务返回的不是 JSON 对象（${what}）`)
  }
  return body as Record<string, unknown>
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 城市名 → 经纬度；第一个结果就够用（`count=1`）。 */
export async function geocode(location: string, deps: WeatherDeps = {}): Promise<GeoPlace> {
  const name = cleanLocation(location)
  const env = deps.env ?? process.env
  const query = new URLSearchParams({ name, count: '1', language: 'zh', format: 'json' })
  const body = await getJson(
    `${baseUrl(env, 'DSH_WFXM_WEATHER_GEO_URL', GEO_URL)}?${query.toString()}`,
    deps,
    '地理编码',
  )
  const results = Array.isArray(body.results) ? body.results : []
  const first = results[0]
  if (typeof first !== 'object' || first === null) {
    throw new MediaError('invalid-input', `没有找到这个地点：${name}`)
  }
  const place = first as Record<string, unknown>
  const latitude = Number(place.latitude)
  const longitude = Number(place.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new MediaError('provider-error', '天气服务没有返回经纬度')
  }
  const admin1 = optionalText(place.admin1)
  const country = optionalText(place.country)
  return {
    name: optionalText(place.name) ?? name,
    latitude,
    longitude,
    ...(admin1 === undefined ? {} : { admin1 }),
    ...(country === undefined ? {} : { country }),
  }
}

/** WMO 天气码 → 中文；未覆盖的码说「未知」，不编。 */
export function weatherTextOf(code: number): string {
  if (!Number.isFinite(code)) return '未知'
  if (code === 0) return '晴'
  if (code >= 1 && code <= 3) return '多云'
  if (code === 45 || code === 48) return '雾'
  if (code >= 51 && code <= 57) return '毛毛雨'
  if (code >= 61 && code <= 67) return '雨'
  if (code >= 71 && code <= 77) return '雪'
  if (code >= 80 && code <= 82) return '阵雨'
  if (code === 85 || code === 86) return '阵雪'
  if (code >= 95 && code <= 99) return '雷雨'
  return '未知'
}

function numberAt(series: unknown, index: number): number | null {
  if (!Array.isArray(series)) return null
  const value = Number(series[index])
  return Number.isFinite(value) ? value : null
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** 逐日预报：先地理编码，再取 `days` 天；缺失值取 0，render 侧不显示空值。 */
export async function weatherForecast(
  args: { location: string; days?: number },
  deps: WeatherDeps = {},
): Promise<WeatherForecastResult> {
  const request = validateWeatherArgs({ location: args.location, days: args.days })
  const place = await geocode(request.location, deps)
  const env = deps.env ?? process.env
  const query = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    daily: DAILY_FIELDS,
    timezone: TIMEZONE,
    forecast_days: String(request.days),
  })
  const body = await getJson(
    `${baseUrl(env, 'DSH_WFXM_WEATHER_FORECAST_URL', FORECAST_URL)}?${query.toString()}`,
    deps,
    '逐日预报',
  )
  const daily = typeof body.daily === 'object' && body.daily !== null
    ? body.daily as Record<string, unknown>
    : null
  const dates = daily !== null && Array.isArray(daily.time) ? daily.time : []
  if (daily === null || dates.length === 0) {
    throw new MediaError('provider-error', '天气服务没有返回逐日预报')
  }
  const days: WeatherDay[] = dates.slice(0, request.days).map((date, index) => ({
    date: typeof date === 'string' ? date : '',
    // 缺天气码就写「未知」：`Number(null)` 会变成 0，不能直接转换。
    weather: weatherTextOf(numberAt(daily.weather_code, index) ?? Number.NaN),
    precipProbability: Math.round(numberAt(daily.precipitation_probability_max, index) ?? 0),
    tempMax: round1(numberAt(daily.temperature_2m_max, index) ?? 0),
    tempMin: round1(numberAt(daily.temperature_2m_min, index) ?? 0),
    precipitationMm: round1(numberAt(daily.precipitation_sum, index) ?? 0),
  }))
  return {
    location: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    days,
  }
}

/**
 * 空气质量等级按中国 PM2.5 日均阈值：≤35 优、≤75 良、≤115 轻度污染、
 * ≤150 中度污染、≤250 重度污染、>250 严重污染。建议只是通用话术，不做医学判断。
 */
export function airCategoryOf(pm25: number): { category: string; advice: string } {
  if (!Number.isFinite(pm25) || pm25 <= 35) return { category: '优', advice: '适合开窗通风' }
  if (pm25 <= 75) return { category: '良', advice: '适合开窗通风' }
  if (pm25 <= 115) return { category: '轻度污染', advice: '敏感人群减少户外活动' }
  if (pm25 <= 150) return { category: '中度污染', advice: '建议关窗、减少户外活动' }
  if (pm25 <= 250) return { category: '重度污染', advice: '建议关窗、减少户外活动' }
  return { category: '严重污染', advice: '建议关窗、减少户外活动' }
}

/** 当前空气：PM2.5 / PM10 / US AQI + 等级与一句建议。 */
export async function weatherAir(
  args: { location: string },
  deps: WeatherDeps = {},
): Promise<WeatherAirResult> {
  const request = validateWeatherArgs({ location: args.location })
  const place = await geocode(request.location, deps)
  const env = deps.env ?? process.env
  const query = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: AIR_FIELDS,
    timezone: TIMEZONE,
  })
  const body = await getJson(
    `${baseUrl(env, 'DSH_WFXM_WEATHER_AIR_URL', AIR_URL)}?${query.toString()}`,
    deps,
    '空气质量',
  )
  const current = typeof body.current === 'object' && body.current !== null
    ? body.current as Record<string, unknown>
    : null
  if (current === null) throw new MediaError('provider-error', '天气服务没有返回空气质量数据')
  const pm25 = round1(Number(current.pm2_5))
  const pm10 = round1(Number(current.pm10))
  const usAqi = Math.round(Number(current.us_aqi))
  const { category, advice } = airCategoryOf(pm25)
  return {
    location: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    pm25: Number.isFinite(pm25) ? pm25 : 0,
    pm10: Number.isFinite(pm10) ? pm10 : 0,
    usAqi: Number.isFinite(usAqi) ? usAqi : 0,
    category,
    advice,
  }
}
