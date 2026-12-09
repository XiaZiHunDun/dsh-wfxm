/**
 * Shared package discovery for the dependency-free build/typecheck gates.
 *
 * The repo is a pnpm workspace, but this machine has no pnpm on PATH; these
 * helpers let `node scripts/{build,typecheck}.mjs` drive each package's own
 * compiler directly. CI still uses pnpm for install/build.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * Plugin packages in dependency order. A clean checkout has no `lib/`, so
 * dependents (host, orchestrator) must compile after the packages they import
 * (`gateway`, `tasks`, ...); alphabetical order made the first build fail.
 */
export function pluginPackages(root) {
  const dir = join(root, 'plugins')
  const names = readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'tsconfig.json')))
    .sort()
  const known = new Set(names)
  const deps = new Map(names.map((name) => {
    let pkg = {}
    try {
      pkg = JSON.parse(readFileSync(join(dir, name, 'package.json'), 'utf8'))
    } catch {
      // No package.json: nothing to order against.
    }
    // Only runtime dependencies determine emit order. devDependencies here are
    // test-only (gateway ↔ knowledge/tasks form a cycle) and are not compiled
    // (tsconfig includes `src`), so counting them misorders `tasks` before
    // `gateway` on a clean checkout.
    const declared = { ...pkg.dependencies }
    return [name, Object.keys(declared)
      .filter((dep) => dep.startsWith('@dsh-wfxm/'))
      .map((dep) => dep.slice('@dsh-wfxm/'.length))
      .filter((dep) => known.has(dep))]
  }))

  const sorted = []
  const seen = new Set()
  const visiting = new Set()
  const visit = (name) => {
    if (seen.has(name) || visiting.has(name)) return
    visiting.add(name)
    for (const dep of deps.get(name) ?? []) visit(dep)
    visiting.delete(name)
    seen.add(name)
    sorted.push(name)
  }
  for (const name of names) visit(name)
  return sorted
}

/**
 * pnpm's isolated linker creates @dsh-wfxm/* links under each importer but not
 * necessarily at the workspace root. Verification scripts and a few CLI entry
 * points import sibling packages from the root, so maintain those links here.
 *
 * Returns one record per package. Existing correct links are untouched; a
 * foreign file/directory is never removed silently.
 */
export function ensureWorkspaceLinks(root, { dryRun = false } = {}) {
  const scopeDir = join(root, 'node_modules', '@dsh-wfxm')
  const results = []
  const pluginsDir = join(root, 'plugins')
  const names = readdirSync(pluginsDir)
    .filter((name) => existsSync(join(pluginsDir, name, 'package.json')))
    .sort()
  for (const name of names) {
    const packageDir = join(pluginsDir, name)
    const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
    const bundle = typeof pkg.name === 'string' ? pkg.name : `@dsh-wfxm/${name}`
    if (!bundle.startsWith('@dsh-wfxm/')) {
      throw new Error(`workspace package must use @dsh-wfxm/*: ${packageDir} has ${bundle}`)
    }
    const linkName = bundle.slice('@dsh-wfxm/'.length)
    const linkPath = join(scopeDir, linkName)
    const target = relative(scopeDir, packageDir)
    let existing = null
    try {
      existing = lstatSync(linkPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (existing !== null) {
      if (!existing.isSymbolicLink()) {
        throw new Error(`refusing to replace non-symlink workspace path: ${linkPath}`)
      }
      const actual = resolve(dirname(linkPath), readlinkSync(linkPath))
      if (actual === resolve(packageDir)) {
        results.push({ name: bundle, state: 'ok', path: linkPath })
        continue
      }
      if (existsSync(linkPath)) {
        throw new Error(`refusing to replace unexpected workspace link: ${linkPath} -> ${actual}`)
      }
      if (!dryRun) unlinkSync(linkPath)
    }
    if (!dryRun) {
      mkdirSync(scopeDir, { recursive: true })
      symlinkSync(target, linkPath, 'dir')
    }
    results.push({ name: bundle, state: dryRun ? 'would-create' : 'created', path: linkPath })
  }
  return results
}

export function packageTsc(root, name) {
  return join(root, 'plugins', name, 'node_modules', '.bin', 'tsc')
}

export function packageConfig(root, name) {
  return join(root, 'plugins', name, 'tsconfig.json')
}
