#!/usr/bin/env node
/**
 * Optional `dsh-wfxm` command on PATH (docs/16 §1.3).
 *
 *   node scripts/install-cli.mjs [--dir <dir>] [--force] [--json]
 *
 * Symlinks the launcher from this checkout/release into `~/.local/bin` (or
 * `--dir`). A release installed under `<root>/releases/<version>` links to
 * `<root>/current/dsh-wfxm` when that stable path exists, so upgrades keep the
 * same command. Nothing is copied and no privilege is required.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  accessSync,
  constants,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const launcher = join(root, 'dsh-wfxm')

function usage() {
  return [
    'usage: node scripts/install-cli.mjs [--dir <dir>] [--force] [--json]',
    '',
    'options:',
    '  --dir <dir>   target directory (default ~/.local/bin)',
    '  --force       replace an existing entry that points somewhere else',
    '  --json        machine-readable result',
    '',
    'After linking, `dsh-wfxm <command>` works from any directory.',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { dir: null, force: false, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--force') options.force = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dir') {
      index += 1
      if (argv[index] === undefined) throw new Error('--dir needs a value')
      options.dir = resolve(argv[index])
    } else if (arg.startsWith('--dir=')) options.dir = resolve(arg.slice('--dir='.length))
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

// A release checkout is immutable; the `current` sibling is what upgrades move.
function stableLauncher() {
  if (basename(dirname(root)) !== 'releases') return launcher
  const current = join(dirname(dirname(root)), 'current', 'dsh-wfxm')
  return existsSync(current) ? current : launcher
}

function lstat(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return 0
  }
  if (!existsSync(launcher)) throw new Error(`launcher not found: ${launcher}`)
  accessSync(launcher, constants.X_OK)

  const targetDir = options.dir ?? join(process.env.HOME?.trim() || homedir(), '.local', 'bin')
  const target = join(targetDir, 'dsh-wfxm')
  const source = stableLauncher()
  mkdirSync(targetDir, { recursive: true, mode: 0o755 })
  chmodSync(targetDir, 0o755)

  const state = lstat(target)
  let replaced = false
  if (state !== null) {
    const alreadyLinked = state.isSymbolicLink() && resolve(dirname(target), readlinkSync(target)) === source
    if (!alreadyLinked) {
      if (!options.force) {
        throw new Error(`${target} exists; rerun with --force to replace it`)
      }
      if (state.isDirectory()) throw new Error(`${target} is a directory; remove it manually`)
      unlinkSync(target)
      replaced = true
    }
  }
  if (lstat(target) === null) symlinkSync(source, target)

  const onPath = (process.env.PATH ?? '').split(':').includes(targetDir)
  const report = {
    ok: true,
    target,
    launcher: source,
    replaced,
    onPath,
    ...(onPath ? {} : { pathHint: `export PATH="${targetDir}:$PATH"` }),
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  console.log(`${replaced ? 'relinked' : 'linked'} ${target} -> ${source}`)
  if (!onPath) console.log(`note: ${targetDir} is not on PATH; add: ${report.pathHint}`)
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`install-cli: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
