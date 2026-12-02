/**
 * Tool-level egress guard (docs/25 G-1, AR18 / docs/17 §4 C1–C5).
 *
 * The sandbox does not isolate the network (docs/11 §七: bwrap has no network
 * option), so the only enforceable boundary is here: every task-child tool call
 * that can leave the host is classified before it runs. The tier is bound to
 * tools, not to the process, so the host's own outbound traffic (Feishu, model,
 * agent-rag) is unaffected — it never goes through `tools/pre-execute`.
 *
 * Modes:
 *   off       — no egress from task tools at all (default)
 *   allowlist — only hosts in the allowlist (exact or `*.suffix`)
 *   ask       — allowlisted hosts run; anything else goes to the approval flow
 *
 * A command whose target cannot be resolved fails closed under `allowlist`
 * (`network-unresolved`) instead of silently reaching the default package
 * registry. `web_search` is the one exception: its provider is deployment
 * configuration, not a model-chosen target, so `off` blocks it and
 * `allowlist`/`ask` let it run.
 */

export type NetworkMode = 'off' | 'allowlist' | 'ask'

export interface NetworkPolicy {
  mode: NetworkMode
  /** Exact hosts or `*.example.com` wildcards. */
  allowlist: string[]
}

export const NETWORK_MODES: readonly NetworkMode[] = ['off', 'allowlist', 'ask']
export const DEFAULT_NETWORK_POLICY: NetworkPolicy = { mode: 'off', allowlist: [] }

export interface NetworkVerdict {
  verdict: 'allow' | 'deny' | 'ask'
  rule: string
  reason: string
  /** First target host when one could be resolved; null for provider-only tools. */
  host: string | null
  mode: NetworkMode
}

const URL_PATTERN = /\bhttps?:\/\/[^\s'"`<>()]+/gi
const SSH_URL_PATTERN = /\b(?:ssh|git|rsync|sftp|ftp):\/\/[^\s'"`<>()]+/gi
/** `git@host:path` / `user@host:path`; the colon distinguishes it from an e-mail. */
const SCP_TARGET_PATTERN = /\b[A-Za-z0-9._-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}|\[[0-9a-f:]+\]):/gi
const HOST_LITERAL =
  /^(?:\[[0-9a-f:]+\]|\d{1,3}(?:\.\d{1,3}){3}|localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::\d+)?$/i

/** Bare egress binaries: their first non-option argument is a host. */
const NETWORK_BINARIES = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'telnet', 'ssh', 'scp', 'sftp', 'rsync',
  'ftp', 'lftp', 'dig', 'nslookup', 'host', 'ping', 'traceroute', 'tracepath',
  'aria2c', 'http', 'https', 'gh', 'aws', 'gcloud', 'az', 'npx', 'bunx',
])

/** Binaries whose first non-option argument may be a host, for extraction only. */
const HOST_ARG_BINARIES = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'telnet', 'ssh', 'scp', 'sftp', 'rsync',
  'ftp', 'lftp', 'dig', 'nslookup', 'host', 'ping', 'traceroute', 'tracepath', 'aria2c',
])

/** Options that consume the next token, so it must not be mistaken for a host. */
const VALUE_OPTIONS = new Set([
  '-o', '-O', '-H', '-d', '-X', '-T', '-u', '-A', '-e', '-b', '-c', '-F', '-i',
  '-p', '-P', '-L', '-R', '-D', '-J', '-l', '-m', '-w', '-x', '-t', '-r', '-s',
  '--output', '--header', '--data', '--data-raw', '--data-binary', '--user',
  '--user-agent', '--referer', '--cookie', '--cert', '--key', '--timeout',
  '--port', '--identity-file',
])

const SHELL_TOOLS = new Set(['bash', 'shell', 'pwsh', 'exec', 'exec_run', 'exec_start'])
// `browser_act` has no URL to check; it is gated by the browser tool's own
// approval (F-1) instead of the egress allowlist. Navigation is checked here.
const FETCH_TOOLS = new Set(['web_fetch', 'browser_navigate', 'http_request', 'fetch'])
const SEARCH_TOOLS = new Set(['web_search'])

export function normalizeHost(host: string): string {
  const value = host.trim().toLowerCase()
  // `[::1]:8080` — keep the IPv6 literal, drop the port.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value)
  if (bracketed !== null) return (bracketed[1] ?? '').toLowerCase()
  // A single colon is `host:port`; several mean an IPv6 literal.
  const withoutPort = (value.match(/:/g)?.length ?? 0) === 1 ? value.replace(/:\d+$/, '') : value
  return withoutPort.replace(/\.$/, '')
}

function hostMatch(host: string, entry: string): boolean {
  const pattern = normalizeHost(entry)
  if (pattern === '') return false
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1)
    return host === pattern.slice(2) || host.endsWith(suffix)
  }
  return host === pattern
}

export function isAllowlisted(host: string, allowlist: readonly string[]): boolean {
  return allowlist.some((entry) => hostMatch(host, entry))
}

/** Loopback / RFC1918 / link-local / ULA / link-local v6 (docs/17 C4, SSRF). */
export function isPrivateHost(host: string): boolean {
  if (host === 'localhost' || host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true
  }
  const private172 = /^172\.(\d{1,3})\./.exec(host)
  if (private172 !== null) {
    const second = Number(private172[1])
    if (second >= 16 && second <= 31) return true
  }
  return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)
}

function hostFromUrl(raw: string): string | null {
  try {
    // Prose and shells often leave a trailing dot/comma; the URL parser keeps it.
    const parsed = new URL(raw.replace(/[.,;!?]+$/, ''))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:'
      && parsed.protocol !== 'ssh:' && parsed.protocol !== 'git:'
      && parsed.protocol !== 'rsync:' && parsed.protocol !== 'sftp:' && parsed.protocol !== 'ftp:') {
      return null
    }
    return normalizeHost(parsed.hostname)
  } catch {
    return null
  }
}

/** Tokens without shell expansion; quotes are stripped and option values kept aside. */
function tokenize(command: string): string[] {
  return command
    .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    ?.map((token) => token.replace(/^['"]|['"]$/g, '')) ?? []
}

function hostsFromText(text: string): string[] {
  const hosts = new Set<string>()
  for (const match of text.matchAll(URL_PATTERN)) {
    const host = hostFromUrl(match[0])
    if (host !== null) hosts.add(host)
  }
  for (const match of text.matchAll(SSH_URL_PATTERN)) {
    const host = hostFromUrl(match[0])
    if (host !== null) hosts.add(host)
  }
  for (const match of text.matchAll(SCP_TARGET_PATTERN)) {
    hosts.add(normalizeHost(match[1] ?? ''))
  }
  return [...hosts].filter((host) => host !== '')
}

function hostsFromArgs(binary: string, args: readonly string[]): string[] {
  if (!HOST_ARG_BINARIES.has(binary)) return []
  const hosts: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ''
    if (token.startsWith('-')) {
      if (VALUE_OPTIONS.has(token)) index += 1
      continue
    }
    const at = token.indexOf('@')
    if (at > 0) {
      // `ssh user@host` / `scp file user@host:/path`.
      const after = token.slice(at + 1)
      const slash = after.indexOf('/')
      const candidate = (slash < 0 ? after : after.slice(0, slash)).replace(/:\d+$/, '')
      if (HOST_LITERAL.test(candidate)) hosts.push(normalizeHost(candidate))
      break
    }
    if (HOST_LITERAL.test(token)) hosts.push(normalizeHost(token))
    // The first positional argument is the only one that can be a target; a
    // second positional (`curl host path`) is a path, not a new host.
    break
  }
  return hosts
}

function firstCommand(tokens: readonly string[]): { binary: string; args: string[] } {
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? '')) index += 1
  if (['sudo', 'doas', 'nohup', 'command', 'time'].includes(tokens[index] ?? '')) index += 1
  if (tokens[index] === 'timeout') index += 2
  const binary = (tokens[index] ?? '').split('/').pop() ?? ''
  return { binary, args: tokens.slice(index + 1) }
}

/**
 * Options that consume a value. Without skipping them, `git -C repo push`
 * would look like the subcommand `-C` and slip past the gate.
 */
const VALUE_OPTIONS_BY_BINARY: Record<string, ReadonlySet<string>> = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']),
  npm: new Set(['--prefix', '--cwd', '--dir', '--filter', '-w', '--workspace', '--registry', '--tag']),
  docker: new Set(['-H', '--host', '--context', '-c', '--config']),
  helm: new Set(['-n', '--namespace', '--kube-context', '--kubeconfig']),
  go: new Set(['-C', '--modfile']),
}
VALUE_OPTIONS_BY_BINARY.pnpm = VALUE_OPTIONS_BY_BINARY.npm as ReadonlySet<string>
VALUE_OPTIONS_BY_BINARY.yarn = VALUE_OPTIONS_BY_BINARY.npm as ReadonlySet<string>
VALUE_OPTIONS_BY_BINARY.bun = VALUE_OPTIONS_BY_BINARY.npm as ReadonlySet<string>
VALUE_OPTIONS_BY_BINARY.podman = VALUE_OPTIONS_BY_BINARY.docker as ReadonlySet<string>

function subcommand(args: readonly string[], values: ReadonlySet<string>): string {
  let index = 0
  while (index < args.length) {
    const token = args[index] ?? ''
    if (token === '--') {
      index += 1
      break
    }
    if (token.startsWith('-')) {
      index += values.has(token) ? 2 : 1
      continue
    }
    break
  }
  return args[index] ?? ''
}

function hasNetworkIntent(binary: string, args: readonly string[]): boolean {
  if (NETWORK_BINARIES.has(binary)) return true
  const sub = subcommand(args, VALUE_OPTIONS_BY_BINARY[binary] ?? new Set())
  switch (binary) {
    case 'git':
      return ['clone', 'fetch', 'pull', 'push', 'ls-remote', 'submodule', 'archive'].includes(sub)
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return ['install', 'i', 'add', 'update', 'upgrade', 'publish', 'audit', 'outdated',
        'view', 'info', 'search', 'create', 'dlx', 'exec', 'x'].includes(sub)
    case 'pip':
    case 'pip3':
      return ['install', 'download', 'wheel'].includes(sub)
    case 'apt':
    case 'apt-get':
    case 'aptitude':
    case 'dnf':
    case 'yum':
    case 'zypper':
    case 'apk':
      return ['update', 'install', 'upgrade', 'dist-upgrade', 'add', 'refresh', 'makecache'].includes(sub)
    case 'docker':
    case 'podman':
      return ['pull', 'push', 'login', 'logout', 'search', 'build'].includes(sub)
    case 'go':
      return ['get', 'install'].includes(sub)
        || (sub === 'mod' && /\bmod\s+(download|tidy)\b/.test(args.join(' ')))
    case 'cargo':
      return ['install', 'fetch', 'update', 'search', 'publish', 'add'].includes(sub)
    case 'gem':
      return ['install', 'fetch', 'update', 'search', 'push'].includes(sub)
    case 'brew':
      return ['install', 'update', 'upgrade', 'search', 'fetch', 'tap'].includes(sub)
    case 'helm':
      return ['repo', 'pull', 'push', 'install', 'upgrade', 'search', 'fetch'].includes(sub)
    default:
      return false
  }
}

export interface CommandNetworkAnalysis {
  network: boolean
  hosts: string[]
}

/** Segments are split on shell control operators, then each first command judged. */
export function analyzeCommand(command: string): CommandNetworkAnalysis {
  const hosts = new Set<string>()
  let network = false
  for (const segment of command.split(/[\n;]|&&|\|\||\|/)) {
    const trimmed = segment.trim()
    if (trimmed === '') continue
    const { binary, args } = firstCommand(tokenize(trimmed))
    if (binary === '' || !hasNetworkIntent(binary, args)) continue
    network = true
    for (const host of hostsFromText(trimmed)) hosts.add(host)
    for (const host of hostsFromArgs(binary, args)) hosts.add(host)
  }
  return { network, hosts: [...hosts] }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringArg(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function urlOf(args: unknown): string | null {
  const fields = record(args)
  if (fields === null) return null
  for (const key of ['url', 'href', 'uri']) {
    const value = stringArg(fields[key])
    if (value !== null) return value
  }
  return null
}

/** All command strings a shell/exec tool would run (string or argv array). */
function commandOf(args: unknown): string | null {
  const fields = record(args)
  if (fields === null) return null
  const direct = stringArg(fields.command) ?? stringArg(fields.script) ?? stringArg(fields.cmd)
  if (direct !== null) return direct
  const argv = fields.argv ?? fields.args
  if (Array.isArray(argv) && argv.every((item) => typeof item === 'string')) {
    return (argv as string[]).join(' ')
  }
  return null
}

interface ToolEgress {
  kind: 'search' | 'egress'
  hosts: string[]
  /** `allowlist` cannot resolve a target and must fail closed. */
  unresolved: boolean
}

function analyzeTool(toolName: string, args: unknown): ToolEgress | null {
  if (SEARCH_TOOLS.has(toolName)) return { kind: 'search', hosts: [], unresolved: false }
  if (FETCH_TOOLS.has(toolName)) {
    const url = urlOf(args)
    if (url === null) return { kind: 'egress', hosts: [], unresolved: true }
    const hosts = hostsFromText(url)
    return { kind: 'egress', hosts, unresolved: hosts.length === 0 }
  }
  if (SHELL_TOOLS.has(toolName)) {
    const command = commandOf(args)
    if (command === null) return null
    const analysis = analyzeCommand(command)
    if (!analysis.network) return null
    return { kind: 'egress', hosts: analysis.hosts, unresolved: analysis.hosts.length === 0 }
  }
  return null
}

function denied(rule: string, reason: string, host: string | null, mode: NetworkMode): NetworkVerdict {
  return { verdict: 'deny', rule, reason, host, mode }
}

/**
 * Decide one tool call. `null` means "not an egress call" and the caller keeps
 * the pre-G-1 behaviour (allow, subject to the base policy).
 */
export function evaluateNetwork(
  policy: NetworkPolicy,
  toolName: string,
  args: unknown,
): NetworkVerdict | null {
  const egress = analyzeTool(toolName, args)
  if (egress === null) return null

  if (egress.kind === 'search') {
    if (policy.mode === 'off') {
      return denied('network-off', `网络档位为 off，禁止 ${toolName} 出网`, null, policy.mode)
    }
    return {
      verdict: 'allow',
      rule: 'network-allow',
      reason: `搜索 provider 由部署配置，档位 ${policy.mode} 允许 ${toolName}`,
      host: null,
      mode: policy.mode,
    }
  }

  const first = egress.hosts[0] ?? null
  if (policy.mode === 'off') {
    return denied(
      'network-off',
      `网络档位为 off，禁止 ${toolName} 出网${first === null ? '' : `（${first}）`}`,
      first,
      policy.mode,
    )
  }

  if (egress.unresolved) {
    if (policy.mode === 'allowlist') {
      return denied(
        'network-unresolved',
        `${toolName} 的出网目标不在白名单内（无法解析域名）`,
        null,
        policy.mode,
      )
    }
    return {
      verdict: 'ask',
      rule: 'network-ask',
      reason: `${toolName} 的出网目标无法解析，需要 owner 确认`,
      host: null,
      mode: policy.mode,
    }
  }

  for (const host of egress.hosts) {
    if (isAllowlisted(host, policy.allowlist)) continue
    if (isPrivateHost(host)) {
      return denied(
        'network-private',
        `禁止访问本机/内网地址：${host}`,
        host,
        policy.mode,
      )
    }
    if (policy.mode === 'allowlist') {
      return denied(
        'network-allowlist',
        `目标 ${host} 不在网络白名单内`,
        host,
        policy.mode,
      )
    }
    return {
      verdict: 'ask',
      rule: 'network-ask',
      reason: `目标 ${host} 未见过的出网地址，需要 owner 确认`,
      host,
      mode: policy.mode,
    }
  }

  return {
    verdict: 'allow',
    rule: 'network-allow',
    reason: `目标 ${egress.hosts.join(', ')} 在网络白名单内`,
    host: first,
    mode: policy.mode,
  }
}
