#!/usr/bin/env node
/**
 * Prompt-asset drift gate (docs/25 A-1).
 *
 * Natural-language assets are code: a wording change alters model behavior even
 * when no TypeScript file changes. This suite pins each asset to
 * `id + version + sha256` in `plugins/orchestrator/assets/prompt-assets.json` so
 * the version recorded in `route_decisions.prompt_version` always maps back to
 * one exact text.
 *
 *   node scripts/verify-prompt-assets.mjs            # check (CI / verify-all)
 *   node scripts/verify-prompt-assets.mjs --update   # rewrite hashes after a bump
 *
 * `--update` refuses to rewrite a code-declared asset (decision / persona) whose
 * content changed under the same version: bump the constant first, then update.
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

const { listPromptAssets } = await import(pathToFileURL(join(packageRoot, 'lib', 'index.js')).href)

/**
 * AGENTS.md is injected by dsh's agent-instructions plugin (64 KB truncation),
 * so it is versioned too. It has no runtime constant; the manifest is its
 * version book.
 */
function agentInstructionsAsset() {
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  return { id: 'agent.instructions', hash: hashText(text) }
}

function runtimeAssets() {
  return listPromptAssets().map((asset) => ({
    id: asset.id,
    version: asset.version,
    hash: asset.hash,
    stamp: asset.stamp,
  }))
}

function readManifest() {
  if (!existsSync(manifestPath)) {
    if (update) return { assets: [] }
    throw new Error(`${manifestPath}: missing (run --update to create it)`)
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.assets)) {
    throw new Error(`${manifestPath}: expected an "assets" array`)
  }
  return parsed
}

function main() {
  const runtime = runtimeAssets()
  const current = [
    ...runtime,
    { ...agentInstructionsAsset(), version: null, stamp: null },
  ]

  // Runtime stamps are part of the contract: `${id}@${version}:${hash12}`.
  for (const asset of runtime) {
    if (!/^[0-9a-f]{64}$/.test(asset.hash)) {
      throw new Error(`${asset.id}: hash is not sha256 hex`)
    }
    if (asset.stamp !== `${asset.id}@${asset.version}:${asset.hash.slice(0, 12)}`) {
      throw new Error(`${asset.id}: stamp ${asset.stamp} does not match id@version:hash12`)
    }
  }

  const manifest = readManifest()
  const known = new Map(manifest.assets.map((asset) => [asset.id, asset]))
  const problems = []
  const next = []

  for (const asset of current) {
    const previous = known.get(asset.id)
    const changed = previous === undefined || previous.hash !== asset.hash
    let version = asset.version ?? previous?.version ?? 1

    if (previous === undefined) {
      if (!update) {
        problems.push(`${asset.id}: not in the manifest (run --update to add it)`)
        continue
      }
    } else if (!Number.isInteger(previous.version) || previous.version < 1) {
      problems.push(`${asset.id}: manifest version must be a positive integer`)
      continue
    } else if (changed && asset.version !== null && asset.version === previous.version) {
      problems.push(
        `${asset.id}: content changed but version stayed ${previous.version}; `
          + 'bump the version, then rerun with --update',
      )
      continue
    } else if (changed && asset.version === null && !update) {
      problems.push(
        `${asset.id}: content changed since manifest v${previous.version}; `
          + 'bump version in prompt-assets.json, then rerun with --update',
      )
      continue
    } else if (changed && asset.version === null) {
      version = previous.version + 1
    }

    if (asset.version !== null && previous !== undefined && asset.version < previous.version) {
      problems.push(`${asset.id}: version went backwards (${previous.version} -> ${asset.version})`)
      continue
    }

    next.push({ id: asset.id, version, hash: asset.hash })
  }

  for (const stale of manifest.assets) {
    if (!current.some((asset) => asset.id === stale.id)) {
      problems.push(`${stale.id}: in the manifest but no longer produced by the code`)
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`  ✗ ${problem}`)
    process.exitCode = 1
    return
  }

  if (update) {
    const document = {
      note: 'docs/25 A-1 prompt assets. Code-declared assets: bump the version constant, then run --update. agent.instructions: run --update, which bumps its version.',
      assets: next.sort((left, right) => left.id.localeCompare(right.id)),
    }
    writeFileSync(manifestPath, `${JSON.stringify(document, null, 2)}\n`)
    console.log(`prompt-assets: updated ${next.length} asset(s) in ${manifestPath}`)
    return
  }

  console.log(
    `prompt-assets: ${next.length} asset(s) pinned — `
      + next.map((asset) => `${asset.id}@${asset.version}:${asset.hash.slice(0, 12)}`).join(' '),
  )
}

try {
  main()
} catch (error) {
  console.error(`prompt-assets: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
