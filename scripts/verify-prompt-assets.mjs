#!/usr/bin/env node
/**
 * Prompt-asset drift gate (docs/25 A-1 / docs/33 §4.1, slice S-C).
 *
 * Natural-language assets are code: a wording change alters model behavior even
 * when no TypeScript file changes. This suite pins them to
 * `id + version + sha256` in `plugins/orchestrator/assets/prompt-assets.json`.
 *
 * The decision prompt is split into blocks (`frontdesk.identity`,
 * `frontdesk.data-layer`, `frontdesk.contract`, `frontdesk.rules`,
 * `frontdesk.tools`, `frontdesk.media`), each compared on its own, so a change
 * in one block does not force the whole prompt to a new version. The runtime
 * records a composite stamp (`fd:1+data:1+contract:1+rules:1+tools:1+media:1`)
 * in `route_decisions.prompt_version`; this file keeps that stamp meaningful.
 *
 *   node scripts/verify-prompt-assets.mjs            # check (CI / verify-all)
 *   node scripts/verify-prompt-assets.mjs --update   # rewrite hashes after a bump
 *
 * `--update` refuses to rewrite a code-declared asset or block whose content
 * changed under the same version: bump that version first, then update.
 * `AGENTS.md` has no runtime constant, so `--update` bumps its manifest version
 * automatically — do not bump it by hand.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = join(root, 'plugins', 'orchestrator')
const manifestPath = join(packageRoot, 'assets', 'prompt-assets.json')
const update = process.argv.includes('--update')

function hashText(text) {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

/** The orchestrator declares no build script while the lockfile is frozen. */
function buildIfStale() {
  const lib = join(packageRoot, 'lib', 'index.js')
  const srcDir = join(packageRoot, 'src')
  const libTime = existsSync(lib) ? statSync(lib).mtimeMs : 0
  const newestSrc = readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .reduce((max, name) => Math.max(max, statSync(join(srcDir, name)).mtimeMs), 0)
  if (libTime < newestSrc) {
    const tsc = join(root, 'plugins', 'executor', 'node_modules', 'typescript', 'bin', 'tsc')
    execFileSync(process.execPath, [tsc, '-p', join(packageRoot, 'tsconfig.json')], { stdio: 'inherit' })
  }
}
buildIfStale()

const { listPromptAssets, listPromptBlocks } = await import(
  pathToFileURL(join(packageRoot, 'lib', 'index.js')).href
)

/**
 * AGENTS.md is injected by dsh's agent-instructions plugin (64 KB truncation),
 * so it is versioned too. It has no runtime constant; the manifest is its
 * version book, and `--update` bumps it.
 */
function agentInstructionsAsset() {
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  return { id: 'agent.instructions', hash: hashText(text), version: null, autoVersion: true }
}

function runtimeAssets() {
  return [
    ...listPromptAssets().map((asset) => ({
      id: asset.id,
      version: asset.version,
      hash: asset.hash,
      stamp: asset.stamp,
      autoVersion: false,
    })),
    agentInstructionsAsset(),
  ]
}

function runtimeBlocks() {
  return listPromptBlocks().map((block) => ({
    id: block.id,
    version: block.version,
    hash: block.hash,
    stamp: block.stamp,
    autoVersion: false,
  }))
}

function readManifest() {
  if (!existsSync(manifestPath)) {
    if (update) return { assets: [], blocks: [] }
    throw new Error(`${manifestPath}: missing (run --update to create it)`)
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.assets)) {
    throw new Error(`${manifestPath}: expected an "assets" array`)
  }
  if (parsed.blocks !== undefined && !Array.isArray(parsed.blocks)) {
    throw new Error(`${manifestPath}: expected a "blocks" array`)
  }
  return { assets: parsed.assets, blocks: parsed.blocks ?? [] }
}

/**
 * One rule set for every versioned thing: a hash change under the same version
 * is a hard error, unless the entry has no runtime constant (`agent.instructions`),
 * where `--update` bumps it.
 */
function reconcile(current, previousList, problems) {
  const known = new Map(previousList.map((entry) => [entry.id, entry]))
  const next = []

  for (const entry of current) {
    const previous = known.get(entry.id)
    const changed = previous === undefined || previous.hash !== entry.hash
    let version = entry.version ?? previous?.version ?? 1

    if (previous === undefined) {
      if (!update) {
        problems.push(`${entry.id}: not in the manifest (run --update to add it)`)
        continue
      }
    } else if (!Number.isInteger(previous.version) || previous.version < 1) {
      problems.push(`${entry.id}: manifest version must be a positive integer`)
      continue
    } else if (changed && entry.version !== null && entry.version === previous.version) {
      problems.push(
        `${entry.id}: content changed but version stayed ${previous.version}; `
          + 'bump the version, then rerun with --update',
      )
      continue
    } else if (changed && entry.autoVersion && !update) {
      problems.push(
        `${entry.id}: content changed since manifest v${previous.version}; `
          + 'rerun with --update to bump it',
      )
      continue
    } else if (changed && entry.autoVersion) {
      version = previous.version + 1
    }

    if (entry.version !== null && previous !== undefined && entry.version < previous.version) {
      problems.push(`${entry.id}: version went backwards (${previous.version} -> ${entry.version})`)
      continue
    }

    next.push({ id: entry.id, version, hash: entry.hash })
  }

  for (const stale of previousList) {
    if (!current.some((entry) => entry.id === stale.id)) {
      problems.push(`${stale.id}: in the manifest but no longer produced by the code`)
    }
  }

  return next.sort((left, right) => left.id.localeCompare(right.id))
}

function main() {
  const current = runtimeAssets()
  const blocks = runtimeBlocks()

  // Runtime stamps are part of the contract: `${id}@${version}:${hash12}`.
  for (const entry of [...current, ...blocks]) {
    if (entry.version === null) continue
    if (!/^[0-9a-f]{64}$/.test(entry.hash)) {
      throw new Error(`${entry.id}: hash is not sha256 hex`)
    }
    if (entry.stamp !== `${entry.id}@${entry.version}:${entry.hash.slice(0, 12)}`) {
      throw new Error(`${entry.id}: stamp ${entry.stamp} does not match id@version:hash12`)
    }
  }

  const manifest = readManifest()
  const problems = []
  const nextAssets = reconcile(current, manifest.assets, problems)
  const nextBlocks = reconcile(blocks, manifest.blocks, problems)

  if (problems.length > 0) {
    for (const problem of problems) console.error(`  ✗ ${problem}`)
    process.exitCode = 1
    return
  }

  if (update) {
    const document = {
      note: 'docs/25 A-1 / docs/33 §4.1 prompt assets. Code-declared assets/blocks: bump the version constant, then run --update. agent.instructions: run --update, which bumps its version.',
      assets: nextAssets,
      blocks: nextBlocks,
    }
    writeFileSync(manifestPath, `${JSON.stringify(document, null, 2)}\n`)
    console.log(`prompt-assets: updated ${nextAssets.length} asset(s) and ${nextBlocks.length} block(s) in ${manifestPath}`)
    return
  }

  console.log(
    `prompt-assets: ${nextAssets.length} asset(s) + ${nextBlocks.length} block(s) pinned — `
      + [...nextAssets, ...nextBlocks].map((entry) => `${entry.id}@${entry.version}:${entry.hash.slice(0, 12)}`).join(' '),
  )
}

try {
  main()
} catch (error) {
  console.error(`prompt-assets: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
