#!/usr/bin/env node
/**
 * Release identity for users and support (docs/31 §4.1).
 *
 *   node scripts/version.mjs [--root <dir>] [--json]
 *
 * Reads through `scripts/lib/release-info.mjs` so source checkouts, source
 * archives and runtime archives all report the same shape. `--json` is the one
 * artifact a user needs to attach to a bug report.
 */
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import { checkManifestCompat } from './lib/compat.mjs'
import { readReleaseInfo } from './lib/release-info.mjs'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const options = { root: defaultRoot, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--root') {
      index += 1
      if (argv[index] === undefined) throw new Error('--root needs a value')
      options.root = resolve(argv[index])
    } else if (arg.startsWith('--root=')) options.root = resolve(arg.slice('--root='.length))
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log([
      'usage: node scripts/version.mjs [--root <dir>] [--json]',
      '',
      '  --json   machine-readable release identity; safe to paste in a bug report',
      '  --root   inspect another installed directory instead of this one',
    ].join('\n'))
    return 0
  }
  const info = readReleaseInfo(options.root)
  const compat = checkManifestCompat({
    artifactSchema: info.artifactSchema,
    platform: info.platform,
    node: info.node,
    dsh: info.dsh,
  })
  const report = {
    ok: compat.ok,
    ...info,
    compat: { ok: compat.ok, problems: compat.problems },
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return compat.ok ? 0 : 1
  }
  console.log(`wfxm ${info.version ?? 'unknown'} (${info.kind})`)
  console.log(`commit:   ${info.commit ?? 'unknown'}`)
  console.log(`root:     ${info.root}`)
  console.log(`manifest: ${info.manifestPath ?? '(none; source checkout)'}`)
  if (info.node) console.log(`node:     ${info.node}`)
  if (info.dsh) console.log(`dsh:      ${info.dsh}`)
  if (info.platform) console.log(`platform: ${info.platform}`)
  for (const problem of compat.problems) console.log(`${problem.level} ${problem.id}: ${problem.message}`)
  return compat.ok ? 0 : 1
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`version: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}
