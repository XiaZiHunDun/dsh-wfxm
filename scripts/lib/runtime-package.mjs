/**
 * Runtime-tree assembly for versioned release archives (docs/30 P1).
 *
 * Unlike the source artifact, this tree contains emitted lib/ files and a
 * production dependency tree. Only explicit runtime files are copied: no .git,
 * .wfxm, local databases, credentials, TypeScript sources, benchmarks or test
 * fixtures. Relative script imports are followed to their dependency closure.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { ARTIFACT_SCHEMA, DSH_PINNED_VERSION, NODE_MIN_VERSION, SUPPORTED_PLATFORM } from './compat.mjs'

/**
 * Remove dependency CLI shims throughout the real runtime tree. pnpm can put
 * node_modules/.bin links inside third-party packages as well as the root.
 * Symlinked workspace directories are not followed.
 */
export function removeDependencyBinDirectories(root) {
  let removed = 0
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const path = join(directory, entry.name)
      if (entry.name === '.bin' && basename(directory) === 'node_modules') {
        rmSync(path, { recursive: true, force: true })
        removed += 1
        continue
      }
      visit(path)
    }
  }
  visit(root)
  return removed
}

const ROOT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'README.md',
  'AGENTS.md',
  'dsh-wfxm',
  'install.sh',
]

const SCRIPT_ENTRIES = [
  'build.mjs',
  'serve.mjs',
  'service.mjs',
  'deploy-user.mjs',
  'version.mjs',
  'config.mjs',
  'setup.mjs',
  'install.mjs',
  'doctor.mjs',
  'wfxm.mjs',
  'setup-feishu.mjs',
  'install-cli.mjs',
  'pair.mjs',
  'upgrade.mjs',
  'model.mjs',
  // `update` needs its own verifier inside the installed tree: it runs from the
  // current release and must verify the next archive before switching.
  'update.mjs',
  'release-artifact.mjs',
  'install-profiles.mjs',
  'install-profile-bundle.mjs',
  'backup.mjs',
  'restore-drill.mjs',
  'attachments.mjs',
  'media.mjs',
  'health-alert.mjs',
  'projects.mjs',
  'tools.mjs',
  'trace.mjs',
  'locks.mjs',
  'isolation.mjs',
  'capability-install.mjs',
  'eval/nightly.mjs',
  'eval/snapshot.mjs',
  'eval/export-traces.mjs',
]

const PLUGIN_RUNTIME_ITEMS = ['lib', 'migrations', 'assets', 'cordis.patch.yml']
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/gs

function copyFile(sourceRoot, targetRoot, file) {
  const source = join(sourceRoot, file)
  if (!existsSync(source) || !statSync(source).isFile()) return false
  const target = join(targetRoot, file)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target)
  return true
}

function relativeImportDependencies(sourceRoot, file) {
  const source = readFileSync(resolve(sourceRoot, file), 'utf8')
  const dependencies = []
  for (const match of source.matchAll(IMPORT_RE)) {
    const specifier = match[1]
    if (!specifier.startsWith('.')) continue
    const base = resolve(sourceRoot, dirname(file), specifier)
    let resolved = false
    for (const candidate of [base, `${base}.mjs`, join(base, 'index.mjs')]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        dependencies.push(relative(sourceRoot, candidate))
        resolved = true
        break
      }
    }
    // Preserve unresolved specifiers so the closure check fails instead of
    // silently dropping an import and producing a broken runtime archive.
    if (!resolved) dependencies.push(relative(sourceRoot, base))
  }
  return dependencies
}

export function assembleRuntimeTree(sourceRoot, targetRoot, { version, commit } = {}) {
  mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
  for (const file of ROOT_FILES) copyFile(sourceRoot, targetRoot, file)
  if (existsSync(join(sourceRoot, 'config'))) {
    cpSync(join(sourceRoot, 'config'), join(targetRoot, 'config'), { recursive: true })
  }
  copyFile(sourceRoot, targetRoot, 'docs/16-部署与运行.md')
  copyFile(sourceRoot, targetRoot, 'docs/30-开源部署与首次安装方案.md')
  copyFile(sourceRoot, targetRoot, 'docs/README.md')
  // The one-file install entry: `install.sh` copies this template to
  // `~/.config/dsh-wfxm/deploy.env` on first run.
  copyFile(sourceRoot, targetRoot, 'deploy/wfxm.env.example')

  const queue = SCRIPT_ENTRIES.map((file) => `scripts/${file}`)
  const scripts = new Set()
  while (queue.length > 0) {
    const file = queue.shift()
    if (scripts.has(file) || !existsSync(join(sourceRoot, file))) continue
    scripts.add(file)
    queue.push(...relativeImportDependencies(sourceRoot, file))
  }
  for (const file of scripts) copyFile(sourceRoot, targetRoot, file)

  const pluginsSource = join(sourceRoot, 'plugins')
  const copiedPlugins = []
  for (const name of existsSync(pluginsSource) ? readdirSync(pluginsSource) : []) {
    const sourceDir = join(pluginsSource, name)
    if (!statSync(sourceDir).isDirectory() || !existsSync(join(sourceDir, 'package.json'))) continue
    const targetDir = join(targetRoot, 'plugins', name)
    mkdirSync(targetDir, { recursive: true })
    for (const item of PLUGIN_RUNTIME_ITEMS) {
      const source = join(sourceDir, item)
      if (existsSync(source)) cpSync(source, join(targetDir, item), { recursive: true, dereference: false })
    }
    copyFile(sourceRoot, targetRoot, `plugins/${name}/package.json`)
    // Operational CLIs (pairing, replay, mail query) are small and do not
    // require the verification harness or TypeScript sources.
    const scriptsDir = join(sourceDir, 'scripts')
    if (existsSync(scriptsDir)) {
      for (const file of readdirSync(scriptsDir)) {
        if (file.startsWith('verify-') || file.endsWith('.test.mjs')) continue
        copyFile(sourceRoot, targetRoot, `plugins/${name}/scripts/${file}`)
      }
    }
    copiedPlugins.push(name)
  }

  const pkg = JSON.parse(readFileSync(join(targetRoot, 'package.json'), 'utf8'))
  pkg.scripts = {
    serve: 'node scripts/serve.mjs',
    'serve:check': 'node scripts/serve.mjs --check',
    doctor: 'node scripts/doctor.mjs',
    'doctor:fix': 'node scripts/doctor.mjs --fix',
    wfxm: 'node scripts/wfxm.mjs',
    setup: 'node scripts/setup.mjs',
    'setup:feishu': 'node scripts/setup-feishu.mjs',
    pair: 'node scripts/pair.mjs',
    upgrade: 'node scripts/upgrade.mjs',
    model: 'node scripts/model.mjs',
    'profiles:install': 'node scripts/install-profiles.mjs --fix',
    service: 'node scripts/service.mjs',
    backup: 'node scripts/backup.mjs',
    'restore:drill': 'node scripts/restore-drill.mjs',
  }
  pkg.private = true
  pkg.dshWfxmRuntime = {
    kind: 'dsh-wfxm-runtime',
    version: version ?? null,
    commit: commit ?? null,
    node: `>=${NODE_MIN_VERSION}`,
    pnpm: '11.28.5',
    dsh: DSH_PINNED_VERSION,
    artifactSchema: ARTIFACT_SCHEMA,
    verifiedPlatform: SUPPORTED_PLATFORM,
  }
  writeFileSync(join(targetRoot, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  const release = {
    version: version ?? '0.0.0-runtime',
    commit: commit ?? null,
    runtime: true,
    node: process.version,
    preparedAt: new Date().toISOString(),
  }
  writeFileSync(join(targetRoot, 'release.json'), `${JSON.stringify(release, null, 2)}\n`)
  writeFileSync(join(targetRoot, 'runtime-manifest.json'), `${JSON.stringify({
    schema: 1,
    kind: 'dsh-wfxm-runtime',
    version: version ?? null,
    commit: commit ?? null,
    artifactSchema: ARTIFACT_SCHEMA,
    node: `>=${NODE_MIN_VERSION}`,
    dsh: DSH_PINNED_VERSION,
    platform: SUPPORTED_PLATFORM,
    scripts: [...scripts].sort(),
    plugins: copiedPlugins.sort(),
  }, null, 2)}\n`)
  return { targetRoot, plugins: copiedPlugins.sort(), scripts: [...scripts].sort() }
}

/** True when every relative script import stayed inside the assembled tree. */
export function missingRuntimeScriptImports(targetRoot) {
  const manifest = JSON.parse(readFileSync(join(targetRoot, 'runtime-manifest.json'), 'utf8'))
  const missing = []
  for (const file of manifest.scripts) {
    for (const dep of relativeImportDependencies(targetRoot, file)) {
      // Direct script-to-plugin imports point at emitted lib entries and are
      // covered by the plugin copy loop, not the script closure.
      if (dep.startsWith('plugins/')) continue
      if (!existsSync(join(targetRoot, dep))) missing.push(`${file} -> ${dep}`)
    }
    if (!existsSync(join(targetRoot, file))) missing.push(file)
  }
  return missing.sort()
}
