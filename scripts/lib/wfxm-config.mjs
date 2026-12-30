/**
 * Single user configuration entry (docs/31 S2).
 *
 * `wfxm.yaml` is the file a user edits; `serve.env` is a rendered compatibility
 * layer for the service and older scripts. No YAML dependency is available in
 * the runtime tree, so this module ships a strict subset parser (indented
 * mappings/sequences, inline maps/lists, quoted scalars) and reports field-level
 * errors instead of guessing.
 *
 * Secrets never live here: only `*Ref` names that point into
 * `credentials.yaml`. `show` masks identifiers; `render` writes `serve.env`
 * atomically with mode 0600.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readReleaseInfo } from './release-info.mjs'
import {
  DEFAULT_SECRET_REF,
  defaultFeishuPaths,
  maskAppId,
  readRefsFile,
} from './feishu-config.mjs'
import { defaultDataDir, userConfigDir } from './paths.mjs'

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export const SCHEMA_VERSION = 1
export const CONFIG_FILE_NAME = 'wfxm.yaml'
/**
 * Default credentials ref for image keys. Generic on purpose: the same ref
 * works for MiniMax, OpenAI-compatible gateways and Gemini. Older configs that
 * still say `MINIMAX_API_KEY` keep working because `apiKeyRef` is honoured as
 * written and only defaults to this name when absent.
 */
export const MEDIA_API_KEY_REF = 'IMAGE_API_KEY'
/** Pre-neutralisation ref name; recognised so existing installs keep working. */
export const LEGACY_MEDIA_API_KEY_REF = 'MINIMAX_API_KEY'

const CHANNELS = ['feishu', 'loopback']
const FOREGROUNDS = ['orchestrator', 'rule']
const DOMAINS = ['feishu', 'lark']
const MEMORY_PROVIDERS = ['local', 'agent-rag']
const MEDIA_PROVIDERS = ['minimax', 'openai', 'google', 'openai-compatible']
const REF_RE = /^[A-Za-z0-9_./-]+$/

const ROLE_KEYS = ['provider', 'model', 'baseUrl', 'apiKeyRef']
const SPEECH_KEYS = ['provider', 'model', 'baseUrl', 'apiKeyFile', 'language']

export class WfxmConfigError extends Error {
  constructor(message, { file = null, line = null, field = null } = {}) {
    super(message)
    this.name = 'WfxmConfigError'
    this.file = file
    this.line = line
    this.field = field
  }
}

/**
 * Env → config precedence map. Task/vision roles have no env; `config apply`
 * writes a dsh patch for them. The front-desk role is also rendered into
 * `serve.env` because the resident SDK runtime needs the route on its
 * handshake (the client otherwise falls back to deepseek-official).
 */
const ENV_MAP = [
  ['runtime.dataDir', 'DSH_WFXM_DATA_DIR'],
  ['runtime.auditDb', 'DSH_WFXM_AUDIT_DB'],
  ['runtime.dshHome', 'DSH_HOME'],
  ['runtime.nodeBin', 'DSH_WFXM_NODE_BIN'],
  ['runtime.dshBin', 'DSH_WFXM_DSH_BIN'],
  ['runtime.channel', 'DSH_WFXM_CHANNEL'],
  ['runtime.foreground', 'DSH_WFXM_FOREGROUND'],
  ['feishu.appId', 'DSH_WFXM_FEISHU_APP_ID'],
  ['feishu.configPath', 'DSH_WFXM_FEISHU_CONFIG'],
  ['feishu.credentialsPath', 'DSH_WFXM_CREDENTIALS'],
  ['models.frontdesk.provider', 'DSH_WFXM_MODEL_PROVIDER'],
  ['models.frontdesk.model', 'DSH_WFXM_MODEL'],
  ['models.fallback.provider', 'DSH_WFXM_FALLBACK_MODEL_PROVIDER'],
  ['models.fallback.model', 'DSH_WFXM_FALLBACK_MODEL'],
  ['media.provider', 'DSH_WFXM_IMAGE_PROVIDER'],
  ['media.baseUrl', 'DSH_WFXM_IMAGE_BASE_URL'],
  ['media.imageModel', 'DSH_WFXM_IMAGE_MODEL'],
  ['media.understandModel', 'DSH_WFXM_IMAGE_UNDERSTAND_MODEL'],
  ['media.apiKeyRef', 'DSH_WFXM_IMAGE_API_KEY_REF'],
  ['models.speech.baseUrl', 'DSH_WFXM_ASR_BASE_URL'],
  ['models.speech.apiKeyFile', 'DSH_WFXM_ASR_API_KEY_FILE'],
  ['models.speech.model', 'DSH_WFXM_ASR_MODEL'],
  ['models.speech.language', 'DSH_WFXM_ASR_LANGUAGE'],
]

/**
 * Model-branded names from before the neutralisation. They are read one
 * deprecation cycle so an existing `serve.env` keeps working, and reported by
 * `deprecatedEnvKeys()` so setup/install can tell the user what to rename.
 */
const LEGACY_ENV_MAP = [
  ['media.baseUrl', 'MINIMAX_BASE_URL', 'DSH_WFXM_IMAGE_BASE_URL'],
  ['media.imageModel', 'MINIMAX_IMAGE_MODEL', 'DSH_WFXM_IMAGE_MODEL'],
  ['media.understandModel', 'MINIMAX_UNDERSTAND_MODEL', 'DSH_WFXM_IMAGE_UNDERSTAND_MODEL'],
]

/**
 * Env for rendering: keep values for fields the yaml leaves out, but let every
 * field written in the yaml win. Without this, re-rendering `serve.env` feeds
 * its own old values back in and silently ignores yaml edits.
 */
export function envForRender(fileConfig, env = process.env) {
  const out = { ...env }
  for (const [field, key] of [...ENV_MAP, ...LEGACY_ENV_MAP]) {
    if (getPath(fileConfig ?? {}, field) !== undefined) delete out[key]
  }
  return out
}

/** Deprecated keys present in `env`, with the generic replacement. */
export function deprecatedEnvKeys(env = process.env) {
  const found = []
  for (const [field, key, replacement] of LEGACY_ENV_MAP) {
    const value = env[key]
    if (typeof value === 'string' && value.trim() !== '') found.push({ field, key, replacement })
  }
  if (typeof env.DSH_WFXM_MINIMAX_API_KEY === 'string' && env.DSH_WFXM_MINIMAX_API_KEY.trim() !== '') {
    found.push({ field: 'media.apiKey', key: 'DSH_WFXM_MINIMAX_API_KEY', replacement: 'DSH_WFXM_IMAGE_API_KEY' })
  }
  return found
}

function expandHome(value, env = process.env) {
  if (typeof value !== 'string') return value
  if (value === '~') return env.HOME?.trim() || value
  if (value.startsWith('~/')) return join(env.HOME?.trim() || '~', value.slice(2))
  return value
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getPath(object, path) {
  let cursor = object
  for (const key of path.split('.')) {
    if (!isPlainObject(cursor) || !(key in cursor)) return undefined
    cursor = cursor[key]
  }
  return cursor
}

function setPath(object, path, value) {
  const keys = path.split('.')
  let cursor = object
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(cursor[key])) cursor[key] = {}
    cursor = cursor[key]
  }
  cursor[keys.at(-1)] = value
}

/* ------------------------------------------------------------------ parser */

function stripComment(line) {
  let quote = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (quote === '"' && char === '\\') {
        index += 1
        continue
      }
      if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") {
          index += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  return line
}

function tokenize(text, file) {
  const rows = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  const lines = []
  rows.forEach((raw, index) => {
    const leading = raw.slice(0, raw.length - raw.trimStart().length)
    if (leading.includes('\t')) {
      throw new WfxmConfigError(`${file}:${index + 1}: 缩进不能使用 Tab，请改用空格`, { file, line: index + 1 })
    }
    const stripped = stripComment(raw).replace(/\s+$/, '')
    if (stripped.trim() === '') return
    lines.push({
      indent: stripped.length - stripped.trimStart().length,
      content: stripped.trimStart(),
      line: index + 1,
    })
  })
  return lines
}

function parseScalar(text, file, line) {
  const value = text.trim()
  if (value.startsWith('{')) return parseInlineMap(value, file, line)
  if (value.startsWith('[')) return parseInlineList(value, file, line)
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new WfxmConfigError(`${file}:${line.line}: 双引号未闭合`, { file, line: line.line })
    }
    try {
      return JSON.parse(value)
    } catch (error) {
      throw new WfxmConfigError(`${file}:${line.line}: 双引号字符串无法解析（${error.message}）`, { file, line: line.line })
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new WfxmConfigError(`${file}:${line.line}: 单引号未闭合`, { file, line: line.line })
    }
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function splitTopLevel(text, separator) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== null) {
      if (quote === '"' && char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth -= 1
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function parseInlineMap(text, file, line) {
  if (!text.endsWith('}')) {
    throw new WfxmConfigError(`${file}:${line.line}: 内联映射缺少右花括号`, { file, line: line.line })
  }
  const body = text.slice(1, -1).trim()
  if (body === '') return {}
  const result = {}
  for (const part of splitTopLevel(body, ',')) {
    const match = /^([^:]+):(.*)$/.exec(part.trim())
    if (!match) {
      throw new WfxmConfigError(`${file}:${line.line}: 内联映射项缺少 key: value（${part.trim()}）`, { file, line: line.line })
    }
    result[match[1].trim()] = parseScalar(match[2].trim(), file, line)
  }
  return result
}

function parseInlineList(text, file, line) {
  if (!text.endsWith(']')) {
    throw new WfxmConfigError(`${file}:${line.line}: 内联列表缺少右方括号`, { file, line: line.line })
  }
  const body = text.slice(1, -1).trim()
  if (body === '') return []
  return splitTopLevel(body, ',').map((part) => parseScalar(part.trim(), file, line))
}

function parseMapping(lines, index, indent, file) {
  const result = {}
  while (index < lines.length) {
    const line = lines[index]
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new WfxmConfigError(`${file}:${line.line}: 缩进不一致（期望 ${indent} 个空格）`, { file, line: line.line })
    }
    if (line.content === '-' || line.content.startsWith('- ')) {
      throw new WfxmConfigError(`${file}:${line.line}: 此处应为 key: value，不能是列表项`, { file, line: line.line })
    }
    const match = /^([^:]+):(.*)$/.exec(line.content)
    if (!match) {
      throw new WfxmConfigError(`${file}:${line.line}: 缺少冒号（${line.content}）`, { file, line: line.line })
    }
    const key = match[1].trim()
    if (key === '') throw new WfxmConfigError(`${file}:${line.line}: 键名为空`, { file, line: line.line })
    if (Object.hasOwn(result, key)) {
      throw new WfxmConfigError(`${file}:${line.line}: 重复键 ${key}`, { file, line: line.line })
    }
    const rest = match[2].trim()
    if (rest === '') {
      const next = lines[index + 1]
      if (next && next.indent > indent) {
        const [value, nextIndex] = parseBlock(lines, index + 1, next.indent, file)
        result[key] = value
        index = nextIndex
      } else {
        result[key] = null
        index += 1
      }
    } else {
      result[key] = parseScalar(rest, file, line)
      index += 1
    }
  }
  return [result, index]
}

function parseSequence(lines, index, indent, file) {
  const result = []
  while (index < lines.length) {
    const line = lines[index]
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new WfxmConfigError(`${file}:${line.line}: 列表项缩进不一致`, { file, line: line.line })
    }
    if (!(line.content === '-' || line.content.startsWith('- '))) break
    const rest = line.content === '-' ? '' : line.content.slice(2).trim()
    if (rest === '') {
      const next = lines[index + 1]
      if (next && next.indent > indent) {
        const [value, nextIndex] = parseBlock(lines, index + 1, next.indent, file)
        result.push(value)
        index = nextIndex
      } else {
        result.push(null)
        index += 1
      }
      continue
    }
    const quoted = rest.startsWith('"') || rest.startsWith("'")
    if (!quoted && !rest.startsWith('{') && !rest.startsWith('[') && /^[^:]+:(\s|$)/.test(rest)) {
      // `- key: value` plus its continuation lines form one mapping item.
      lines[index] = { ...line, indent: indent + 2, content: rest }
      const [value, nextIndex] = parseMapping(lines, index, indent + 2, file)
      result.push(value)
      index = nextIndex
      continue
    }
    result.push(parseScalar(rest, file, line))
    index += 1
  }
  return [result, index]
}

function parseBlock(lines, index, indent, file) {
  const first = lines[index]
  if (first.content === '-' || first.content.startsWith('- ')) {
    return parseSequence(lines, index, indent, file)
  }
  return parseMapping(lines, index, indent, file)
}

/** Parse the supported YAML subset (JSON input is also accepted). */
export function parseYaml(text, { file = CONFIG_FILE_NAME } = {}) {
  const source = String(text ?? '')
  const trimmed = source.trim()
  if (trimmed === '') return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch (error) {
      throw new WfxmConfigError(`${file}: JSON 解析失败：${error.message}`, { file })
    }
  }
  const lines = tokenize(source, file)
  if (lines.length === 0) return {}
  const [value, next] = parseBlock(lines, 0, lines[0].indent, file)
  if (next !== lines.length) {
    throw new WfxmConfigError(`${file}:${lines[next].line}: 无法解析的缩进`, { file, line: lines[next].line })
  }
  return value
}

/* ---------------------------------------------------------------- schema */

function checkKeys(object, allowed, prefix, err) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) err(`${prefix}.${key}`, `未知配置项 ${prefix}.${key}；允许：${allowed.join(', ')}`)
  }
}

function checkString(object, key, prefix, err, { pattern = null, patternMessage = null } = {}) {
  const value = object[key]
  if (value === undefined || value === null) return
  if (typeof value !== 'string' || value.trim() === '') {
    err(`${prefix}.${key}`, `${prefix}.${key} 必须是非空字符串`)
    return
  }
  if (pattern !== null && !pattern.test(value)) {
    err(`${prefix}.${key}`, patternMessage ?? `${prefix}.${key} 格式不合法：${value}`)
  }
}

function checkEnum(object, key, prefix, allowed, err) {
  const value = object[key]
  if (value === undefined || value === null) return
  if (!allowed.includes(value)) {
    err(`${prefix}.${key}`, `${prefix}.${key} 必须是 ${allowed.join('|')}（当前 ${JSON.stringify(value)}）`)
  }
}

function checkBoolean(object, key, prefix, err) {
  const value = object[key]
  if (value === undefined || value === null) return
  if (typeof value !== 'boolean') err(`${prefix}.${key}`, `${prefix}.${key} 必须是 true/false`)
}

function checkPath(object, key, prefix, err, { env = process.env, allowCommand = false } = {}) {
  const value = object[key]
  if (value === undefined || value === null) return
  if (typeof value !== 'string' || value.trim() === '') {
    err(`${prefix}.${key}`, `${prefix}.${key} 必须是非空路径`)
    return
  }
  const expanded = expandHome(value, env)
  if (allowCommand && !expanded.includes('/') && !expanded.startsWith('.')) return
  if (!isAbsolute(expanded)) {
    err(`${prefix}.${key}`, `${prefix}.${key} 必须是绝对路径（当前 ${value}）`)
  }
}

function checkUrl(object, key, prefix, err) {
  const value = object[key]
  if (value === undefined || value === null) return
  if (typeof value !== 'string' || !/^https?:\/\//.test(value)) {
    err(`${prefix}.${key}`, `${prefix}.${key} 必须是 http(s) URL`)
  }
}

function checkRole(role, prefix, err, keys = ROLE_KEYS, { required = false, env = process.env } = {}) {
  if (!isPlainObject(role)) {
    err(prefix, `${prefix} 必须是映射（provider/model）`)
    return
  }
  checkKeys(role, keys, prefix, err)
  checkString(role, 'provider', prefix, err)
  checkString(role, 'model', prefix, err)
  if (required) {
    if (role.provider === undefined) err(`${prefix}.provider`, `缺少 ${prefix}.provider（例如 deepseek）`)
    if (role.model === undefined) err(`${prefix}.model`, `缺少 ${prefix}.model（例如 deepseek-chat）`)
  }
  checkUrl(role, 'baseUrl', prefix, err)
  if (keys.includes('apiKeyRef')) checkString(role, 'apiKeyRef', prefix, err, { pattern: REF_RE })
  if (keys.includes('apiKeyFile')) checkPath(role, 'apiKeyFile', prefix, err, { env })
}

/**
 * Validate the file as written (no env overrides) and return field-level
 * errors. Missing optional capabilities are warnings, never blockers.
 */
export function validateWfxmConfig(config, { env = process.env, credentialsPath = null } = {}) {
  const errors = []
  const warnings = []
  const notes = []
  const err = (field, message) => errors.push({ field, message })
  const warn = (field, message) => warnings.push({ field, message })

  if (!isPlainObject(config)) {
    err('$', '配置根节点必须是映射（key: value）')
    return { ok: false, errors, warnings, notes }
  }
  checkKeys(config, ['schemaVersion', 'runtime', 'feishu', 'models', 'media', 'optional'], '$', err)

  if (config.schemaVersion !== SCHEMA_VERSION) {
    err(
      'schemaVersion',
      config.schemaVersion === undefined
        ? `缺少 schemaVersion（当前支持 ${SCHEMA_VERSION}）`
        : `不支持的 schemaVersion=${JSON.stringify(config.schemaVersion)}（当前支持 ${SCHEMA_VERSION}）`,
    )
  }

  if (config.runtime !== undefined) {
    if (!isPlainObject(config.runtime)) err('runtime', 'runtime 必须是映射')
    else {
      checkKeys(config.runtime, ['dataDir', 'dshHome', 'nodeBin', 'dshBin', 'channel', 'foreground'], 'runtime', err)
      checkPath(config.runtime, 'dataDir', 'runtime', err, { env })
      checkPath(config.runtime, 'dshHome', 'runtime', err, { env })
      checkPath(config.runtime, 'nodeBin', 'runtime', err, { env })
      checkPath(config.runtime, 'dshBin', 'runtime', err, { env, allowCommand: true })
      checkEnum(config.runtime, 'channel', 'runtime', CHANNELS, err)
      checkEnum(config.runtime, 'foreground', 'runtime', FOREGROUNDS, err)
    }
  }

  if (config.feishu !== undefined) {
    if (!isPlainObject(config.feishu)) err('feishu', 'feishu 必须是映射')
    else {
      checkKeys(config.feishu, ['appId', 'secretRef', 'domain', 'configPath', 'credentialsPath'], 'feishu', err)
      checkString(config.feishu, 'appId', 'feishu', err, {
        pattern: /^cli_[A-Za-z0-9]+$/,
        patternMessage: 'feishu.appId 必须以 cli_ 开头',
      })
      checkString(config.feishu, 'secretRef', 'feishu', err, {
        pattern: REF_RE,
        patternMessage: 'feishu.secretRef 只能包含字母、数字、_ . / -',
      })
      checkEnum(config.feishu, 'domain', 'feishu', DOMAINS, err)
      checkPath(config.feishu, 'configPath', 'feishu', err, { env })
      checkPath(config.feishu, 'credentialsPath', 'feishu', err, { env })
    }
  }

  if (config.models !== undefined) {
    if (!isPlainObject(config.models)) err('models', 'models 必须是映射')
    else {
      checkKeys(config.models, ['frontdesk', 'task', 'vision', 'speech', 'fallback'], 'models', err)
      if (config.models.frontdesk === undefined) {
        err('models.frontdesk', '缺少前台（管家）模型 models.frontdesk')
      } else {
        checkRole(config.models.frontdesk, 'models.frontdesk', err, ROLE_KEYS, { required: true, env })
      }
      if (config.models.task !== undefined) checkRole(config.models.task, 'models.task', err, ROLE_KEYS, { env })
      if (config.models.vision !== undefined) checkRole(config.models.vision, 'models.vision', err, ROLE_KEYS, { env })
      if (config.models.fallback !== undefined) {
        checkRole(config.models.fallback, 'models.fallback', err, ROLE_KEYS, { required: true, env })
      }
      if (config.models.speech !== undefined) {
        checkRole(config.models.speech, 'models.speech', err, SPEECH_KEYS, { env })
        const speech = config.models.speech
        const hasBase = typeof speech.baseUrl === 'string' && speech.baseUrl.trim() !== ''
        const hasKey = typeof speech.apiKeyFile === 'string' && speech.apiKeyFile.trim() !== ''
        if (hasBase !== hasKey) {
          err(
            'models.speech',
            'models.speech.baseUrl 与 models.speech.apiKeyFile 必须同时设置或同时留空',
          )
        }
      }
      if (config.models.task === undefined && config.models.frontdesk !== undefined) {
        notes.push('models.task 未设置，将继承 models.frontdesk')
      }
    }
  } else {
    err('models', '缺少 models；至少配置 models.frontdesk')
  }

  if (config.media !== undefined) {
    if (!isPlainObject(config.media)) err('media', 'media 必须是映射')
    else {
      checkKeys(config.media, ['provider', 'baseUrl', 'imageModel', 'understandModel', 'apiKeyRef'], 'media', err)
      checkEnum(config.media, 'provider', 'media', MEDIA_PROVIDERS, err)
      checkUrl(config.media, 'baseUrl', 'media', err)
      checkString(config.media, 'imageModel', 'media', err)
      checkString(config.media, 'understandModel', 'media', err)
      checkString(config.media, 'apiKeyRef', 'media', err, {
        pattern: REF_RE,
        patternMessage: 'media.apiKeyRef 只能包含字母、数字、_ . / -',
      })
      // A gateway without an address cannot be called; MiniMax/OpenAI/Gemini
      // each have a documented default, so only this provider demands one.
      if (config.media.provider === 'openai-compatible'
        && (typeof config.media.baseUrl !== 'string' || config.media.baseUrl.trim() === '')) {
        err('media.baseUrl', 'media.provider=openai-compatible 时必须配置 media.baseUrl')
      }
    }
  }

  if (config.optional !== undefined) {
    if (!isPlainObject(config.optional)) err('optional', 'optional 必须是映射')
    else {
      checkKeys(config.optional, ['memory', 'mail', 'systemd'], 'optional', err)
      if (config.optional.memory !== undefined) {
        if (!isPlainObject(config.optional.memory)) err('optional.memory', 'optional.memory 必须是映射')
        else {
          checkKeys(config.optional.memory, ['provider'], 'optional.memory', err)
          checkEnum(config.optional.memory, 'provider', 'optional.memory', MEMORY_PROVIDERS, err)
        }
      }
      for (const key of ['mail', 'systemd']) {
        if (config.optional[key] === undefined) continue
        if (!isPlainObject(config.optional[key])) err(`optional.${key}`, `optional.${key} 必须是映射`)
        else {
          checkKeys(config.optional[key], ['enabled'], `optional.${key}`, err)
          checkBoolean(config.optional[key], 'enabled', `optional.${key}`, err)
        }
      }
    }
  }

  const channel = config.runtime?.channel ?? 'feishu'
  if (channel === 'feishu') {
    if (typeof config.feishu?.appId !== 'string' || config.feishu.appId.trim() === '') {
      err('feishu.appId', 'channel=feishu 时必须配置 feishu.appId')
    }
    if (typeof config.feishu?.secretRef !== 'string' || config.feishu.secretRef.trim() === '') {
      err('feishu.secretRef', 'channel=feishu 时必须配置 feishu.secretRef')
    }
  }

  const refPath = credentialsPath
    ?? (typeof config.feishu?.credentialsPath === 'string'
      ? resolve(expandHome(config.feishu.credentialsPath, env))
      : null)
  if (typeof config.feishu?.secretRef === 'string' && config.feishu.secretRef !== '') {
    if (refPath === null || !existsSync(refPath)) {
      warn('feishu.secretRef', `凭据文件尚未就绪（${refPath ?? '未配置'}）；完成 setup-feishu 后再 validate`)
    } else {
      try {
        const { refs } = readRefsFile(refPath)
        if (!refs.has(config.feishu.secretRef)) {
          warn('feishu.secretRef', `凭据文件缺少 refs.${config.feishu.secretRef}`)
        }
      } catch (error) {
        warn('feishu.secretRef', `无法读取凭据文件：${error.message}`)
      }
    }
  }

  if (config.models?.vision !== undefined && config.media?.apiKeyRef === undefined) {
    warn(
      'models.vision',
      `视觉能力沿用 media.apiKeyRef（默认为 ${MEDIA_API_KEY_REF}）；未配置时工具会明确报未配置`,
    )
  }

  return { ok: errors.length === 0, errors, warnings, notes }
}

/* --------------------------------------------------------------- resolve */

export function configFilePath(env = process.env) {
  const explicit = env.DSH_WFXM_CONFIG_FILE?.trim()
  if (explicit) return resolve(expandHome(explicit, env))
  return join(userConfigDir(env), CONFIG_FILE_NAME)
}

export function readWfxmConfig({ file = null, env = process.env } = {}) {
  const path = file === null ? configFilePath(env) : resolve(expandHome(file, env))
  if (!existsSync(path)) return { path, exists: false, fileConfig: {}, text: '' }
  const text = readFileSync(path, 'utf8')
  return { path, exists: true, fileConfig: parseYaml(text, { file: path }), text }
}

/**
 * Resume `fileConfig` with defaults and env overrides (env > yaml > default).
 * `sources[field]` records where the effective value came from.
 */
export function resolveWfxmConfig(fileConfig = {}, { env = process.env, repoRoot } = {}) {
  if (!isPlainObject(fileConfig)) throw new WfxmConfigError('配置根节点必须是映射')
  const config = JSON.parse(JSON.stringify(fileConfig))
  const sources = {}
  const setDefault = (field, value, source = 'default') => {
    if (getPath(config, field) !== undefined && getPath(config, field) !== null) return
    setPath(config, field, value)
    sources[field] = source
  }

  const info = readReleaseInfo(repoRoot ?? moduleRoot)
  const isRelease = info.kind === 'runtime' || info.kind === 'source'
  setDefault('runtime.dataDir', defaultDataDir({ release: isRelease, repoRoot: repoRoot ?? moduleRoot, env }))
  setDefault('runtime.nodeBin', process.execPath)
  setDefault('runtime.dshBin', 'dsh')
  setDefault('runtime.channel', 'feishu')
  setDefault('runtime.foreground', 'orchestrator')

  const feishuPaths = defaultFeishuPaths({ env })
  if (feishuPaths.configPath !== null) setDefault('feishu.configPath', feishuPaths.configPath)
  if (feishuPaths.credentialsPath !== null) setDefault('feishu.credentialsPath', feishuPaths.credentialsPath)
  setDefault('feishu.secretRef', DEFAULT_SECRET_REF)
  setDefault('feishu.domain', 'feishu')

  for (const [field, key] of ENV_MAP) {
    const value = env[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    setPath(config, field, value.trim())
    sources[field] = 'env'
  }
  // Legacy model-branded keys fill a field only when the generic one is absent.
  for (const [field, key] of LEGACY_ENV_MAP) {
    const value = env[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    if (sources[field] === 'env') continue
    if (getPath(config, field) !== undefined && sources[field] !== undefined) continue
    setPath(config, field, value.trim())
    sources[field] = 'env-legacy'
  }

  for (const field of ['runtime.dataDir', 'runtime.auditDb', 'runtime.dshHome', 'runtime.nodeBin', 'feishu.configPath', 'feishu.credentialsPath']) {
    const value = getPath(config, field)
    if (typeof value === 'string' && value !== '') setPath(config, field, expandHome(value, env))
  }

  const roles = {
    frontdesk: config.models?.frontdesk ?? null,
    task: config.models?.task ?? config.models?.frontdesk ?? null,
    taskInherited: config.models?.task === undefined && config.models?.frontdesk !== undefined,
    vision: config.models?.vision ?? null,
    speech: config.models?.speech ?? null,
    fallback: config.models?.fallback ?? null,
  }

  return { config, sources, roles, deprecated: deprecatedEnvKeys(env) }
}

/** Mask identifiers for `show`; refs are names, not secrets, and stay visible. */
export function maskWfxmConfig(config) {
  const masked = JSON.parse(JSON.stringify(config ?? {}))
  if (masked.feishu && typeof masked.feishu.appId === 'string') {
    masked.feishu.appId = maskAppId(masked.feishu.appId)
  }
  return masked
}

/** Render the effective config back to a stable nested mapping. */
export function renderWfxmEnv(config, { sources = {} } = {}) {
  const values = {}
  for (const [field, key] of ENV_MAP) {
    if (field.startsWith('models.speech.')) continue
    // Never bake the current interpreter into serve.env: the service may run
    // under a different Node than the one rendering the file.
    if (field === 'runtime.nodeBin' && sources[field] === 'default') continue
    const value = getPath(config, field)
    if (typeof value === 'string' && value !== '') values[key] = value
  }
  const speech = config.models?.speech
  if (isPlainObject(speech)) {
    const mapping = {
      DSH_WFXM_ASR_BASE_URL: speech.baseUrl,
      DSH_WFXM_ASR_API_KEY_FILE: speech.apiKeyFile,
      DSH_WFXM_ASR_MODEL: speech.model,
      DSH_WFXM_ASR_LANGUAGE: speech.language,
    }
    for (const [key, value] of Object.entries(mapping)) {
      if (typeof value === 'string' && value !== '') values[key] = value
    }
  }
  return values
}

/* -------------------------------------------------------------- serialize */

const YAML_SHAPE = {
  runtime: ['dataDir', 'auditDb', 'dshHome', 'nodeBin', 'dshBin', 'channel', 'foreground'],
  feishu: ['appId', 'secretRef', 'domain', 'configPath', 'credentialsPath'],
  models: {
    frontdesk: ROLE_KEYS,
    task: ROLE_KEYS,
    vision: ROLE_KEYS,
    speech: SPEECH_KEYS,
    fallback: ROLE_KEYS,
  },
  media: ['provider', 'baseUrl', 'imageModel', 'understandModel', 'apiKeyRef'],
  optional: {
    memory: ['provider'],
    mail: ['enabled'],
    systemd: ['enabled'],
  },
}

function yamlScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  const text = String(value)
  return /^[A-Za-z0-9_./@~+-]+$/.test(text) ? text : JSON.stringify(text)
}

function emitMapping(object, spec, indent, lines) {
  const pad = ' '.repeat(indent)
  const entries = Array.isArray(spec)
    ? spec.map((key) => [key, null])
    : Object.entries(spec)
  for (const [key, child] of entries) {
    const value = object?.[key]
    if (value === undefined || value === null) continue
    if (child === null) {
      lines.push(`${pad}${key}: ${yamlScalar(value)}`)
      continue
    }
    if (!isPlainObject(value) || Object.keys(value).length === 0) continue
    lines.push(`${pad}${key}:`)
    emitMapping(value, child, indent + 2, lines)
  }
}

export function stringifyWfxmConfig(config) {
  const lines = [
    '# dsh-wfxm configuration (schema 1).',
    '# 编辑本文件后运行 `wfxm config render` 生成 serve.env；敏感值只写 *Ref 名称。',
    `schemaVersion: ${config.schemaVersion ?? SCHEMA_VERSION}`,
  ]
  const shape = { ...YAML_SHAPE }
  emitMapping(config, shape, 0, lines)
  return `${lines.join('\n')}\n`
}

/* ---------------------------------------------------------------- migrate */

function pickEnv(env, key) {
  const value = env[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readFeishuExtras(env, appId) {
  const paths = defaultFeishuPaths({ env })
  if (paths.configPath === null || !existsSync(paths.configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(paths.configPath, 'utf8'))
    const bot = Array.isArray(parsed?.bots)
      ? parsed.bots.find((item) => item?.appId === appId) ?? parsed.bots[0]
      : null
    return {
      appId: typeof bot?.appId === 'string' ? bot.appId : undefined,
      secretRef: typeof bot?.secretRef === 'string' ? bot.secretRef : undefined,
      domain: typeof bot?.domain === 'string' ? bot.domain : undefined,
    }
  } catch {
    return {}
  }
}

/** Convert an existing serve.env into the yaml shape (no secret values). */
export function configFromEnv(env, { fileConfig = {} } = {}) {
  const config = { schemaVersion: SCHEMA_VERSION }
  const assign = (path, value) => {
    if (value === undefined) return
    setPath(config, path, value)
  }
  assign('runtime.dataDir', pickEnv(env, 'DSH_WFXM_DATA_DIR'))
  assign('runtime.auditDb', pickEnv(env, 'DSH_WFXM_AUDIT_DB'))
  assign('runtime.dshHome', pickEnv(env, 'DSH_HOME'))
  assign('runtime.nodeBin', pickEnv(env, 'DSH_WFXM_NODE_BIN'))
  assign('runtime.dshBin', pickEnv(env, 'DSH_WFXM_DSH_BIN'))
  assign('runtime.channel', pickEnv(env, 'DSH_WFXM_CHANNEL'))
  assign('runtime.foreground', pickEnv(env, 'DSH_WFXM_FOREGROUND'))

  const appId = pickEnv(env, 'DSH_WFXM_FEISHU_APP_ID')
  const extras = readFeishuExtras(env, appId)
  assign('feishu.appId', appId ?? extras.appId)
  assign('feishu.secretRef', extras.secretRef)
  assign('feishu.domain', extras.domain)
  assign('feishu.configPath', pickEnv(env, 'DSH_WFXM_FEISHU_CONFIG'))
  assign('feishu.credentialsPath', pickEnv(env, 'DSH_WFXM_CREDENTIALS'))

  if (fileConfig.models !== undefined) config.models = JSON.parse(JSON.stringify(fileConfig.models))

  assign('media.provider', pickEnv(env, 'DSH_WFXM_IMAGE_PROVIDER'))
  assign('media.baseUrl', pickEnv(env, 'DSH_WFXM_IMAGE_BASE_URL') ?? pickEnv(env, 'MINIMAX_BASE_URL'))
  assign(
    'media.imageModel',
    pickEnv(env, 'DSH_WFXM_IMAGE_MODEL') ?? pickEnv(env, 'MINIMAX_IMAGE_MODEL'),
  )
  assign(
    'media.understandModel',
    pickEnv(env, 'DSH_WFXM_IMAGE_UNDERSTAND_MODEL') ?? pickEnv(env, 'MINIMAX_UNDERSTAND_MODEL'),
  )
  assign('media.apiKeyRef', pickEnv(env, 'DSH_WFXM_IMAGE_API_KEY_REF'))

  const speech = {}
  for (const [key, field] of [
    ['DSH_WFXM_ASR_BASE_URL', 'baseUrl'],
    ['DSH_WFXM_ASR_API_KEY_FILE', 'apiKeyFile'],
    ['DSH_WFXM_ASR_MODEL', 'model'],
    ['DSH_WFXM_ASR_LANGUAGE', 'language'],
  ]) {
    const value = pickEnv(env, key)
    if (value !== undefined) speech[field] = value
  }
  if (Object.keys(speech).length > 0) setPath(config, 'models.speech', speech)

  return config
}

/** Existing `.bak-*` backup path next to a file (caller copies before write). */
export function backupPathFor(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${path}.bak-${stamp}`
}

export function configDirectory(env = process.env) {
  return dirname(configFilePath(env))
}
