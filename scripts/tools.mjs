#!/usr/bin/env node
/**
 * docs/25 A-6: print the real tool face registered by this repository.
 *
 *   node scripts/tools.mjs          # human table
 *   node scripts/tools.mjs --json   # machine-readable
 *
 * The manifest is a static scan (see scripts/lib/tool-manifest.mjs) so it works
 * without booting dsh. `verify-tool-manifest` is the gate; this script is for
 * reconciling docs/17 §4.1 with what the plugins actually register.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanToolManifest } from './lib/tool-manifest.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const { tools } = scanToolManifest(root)
const rows = tools.filter((tool) => tool.name !== null).sort((a, b) => a.name.localeCompare(b.name))

if (argv.includes('--json')) {
  console.log(JSON.stringify(rows.map(({ name, plugin, risk, file }) => ({ name, plugin, risk, file })), null, 2))
  process.exit(0)
}

const width = Math.max(4, ...rows.map((row) => row.name.length))
console.log(`${'tool'.padEnd(width)}  risk  plugin`)
for (const row of rows) {
  console.log(`${row.name.padEnd(width)}  ${(row.risk ?? '-').padEnd(4)}  ${row.plugin}`)
}
console.log(`\n${rows.length} tool(s) across ${new Set(rows.map((row) => row.plugin)).size} plugin(s)`)
