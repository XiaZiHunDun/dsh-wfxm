#!/usr/bin/env node
/**
 * 把任意 `@dsh-wfxm/*` 插件挂到 dsh profile（幂等）。
 *
 * dsh 的 profile 是运行期状态，不在本仓；这个脚本只做接线：
 *   - package.json 的 `dependencies` 增加 `link:<packageDir>`
 *   - `dsh.profile.bundles` 追加 bundle 名
 *   - `node_modules/<bundle>` 建绝对符号链接
 *
 * 例：
 *   # 本机：把任务工具挂进前台常驻会话
 *   node scripts/install-profile-bundle.mjs \
 *     --bundle @dsh-wfxm/tasks \
 *     --package-dir plugins/tasks \
 *     --profile-dir ~/.dsh/profiles/sdk
 *
 *   # 生产机：链接必须指向安装版
 *   node scripts/install-profile-bundle.mjs \
 *     --bundle @dsh-wfxm/tasks \
 *     --package-dir /opt/dsh-wfxm/current/plugins/tasks \
 *     --profile-dir /var/lib/dsh-wfxm/home/.dsh/profiles/sdk
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const DEFAULT_BUNDLE = '@dsh-wfxm/tasks'

function parseArgs(argv) {
  const options = { bundle: DEFAULT_BUNDLE, packageDir: null, profileDir: null, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (argv[index] === undefined) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--bundle') options.bundle = next()
    else if (arg.startsWith('--bundle=')) options.bundle = arg.slice('--bundle='.length)
    else if (arg === '--package-dir') options.packageDir = resolve(next())
    else if (arg.startsWith('--package-dir=')) options.packageDir = resolve(arg.slice('--package-dir='.length))
    else if (arg === '--profile-dir') options.profileDir = resolve(next())
    else if (arg.startsWith('--profile-dir=')) options.profileDir = resolve(arg.slice('--profile-dir='.length))
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!options.bundle.startsWith('@dsh-wfxm/')) {
    throw new Error(`--bundle must be a @dsh-wfxm/* package, got ${options.bundle}`)
  }
  if (options.packageDir === null) throw new Error('--package-dir is required')
  if (options.profileDir === null) throw new Error('--profile-dir is required')
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const pkgFile = join(options.packageDir, 'package.json')
  if (!existsSync(pkgFile)) throw new Error(`package not found: ${pkgFile}`)
  const installed = JSON.parse(readFileSync(pkgFile, 'utf8'))
  if (installed.name !== options.bundle) {
    throw new Error(`package name ${installed.name} does not match bundle ${options.bundle}`)
  }

  const profileFile = join(options.profileDir, 'package.json')
  if (!existsSync(profileFile)) throw new Error(`profile package.json not found: ${profileFile}`)
  const pkg = JSON.parse(readFileSync(profileFile, 'utf8'))
  const changes = []

  pkg.dependencies ??= {}
  const linkTarget = `link:${options.packageDir}`
  if (pkg.dependencies[options.bundle] !== linkTarget) {
    pkg.dependencies[options.bundle] = linkTarget
    changes.push(`dependencies ${options.bundle} = ${linkTarget}`)
  }

  const bundles = pkg.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw new Error(`profile package.json has no dsh.profile.bundles: ${profileFile}`)
  if (!bundles.includes(options.bundle)) {
    bundles.push(options.bundle)
    changes.push(`bundles += ${options.bundle}`)
  }

  const linkPath = join(options.profileDir, 'node_modules', options.bundle)
  let linkState = 'present'
  let stat = null
  try {
    stat = lstatSync(linkPath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (stat !== null && !stat.isSymbolicLink()) {
    throw new Error(`refusing to replace non-symlink profile package path: ${linkPath}`)
  }
  const currentTarget = stat === null ? null : readlinkSync(linkPath)
  if (currentTarget !== options.packageDir) {
    linkState = stat === null ? 'created' : 'updated'
    if (!options.dryRun) {
      mkdirSync(dirname(linkPath), { recursive: true })
      if (stat !== null) unlinkSync(linkPath)
      symlinkSync(options.packageDir, linkPath)
    }
    changes.push(`node_modules/${options.bundle} -> ${options.packageDir}`)
  }

  if (changes.length > 0 && !options.dryRun) {
    writeFileSync(profileFile, `${JSON.stringify(pkg, null, 2)}\n`)
  }

  console.log(JSON.stringify({
    ok: true,
    bundle: options.bundle,
    profileDir: options.profileDir,
    packageDir: options.packageDir,
    dryRun: options.dryRun,
    changed: changes.length > 0,
    changes,
    link: linkState,
  }, null, 2))
}

try {
  main()
} catch (error) {
  console.error(`install-profile-bundle: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
