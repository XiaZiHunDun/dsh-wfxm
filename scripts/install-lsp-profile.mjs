#!/usr/bin/env node
/**
 * docs/25 B-3：把可选 LSP 工具接进 dsh profile（幂等）。
 *
 * executor 用 `dsh --json`，不接受 `--patch`，所以 LSP 只能写进 profile 的
 * `cordis.patch.yml`。这个脚本把两件手工步骤固定下来：
 *   1. profile `package.json` 的 `dependencies` 固定三个 `@deepseek-ai/dsh-lsp*`；
 *   2. 向 `cordis.patch.yml` 追加 `insert` 块（`id: lsp` / `lsp-stdio` / `tool-lsp`）。
 *
 * 语言服务器命令默认取 `~/.local/bin/typescript-language-server`（cron 的 PATH
 * 也能启动）；找不到时退回裸命令并在输出里给安装提示。
 *
 * 用法：
 *   node scripts/install-lsp-profile.mjs [--profile-dir <dir>] [--version <v>]
 *                                        [--command <typescript-language-server>]
 *                                        [--install] [--dry-run]
 *
 *   --install  在 profile 目录执行 `pnpm add`（需要网络），否则只接线并报告缺失。
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const LSP_PACKAGES = [
  '@deepseek-ai/dsh-lsp',
  '@deepseek-ai/dsh-lsp-stdio',
  '@deepseek-ai/dsh-tool-lsp',
]
export const DEFAULT_LSP_VERSION = '0.2.1-rc.2'
export const PATCH_MARKER = '# docs/25 B-3: node LSP tools'

/** Absolute command when possible: cron cannot resolve a developer PATH. */
export function resolveLanguageServerCommand(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const userLocal = join(homedir(), '.local', 'bin', 'typescript-language-server')
  if (existsSync(userLocal)) return userLocal
  const which = spawnSync('which', ['typescript-language-server'], { encoding: 'utf8' })
  if (which.status === 0 && which.stdout.trim() !== '') return which.stdout.trim()
  return null
}

function yamlString(value) {
  return /[\s:#']/.test(value) ? JSON.stringify(value) : value
}

/** The exact insert block; identical layout to the hand-merged profile. */
export function buildLspBlock(command) {
  return [
    `${PATCH_MARKER}（scripts/install-lsp-profile.mjs）`,
    '- insert:',
    '    - id: lsp',
    "      name: '@deepseek-ai/dsh-lsp'",
    '',
    '    - id: lsp-stdio',
    "      name: '@deepseek-ai/dsh-lsp-stdio'",
    '      config:',
    '        servers:',
    '          typescript:',
    `            command: ${yamlString(command)}`,
    "            args: ['--stdio']",
    '            extensionToLanguage:',
    "              '.ts': typescript",
    "              '.tsx': typescriptreact",
    "              '.js': javascript",
    "              '.jsx': javascriptreact",
    "              '.mjs': javascript",
    "              '.cjs': javascript",
    "              '.mts': typescript",
    "              '.cts': typescript",
    '',
    '    - id: tool-lsp',
    "      name: '@deepseek-ai/dsh-tool-lsp'",
    '',
  ].join('\n')
}

/** Detect either the script marker or the ids from a hand-merged block. */
export function hasLspBlock(text) {
  return text.includes(PATCH_MARKER)
    || /^\s*-\s*id:\s*lsp\s*$/m.test(text)
    || /name:\s*['"]?@deepseek-ai\/dsh-lsp['"]?\s*$/m.test(text)
}

export function mergeLspPatch(text, command) {
  if (hasLspBlock(text)) return { changed: false, text }
  const base = text.endsWith('\n') ? text : `${text}\n`
  return { changed: true, text: `${base}\n${buildLspBlock(command)}` }
}

function backupFile(path) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, 'Z')
  const target = `${path}.bak-lsp-${stamp}`
  copyFileSync(path, target)
  return target
}

function dependencyPresence(profileDir) {
  const missing = []
  for (const name of LSP_PACKAGES) {
    if (!existsSync(join(profileDir, 'node_modules', name, 'package.json'))) missing.push(name)
  }
  return missing
}

/** tsserver ships with typescript; the language server needs it resolvable. */
export function toolchainWarnings(command) {
  const warnings = []
  if (command === null) {
    warnings.push('typescript-language-server 未找到；安装：npm i -g --prefix ~/.local typescript@5.9.3 typescript-language-server')
  }
  const candidates = [
    join(homedir(), '.local', 'lib', 'node_modules', 'typescript', 'lib', 'tsserver.js'),
  ]
  if (!candidates.some((path) => existsSync(path))) {
    warnings.push('未找到带 lib/tsserver.js 的 typescript；安装：npm i -g --prefix ~/.local typescript@5.9.3')
  }
  return warnings
}

/**
 * Wire one profile. Pure-ish: returns what changed; writes only when not dryRun.
 * `runPnpm` is injectable so the verification suite never installs anything.
 */
export function installLspProfile(options) {
  const profileDir = resolve(options.profileDir)
  const version = options.version ?? DEFAULT_LSP_VERSION
  const dryRun = options.dryRun === true
  const pkgPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(pkgPath)) throw new Error(`profile package.json not found: ${pkgPath}`)
  if (!existsSync(patchPath)) throw new Error(`profile cordis.patch.yml not found: ${patchPath}`)

  const command = resolveLanguageServerCommand(options.command)
  const changes = []
  const notes = []

  if (options.install === true) {
    const runPnpm = options.runPnpm ?? ((args, cwd) => spawnSync('pnpm', args, { cwd, stdio: 'inherit' }))
    const result = runPnpm(['add', ...LSP_PACKAGES.map((name) => `${name}@${version}`)], profileDir)
    if (result.status !== 0) {
      throw new Error(`pnpm add failed with code ${result.status ?? result.error?.message ?? 'unknown'}`)
    }
    notes.push(`pnpm add ${LSP_PACKAGES.map((name) => `${name}@${version}`).join(' ')}`)
  }

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dependencies ??= {}
  for (const name of LSP_PACKAGES) {
    if (pkg.dependencies[name] !== version) {
      pkg.dependencies[name] = version
      changes.push(`dependencies ${name} = ${version}`)
    }
  }

  const before = readFileSync(patchPath, 'utf8')
  const merged = mergeLspPatch(before, command ?? 'typescript-language-server')
  let backup = null
  if ((changes.length > 0 || merged.changed) && !dryRun) {
    backup = backupFile(patchPath)
    writeFileSync(patchPath, merged.text)
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  }
  if (merged.changed) changes.push(`cordis.patch.yml += lsp insert (${command ?? 'typescript-language-server'})`)

  const missing = dependencyPresence(profileDir)
  const warnings = [...toolchainWarnings(command), ...missing.map((name) => `${name} 未安装到 profile node_modules`)]
  if (missing.length > 0 && options.install !== true) {
    warnings.push(`在 profile 目录执行：pnpm add ${LSP_PACKAGES.map((name) => `${name}@${version}`).join(' ')}`)
  }

  return {
    ok: true,
    profileDir,
    version,
    command,
    dryRun,
    changed: changes.length > 0,
    changes,
    notes,
    missing,
    warnings,
    backup,
    patchSha256: createHash('sha256').update(merged.text).digest('hex').slice(0, 12),
  }
}

function parseArgs(argv) {
  const options = {
    profileDir: join(homedir(), '.dsh', 'profiles', 'headless'),
    version: DEFAULT_LSP_VERSION,
    command: null,
    install: false,
    dryRun: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (argv[index] === undefined) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    if (arg === '--install') options.install = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--profile-dir') options.profileDir = resolve(next())
    else if (arg.startsWith('--profile-dir=')) options.profileDir = resolve(arg.slice('--profile-dir='.length))
    else if (arg === '--version') options.version = next()
    else if (arg.startsWith('--version=')) options.version = arg.slice('--version='.length)
    else if (arg === '--command') options.command = next()
    else if (arg.startsWith('--command=')) options.command = arg.slice('--command='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function main() {
  const result = installLspProfile(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
  if (result.missing.length > 0 && result.notes.length === 0) {
    // Wiring is still useful, so this is a warning rather than a failure.
    console.error('install-lsp-profile: dependencies missing (re-run with --install or follow the commands above)')
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main()
  } catch (error) {
    console.error(`install-lsp-profile: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
