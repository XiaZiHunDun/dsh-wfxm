#!/usr/bin/env node
/**
 * docs/25 L4-D2: regenerate the governance-side tool risk inventory.
 *
 * Source of truth stays each package's `*_TOOL_RISK` map; this script only
 * projects the static scan into `plugins/governance/src/policy/plugin-tools.ts`
 * so the policy layer can answer "what is this tool's baseline" at runtime
 * without importing every domain package.
 *
 * Run after adding / renaming / re-rating a tool:
 *   node scripts/sync-tool-risk.mjs
 * `scripts/verify-tool-manifest.mjs` fails when the file is stale.
 */
import { writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPluginToolRisk, scanToolManifest } from './lib/tool-manifest.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'plugins', 'governance', 'src', 'policy', 'plugin-tools.ts')
const { risks } = scanToolManifest(root)
const text = renderPluginToolRisk(risks)
writeFileSync(target, text)
const count = new Set(risks.map((entry) => entry.tool)).size
console.log(`wrote ${relative(root, target)} (${count} tools)`)
