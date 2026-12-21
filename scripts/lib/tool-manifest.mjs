/**
 * docs/25 A-3 / A-6: one static view of the tool face.
 *
 * Scans `plugins/<plugin>/src/**\/*.ts` for `defineTool({ ... })` declarations
 * and `*_TOOL_RISK` maps. Both `scripts/tools.mjs` (runtime-ish listing) and
 * `scripts/verify-tool-manifest.mjs` (gate) use this so the two cannot drift.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const DEFINE_SLICE = 1_800

function walk(dir, visit) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, visit)
    else visit(path)
  }
}

/** `name -> 'R0'..'R3'` for every `*_TOOL_RISK` map in one file. */
export function parseRiskMaps(text) {
  const entries = []
  for (const match of text.matchAll(/const\s+([A-Z_]+_TOOL_RISK)\s*=\s*\{([\s\S]*?)\n\}\s*as const/g)) {
    const name = match[1]
    for (const pair of match[2].matchAll(/([a-z0-9_]+)\s*:\s*'(R[0-3])'/g)) {
      entries.push({ map: name, tool: pair[1], risk: pair[2] })
    }
  }
  return entries
}

/**
 * Render the governance-side inventory (`plugins/governance/src/policy/plugin-tools.ts`).
 * One owner for the text so `scripts/sync-tool-risk.mjs` (write) and
 * `scripts/verify-tool-manifest.mjs` (gate) can never disagree.
 */
export function renderPluginToolRisk(risks) {
  const byName = new Map()
  for (const entry of risks) {
    const seen = byName.get(entry.tool)
    if (seen !== undefined && seen !== entry.risk) {
      throw new Error(`tool ${entry.tool} has conflicting risk baselines: ${seen} vs ${entry.risk}`)
    }
    byName.set(entry.tool, entry.risk)
  }
  const lines = [...byName.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((tool) => `  ${tool}: '${byName.get(tool)}',`)
  return `/**
 * 本仓插件工具的风险基线（生成文件，勿手改）。
 *
 * 来源：各包 \`*_TOOL_RISK\`，由 \`scripts/lib/tool-manifest.mjs\` 扫描。
 * 重新生成：\`node scripts/sync-tool-risk.mjs\`
 * 一致性：\`scripts/verify-tool-manifest.mjs\` 内容不同即 FAIL。
 *
 * 与 \`builtin-tools.ts\` 合起来，治理层对每个工具都能给出代码级基线；
 * 两份都没有的名字（如运行时挂载的 MCP 工具）才落到「未登记」。
 */
export const PLUGIN_TOOL_RISK: Readonly<Record<string, 'R0' | 'R1' | 'R2' | 'R3'>> = Object.freeze({
${lines.join('\n')}
})
`
}

/**
 * @returns {{ tools: Array<{plugin, file, name, hasDescription, hasParameters, risk}>, risks: Array<{plugin, file, map, tool, risk}> }}
 */
export function scanToolManifest(root) {
  const pluginsDir = join(root, 'plugins')
  const tools = []
  const risks = []
  let plugins = []
  try {
    plugins = readdirSync(pluginsDir)
  } catch {
    return { tools, risks }
  }
  for (const plugin of plugins) {
    walk(join(pluginsDir, plugin, 'src'), (file) => {
      if (!file.endsWith('.ts')) return
      const text = readFileSync(file, 'utf8')
      const rel = relative(root, file)
      const fileRisks = parseRiskMaps(text)
      for (const entry of fileRisks) risks.push({ plugin, file: rel, ...entry })
      const riskByName = new Map(fileRisks.map((entry) => [entry.tool, entry.risk]))
      let index = 0
      while (index < text.length) {
        const at = text.indexOf('defineTool({', index)
        if (at === -1) break
        const slice = text.slice(at, at + DEFINE_SLICE)
        const name = slice.match(/\n\s*name:\s*'([a-z0-9_]+)'/)?.[1] ?? null
        // A loop may build tools with a variable name (e.g. `name: toolName`).
        const hasName = name !== null || /\n\s*name:\s*[A-Za-z_$][\w$]*/.test(slice)
        tools.push({
          plugin,
          file: rel,
          name,
          hasName,
          dynamicName: name === null && hasName,
          hasDescription: /\n\s*description:\s*[`'"]/.test(slice),
          hasParameters: /\n\s*parameters:\s*\{/.test(slice),
          risk: name === null ? null : riskByName.get(name) ?? null,
        })
        index = at + 'defineTool({'.length
      }
    })
  }
  return { tools, risks }
}
