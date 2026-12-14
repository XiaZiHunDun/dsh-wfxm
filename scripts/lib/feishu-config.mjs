/**
 * Feishu configuration inspection and private credential-file updates.
 *
 * This module never returns app secrets to doctor/setup output. Parsing is
 * intentionally limited to the flat `refs:` map consumed by the Feishu and
 * media credential seams; setup refuses to rewrite YAML it cannot preserve.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const DEFAULT_SECRET_REF = 'FEISHU_APP_SECRET'

export class FeishuConfigError extends Error {
  constructor(message, { code = 'invalid-config', path = null, remediation = null } = {}) {
    super(message)
    this.name = 'FeishuConfigError'
    this.code = code
    this.path = path
    this.remediation = remediation
  }
}

export function maskAppId(appId) {
  const value = String(appId ?? '')
  if (value.length <= 10) return value ? `${value.slice(0, 4)}…` : '(missing)'
  return `${value.slice(0, 7)}…${value.slice(-3)}`
}

export function defaultFeishuPaths({ env = process.env, configDir, dshHome } = {}) {
  const home = env.HOME?.trim() || ''
  const resolvedConfigDir = configDir
    ?? env.DSH_WFXM_CONFIG_DIR?.trim()
    ?? (home ? join(home, '.config', 'dsh-wfxm') : null)
  const resolvedDshHome = dshHome
    ?? env.DSH_HOME?.trim()
    ?? (home ? join(home, '.dsh') : null)
  return {
    configPath: env.DSH_WFXM_FEISHU_CONFIG?.trim()
      ?? (resolvedConfigDir ? join(resolvedConfigDir, 'credentials', 'feishu.json') : null),
    credentialsPath: env.DSH_WFXM_CREDENTIALS?.trim()
      ?? (resolvedConfigDir ? join(resolvedConfigDir, 'credentials', 'credentials.yaml') : null),
    dshCredentialsPath: resolvedDshHome ? join(resolvedDshHome, '.credentials.yaml') : null,
  }
}

/** Parse the flat refs map without printing or retaining it in diagnostics. */
export function parseRefsYaml(text, path = 'credentials.yaml') {
  const refs = new Map()
  const lines = String(text).split(/\r?\n/)
  let inRefs = false
  let refsIndent = -1
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*#/.test(line) || line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (!inRefs) {
      if (/^refs:\s*$/.test(line)) {
        inRefs = true
        refsIndent = indent
      }
      continue
    }
    if (indent <= refsIndent) break
    const match = /^([A-Za-z0-9_./-]+):\s*(.*)$/.exec(line.trimStart())
    if (!match) {
      throw new FeishuConfigError(
        `${path}: refs 中第 ${index + 1} 行不是受支持的 KEY: VALUE；为避免破坏其他凭据，拒绝自动改写`,
        { path, code: 'unsupported-yaml' },
      )
    }
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    else value = value.replace(/\s+#.*$/, '').trim()
    if (value !== '') refs.set(match[1], value)
  }
  return { refs, hasRefs: inRefs }
}

export function readRefsFile(path) {
  if (!existsSync(path)) return { refs: new Map(), hasRefs: false, hasVersion: false, text: '' }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new FeishuConfigError(`无法读取凭据文件 ${path}: ${error.message}`, {
      path, code: 'unreadable',
    })
  }
  // dsh 0.2.1+ rejects a flat `refs:` file: it needs `version: 1` on top.
  return { ...parseRefsYaml(text, path), hasVersion: /^version:\s*1\s*$/m.test(text), text }
}

export function inspectFeishuConfig({
  configPath,
  credentialsPath,
  appId,
  requireCredentials = true,
} = {}) {
  if (!configPath) {
    throw new FeishuConfigError('未配置 DSH_WFXM_FEISHU_CONFIG', {
      code: 'missing-path',
      remediation: '运行 node scripts/setup-feishu.mjs，或在 serve.env 设置飞书配置路径。',
    })
  }
  if (!existsSync(configPath)) {
    throw new FeishuConfigError(`飞书 bot 配置不存在：${configPath}`, {
      path: configPath,
      code: 'missing-config',
      remediation: '运行 node scripts/setup-feishu.mjs --app-id <cli_...>，或按 docs/14 的最小示例创建。',
    })
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new FeishuConfigError(`飞书 bot 配置不是合法 JSON：${error.message}`, {
      path: configPath, code: 'bad-json',
    })
  }
  if (!Array.isArray(parsed?.bots) || parsed.bots.length === 0) {
    throw new FeishuConfigError(`${configPath} 缺少非空 bots 数组`, {
      path: configPath, code: 'missing-bots',
    })
  }
  const selected = appId?.trim()
    ? parsed.bots.find((bot) => bot?.appId === appId.trim())
    : parsed.bots[0]
  if (!selected) {
    throw new FeishuConfigError(`找不到 DSH_WFXM_FEISHU_APP_ID=${maskAppId(appId)} 对应的 bot`, {
      path: configPath, code: 'unknown-app',
    })
  }
  if (typeof selected.appId !== 'string' || !/^cli_[A-Za-z0-9]+$/.test(selected.appId)) {
    throw new FeishuConfigError('选中的 bot 缺少合法 appId（应以 cli_ 开头）', {
      path: configPath, code: 'bad-app-id',
    })
  }
  if (typeof selected.secretRef !== 'string' || selected.secretRef.trim() === '') {
    throw new FeishuConfigError('选中的 bot 缺少 secretRef', {
      path: configPath, code: 'missing-secret-ref',
    })
  }
  if (selected.domain !== undefined && selected.domain !== ''
    && !['feishu', 'lark'].includes(selected.domain)
    && !/^https?:\/\//.test(selected.domain)) {
    throw new FeishuConfigError(`domain 必须是 feishu、lark 或 http(s) URL：${selected.domain}`, {
      path: configPath, code: 'bad-domain',
    })
  }
  if (!credentialsPath) {
    throw new FeishuConfigError('未配置 DSH_WFXM_CREDENTIALS', {
      code: 'missing-path',
      remediation: '在 serve.env 设置 DSH_WFXM_CREDENTIALS 为私有 credentials.yaml 路径。',
    })
  }
  if (requireCredentials && !existsSync(credentialsPath)) {
    throw new FeishuConfigError(`凭据文件不存在：${credentialsPath}`, {
      path: credentialsPath,
      code: 'missing-credentials',
      remediation: `创建 refs: 并写入 ${selected.secretRef}，或运行 setup-feishu。`,
    })
  }
  let secretPresent = false
  if (requireCredentials) {
    const { refs } = readRefsFile(credentialsPath)
    secretPresent = refs.has(selected.secretRef)
    if (!secretPresent) {
      throw new FeishuConfigError(`凭据文件缺少 secretRef：${selected.secretRef}`, {
        path: credentialsPath,
        code: 'missing-secret',
        remediation: `在 refs: 下设置 ${selected.secretRef}，或重新运行 setup-feishu。`,
      })
    }
  }
  let mode = null
  let credentialsMode = null
  try {
    if (existsSync(configPath)) mode = statSync(configPath).mode & 0o777
    if (existsSync(credentialsPath)) credentialsMode = statSync(credentialsPath).mode & 0o777
  } catch { /* stat is diagnostic only */ }
  return {
    configPath,
    credentialsPath,
    appId: selected.appId,
    appIdMasked: maskAppId(selected.appId),
    secretRef: selected.secretRef,
    domain: selected.domain || 'feishu',
    botCount: parsed.bots.length,
    secretPresent,
    configMode: mode,
    credentialsMode,
  }
}

function yamlScalar(value) {
  // App secrets are normally alphanumeric. Quote conservatively when needed;
  // never echo the value in normal setup/doctor output.
  return /^[A-Za-z0-9_./+=@-]+$/.test(value) ? value : JSON.stringify(value)
}

/** Merge one refs key while preserving all existing lines and comments. */
export function mergeRefSecret(text, key, value) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  // dsh 0.2.1 refuses a flat `refs:` file, and a store it cannot load makes
  // every model call fail with MISSING_CREDENTIAL. New files get the header;
  // files written by older dsh-wfxm get it added on the next write.
  if (text.trim() === '') {
    return `version: 1${newline}refs:${newline}  ${key}: ${yamlScalar(value)}${newline}`
  }
  const body = /^version:\s*\d+\s*$/m.test(text) ? text : `version: 1${newline}${text}`
  const lines = body.split(/\r?\n/)
  let refsIndex = -1
  let refsIndent = 0
  let insertAt = -1
  let replaced = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^refs:\s*$/.test(line)) {
      refsIndex = index
      refsIndent = line.length - line.trimStart().length
      insertAt = index + 1
      continue
    }
    if (refsIndex === -1) continue
    const indent = line.length - line.trimStart().length
    if (line.trim() !== '' && !/^\s*#/.test(line) && indent <= refsIndent) break
    if (insertAt !== -1 && line.trim() !== '' && !/^\s*#/.test(line)) insertAt = index + 1
    const match = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*.*$`).exec(line)
    if (match) {
      lines[index] = `${' '.repeat(refsIndent + 2)}${key}: ${yamlScalar(value)}`
      replaced = true
      insertAt = -1
      break
    }
  }
  if (replaced) return lines.join(newline)
  if (refsIndex === -1) {
    // `body` already carries the version header, so there is no empty prefix.
    return `${body.replace(/\s+$/, '')}${newline}refs:${newline}  ${key}: ${yamlScalar(value)}${newline}`
  }
  const at = insertAt === -1 ? refsIndex + 1 : insertAt
  lines.splice(at, 0, `${' '.repeat(refsIndent + 2)}${key}: ${yamlScalar(value)}`)
  return lines.join(newline)
}

export function writePrivateFile(path, content, { mode = 0o600 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(temp, content, { mode, flag: 'wx' })
    chmodSync(temp, mode)
    renameSync(temp, path)
    chmodSync(path, mode)
  } catch (error) {
    try { if (existsSync(temp)) chmodSync(temp, mode) } catch { /* best effort */ }
    throw error
  }
}

export function updateServeEnvValues(text, values) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const pending = new Map(Object.entries(values).filter(([, value]) => value !== null && value !== undefined))
  const seen = new Set()
  const result = []
  for (const line of lines) {
    const match = /^\s*(?:#\s*)?([A-Z0-9_]+)=/.exec(line)
    if (match && pending.has(match[1])) {
      const key = match[1]
      result.push(`${key}=${pending.get(key)}`)
      seen.add(key)
      pending.delete(key)
    } else {
      result.push(line)
    }
  }
  for (const [key, value] of pending) result.push(`${key}=${value}`)
  return `${result.join(newline).replace(/\n+$/, '')}${newline}`
}

export function resolveConfigPathsFromEnv(env = process.env, { root, configDir } = {}) {
  const localEnv = root ? join(root, '.wfxm', 'serve.env') : null
  const defaultConfig = configDir ?? userConfigDirSafe(env)
  return {
    configDir: defaultConfig,
    envPath: env.DSH_WFXM_ENV_FILE?.trim()
      ?? (localEnv && existsSync(localEnv) ? localEnv : join(defaultConfig, 'serve.env')),
    ...defaultFeishuPaths({ env, configDir: defaultConfig }),
  }
}

function userConfigDirSafe(env) {
  if (env.DSH_WFXM_CONFIG_DIR?.trim()) return resolve(env.DSH_WFXM_CONFIG_DIR.trim())
  if (env.XDG_CONFIG_HOME?.trim()) return join(resolve(env.XDG_CONFIG_HOME.trim()), 'dsh-wfxm')
  return join(env.HOME?.trim() || process.cwd(), '.config', 'dsh-wfxm')
}
