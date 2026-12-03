/**
 * LSP profile wiring verification (docs/25 B-3).
 *
 * The real profile lives outside the repo and must not be touched here; each
 * case builds a throwaway profile directory and checks wiring + idempotency.
 *
 *   node scripts/verify-lsp-profile.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_LSP_VERSION,
  LSP_PACKAGES,
  buildLspBlock,
  hasLspBlock,
  installLspProfile,
  mergeLspPatch,
} from './install-lsp-profile.mjs'

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    const note = fn()
    passed += 1
    console.log(`PASS ${name}${note === undefined ? '' : ` — ${note}`}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const roots = []
function tempProfile(label, patch = '# patch layer\n\n- id: credentials\n  disabled: false\n') {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-lsp-${label}-`))
  roots.push(dir)
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  return dir
}

check('insert 块含三个 LSP 条目与语言映射', () => {
  const block = buildLspBlock('/tmp/bin/typescript-language-server')
  assert(block.includes('id: lsp'), block)
  assert(block.includes('id: lsp-stdio'), block)
  assert(block.includes('id: tool-lsp'), block)
  assert(block.includes("command: /tmp/bin/typescript-language-server"), block)
  assert(block.includes("'.tsx': typescriptreact"), block)
  return '3 entries'
})

check('命令含空格时用 YAML 引号包裹', () => {
  const block = buildLspBlock('/opt/my tools/typescript-language-server')
  assert(block.includes('command: "/opt/my tools/typescript-language-server"'), block)
  return 'quoted'
})

check('合并保留原 patch 内容，二次合并幂等', () => {
  const original = '- id: credentials\n  disabled: false\n'
  const first = mergeLspPatch(original, '/usr/local/bin/typescript-language-server')
  assert.equal(first.changed, true)
  assert(first.text.includes('- id: credentials'), 'existing entry lost')
  assert(hasLspBlock(first.text))
  const second = mergeLspPatch(first.text, '/usr/local/bin/typescript-language-server')
  assert.equal(second.changed, false)
  assert.equal(second.text, first.text)
  assert.equal(first.text.match(/-\s*id:\s*lsp\s*$/gm)?.length, 1)
  return 'idempotent'
})

check('手工合并过的 profile 不会被追加第二份', () => {
  const handMerged = [
    '- id: credentials',
    '  disabled: false',
    '',
    '- insert:',
    '    - id: lsp',
    "      name: '@deepseek-ai/dsh-lsp'",
    '    - id: lsp-stdio',
    "      name: '@deepseek-ai/dsh-lsp-stdio'",
    '    - id: tool-lsp',
    "      name: '@deepseek-ai/dsh-tool-lsp'",
    '',
  ].join('\n')
  const merged = mergeLspPatch(handMerged, '/usr/local/bin/typescript-language-server')
  assert.equal(merged.changed, false)
  assert.equal(merged.text, handMerged)
  return 'detected'
})

check('安装：写依赖、追加 patch、留备份，缺失依赖只告警', () => {
  const dir = tempProfile('install')
  const result = installLspProfile({
    profileDir: dir,
    command: '/opt/lsp/typescript-language-server',
    runPnpm: () => ({ status: 1, error: new Error('should not run') }),
  })
  assert.equal(result.changed, true)
  assert.deepEqual(result.missing, LSP_PACKAGES)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  for (const name of LSP_PACKAGES) assert.equal(pkg.dependencies[name], DEFAULT_LSP_VERSION)
  const patch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  assert(patch.includes('command: /opt/lsp/typescript-language-server'), patch)
  assert(result.backup !== null && existsSync(result.backup), 'backup missing')
  assert(result.warnings.some((line) => line.includes('pnpm add')), 'missing install hint')
  return `${result.changes.length} changes`
})

check('安装：第二次运行 changed=false 且不重复追加', () => {
  const dir = tempProfile('repeat')
  const options = { profileDir: dir, command: '/opt/lsp/typescript-language-server' }
  installLspProfile(options)
  const backupsAfterFirst = readdirSync(dir).filter((name) => name.includes('.bak-lsp-')).length
  const second = installLspProfile(options)
  assert.equal(second.changed, false)
  assert.equal(second.backup, null)
  const backupsAfterSecond = readdirSync(dir).filter((name) => name.includes('.bak-lsp-')).length
  assert.equal(backupsAfterSecond, backupsAfterFirst)
  const patch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  assert.equal(patch.match(/^\s*-\s*id:\s*lsp\s*$/gm)?.length, 1)
  return 'no-op'
})

check('--dry-run 不落盘', () => {
  const dir = tempProfile('dry')
  const beforePatch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  const beforePkg = readFileSync(join(dir, 'package.json'), 'utf8')
  const result = installLspProfile({ profileDir: dir, command: '/opt/lsp/typescript-language-server', dryRun: true })
  assert.equal(result.changed, true)
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), beforePatch)
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), beforePkg)
  assert.equal(result.backup, null)
  return 'no writes'
})

for (const dir of roots) rmSync(dir, { recursive: true, force: true })

console.log(`\n通过 ${passed}，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
