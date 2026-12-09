#!/usr/bin/env node
/**
 * Build every plugin with its own compiler (pnpm-free fallback).
 *
 *   node scripts/build.mjs            # emit lib/
 *   node scripts/build.mjs --noEmit   # same traversal, typecheck only
 *   node scripts/build.mjs --links-only  # repair root workspace links, no tsc
 *
 * CI runs the same two commands; packages are built in dependency order so a
 * clean checkout (no `lib/`) works on the first pass.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWorkspaceLinks, packageConfig, packageTsc, pluginPackages } from './lib/packages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const noEmit = process.argv.includes('--noEmit')
const linksOnly = process.argv.includes('--links-only')
const failures = []

// Root-level imports are used by verification scripts and some CLIs. Keep the
// links in sync on every build instead of requiring a CI-specific shell step.
ensureWorkspaceLinks(root)
if (linksOnly) {
  console.log('workspace links ok')
  process.exit(0)
}

for (const name of pluginPackages(root)) {
  const tsc = packageTsc(root, name)
  if (!existsSync(tsc)) {
    failures.push(`${name}: missing ${tsc} (run pnpm install)`)
    continue
  }
  const args = ['-p', packageConfig(root, name)]
  if (noEmit) args.push('--noEmit')
  const started = Date.now()
  const run = spawnSync(tsc, args, { cwd: root, encoding: 'utf8' })
  if (run.status !== 0) {
    failures.push(`${name}: ${(run.stderr || run.stdout || '').trim().slice(0, 800)}`)
    continue
  }
  console.log(`${noEmit ? 'typecheck' : 'build'} ok  ${name} (${Date.now() - started}ms)`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`)
  process.exit(1)
}
