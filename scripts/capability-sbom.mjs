#!/usr/bin/env node
/**
 * docs/25 P3: local SBOM + supply-chain posture for installed capabilities.
 *
 *   node scripts/capability-sbom.mjs [--root <repo>] [--out <file>]
 *
 * Offline only: it reads the module ⑥ inventory and workspace package.json
 * files. There is no registry call and no CVE database — this is an attestation
 * of what is installed and which capabilities run code / reach the network, not
 * a vulnerability scan. The output is CycloneDX 1.5 JSON.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryStore, memoryDbPath } from '../plugins/knowledge/lib/index.js'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at === -1 || argv[at + 1] === undefined ? fallback : argv[at + 1]
}
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(flag('root', repoRoot))
const out = flag('out')

const store = createMemoryStore(memoryDbPath())
const capabilities = store.listCapabilities({ limit: 100_000 })
const components = []
const risks = []

for (const capability of capabilities) {
  components.push({
    type: capability.type === 'plugin' ? 'application' : 'library',
    name: capability.id,
    version: capability.version ?? '0.0.0',
    ...capability.source.checksum === null
      ? {}
      : { hashes: [{ alg: 'SHA-256', content: capability.source.checksum }] },
    properties: [
      { name: 'dsh:capability.type', value: capability.type },
      { name: 'dsh:capability.status', value: capability.status },
      { name: 'dsh:capability.runsCode', value: String(capability.permissions.runsCode) },
      { name: 'dsh:capability.network', value: String(capability.permissions.network) },
      { name: 'dsh:capability.fs', value: capability.permissions.fs },
      { name: 'dsh:capability.source', value: capability.source.ref },
    ],
  })
  if (capability.permissions.runsCode
    || capability.permissions.network
    || capability.permissions.fs !== 'none'
    || capability.source.checksum === null) {
    risks.push({
      id: capability.id,
      runsCode: capability.permissions.runsCode,
      network: capability.permissions.network,
      fs: capability.permissions.fs,
      checksum: capability.source.checksum === null ? null : 'sha256',
    })
  }
}
store.close()

const pluginsDir = join(root, 'plugins')
if (existsSync(pluginsDir)) {
  for (const entry of readdirSync(pluginsDir)) {
    const packagePath = join(pluginsDir, entry, 'package.json')
    if (!existsSync(packagePath)) continue
    let pkg
    try {
      pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
    } catch {
      continue
    }
    components.push({
      type: 'library',
      name: typeof pkg.name === 'string' ? pkg.name : `plugins/${entry}`,
      version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
      properties: [{ name: 'dsh:workspace', value: `plugins/${entry}` }],
    })
  }
}

const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'dsh-wfxm', name: 'capability-sbom', version: '1' }],
  },
  components,
  properties: [
    { name: 'dsh:workspaceRoot', value: root },
    { name: 'dsh:supplyChain', value: JSON.stringify(risks) },
  ],
}

const text = `${JSON.stringify(bom, null, 2)}\n`
if (out === undefined) {
  process.stdout.write(text)
} else {
  const target = resolve(root, out)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
  console.log(`wrote ${target} (${components.length} components, ${risks.length} flagged)`)
}
