#!/usr/bin/env node
/**
 * docs/25 A-3 / A-6: the tool face is a gated asset.
 *
 * Every `defineTool({ ... })` must carry a description, a parameters object and
 * a risk baseline entry, names must be unique, and a `*_TOOL_RISK` entry may not
 * point at a tool that does not exist. Running this in CI keeps docs/17 §4.1
 * reconcilable via `node scripts/tools.mjs`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPluginToolRisk, scanToolManifest } from './lib/tool-manifest.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { tools, risks } = scanToolManifest(root)

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const named = tools.filter((tool) => tool.name !== null)
const unnamed = tools.filter((tool) => tool.hasName !== true)
const dynamic = tools.filter((tool) => tool.dynamicName === true)

check('every defineTool has a name (literal or loop variable)', () => unnamed.length === 0)
check('a loop-built tool face is small and explicit', () => dynamic.length <= 3)
check('tool names are globally unique', () => {
  const seen = new Set()
  const duplicates = []
  for (const tool of named) {
    if (seen.has(tool.name)) duplicates.push(tool.name)
    seen.add(tool.name)
  }
  if (duplicates.length > 0) console.log(`      duplicate: ${duplicates.join(', ')}`)
  return duplicates.length === 0
})
check('every tool has a description', () => {
  const missing = named.filter((tool) => !tool.hasDescription).map((tool) => `${tool.file}:${tool.name}`)
  if (missing.length > 0) console.log(`      missing: ${missing.join(', ')}`)
  return missing.length === 0
})
check('every tool has a parameters object', () => {
  const missing = named.filter((tool) => !tool.hasParameters).map((tool) => `${tool.file}:${tool.name}`)
  if (missing.length > 0) console.log(`      missing: ${missing.join(', ')}`)
  return missing.length === 0
})
check('every literal-named tool has a risk baseline', () => {
  const missing = named.filter((tool) => tool.risk === null).map((tool) => `${tool.file}:${tool.name}`)
  if (missing.length > 0) console.log(`      missing: ${missing.join(', ')}`)
  return missing.length === 0
})
check('every risk map is well-formed', () => risks.every((entry) => /^(R[0-3])$/.test(entry.risk)))
check('the generated governance risk inventory is up to date', () => {
  // L4-D2：治理层用这份生成表回答「这个工具的基线是什么」，内容过期就等于
  // 运行期基线与设计面脱节。修法：`node scripts/sync-tool-risk.mjs`。
  const target = join(root, 'plugins', 'governance', 'src', 'policy', 'plugin-tools.ts')
  const expected = renderPluginToolRisk(risks)
  const actual = existsSync(target) ? readFileSync(target, 'utf8') : ''
  if (actual !== expected) console.log('      stale: run node scripts/sync-tool-risk.mjs')
  return actual === expected
})
check('the domain plugins still expose a tool face', () => {
  const required = ['gateway', 'knowledge', 'tasks', 'calendar', 'finance', 'health', 'home', 'mail', 'svcops']
  const present = new Set(named.map((tool) => tool.plugin))
  return required.every((plugin) => present.has(plugin))
})
check('read-only memory/retrieval tools are registered', () => {
  const names = new Set(named.map((tool) => tool.name))
  return ['mem_facts', 'mem_recall', 'file_ref', 'session_search', 'mem_provider_health']
    .every((name) => names.has(name))
})

console.log(`\n${pass} passed · ${fail} failed · ${named.length} tools`)
if (fail > 0) process.exit(1)
