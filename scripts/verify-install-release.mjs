#!/usr/bin/env node
/**
 * Release one-command install tests (docs/31 §4.4).
 *
 * `install.sh --release` downloads, verifies, unpacks and then hands over to the
 * installer inside the unpacked tree. Network access is not available in the
 * gate, so the same code path is driven with `--archive` and a fixture package
 * whose `scripts/install.mjs` only records its argv. That covers the contract
 * users depend on: checksum enforced, no unsafe members, `current` switched
 * atomically, forwarded flags preserved and a second run not re-unpacking.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const launcher = join(root, 'install.sh')
const temps = []
let passed = 0
let failed = 0

function temp(label) {
  const dir = mkdtempSync(join(tmpdir(), `wfxm-release-${label}-`))
  temps.push(dir)
  return dir
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name}\n${error?.stack ?? error}`)
  }
}

/** Build a runtime-looking tarball plus its SHA256SUMS next to it. */
function makePackage(label, version, { corruptSums = false } = {}) {
  const dir = temp(label)
  const pkgName = `dsh-wfxm-${version}`
  const pkg = join(dir, pkgName)
  const argvFile = join(dir, 'argv.txt')
  mkdirSync(join(pkg, 'scripts'), { recursive: true })
  // The real launcher, so argument forwarding and Node discovery are covered.
  writeFileSync(join(pkg, 'install.sh'), readFileSync(launcher, 'utf8'))
  chmodSync(join(pkg, 'install.sh'), 0o755)
  writeFileSync(
    join(pkg, 'scripts', 'install.mjs'),
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(argvFile)}, process.argv.slice(2).join('\\n'))\n`,
  )
  writeFileSync(join(pkg, 'README.md'), '# fixture runtime package\n')

  const archive = join(dir, `${pkgName}-runtime.tar.gz`)
  const tar = spawnSync('tar', ['-czf', archive, '-C', dir, pkgName], { encoding: 'utf8' })
  if (tar.status !== 0) throw new Error(`cannot build fixture tarball: ${tar.stderr}`)
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
  const sums = corruptSums
    ? `${'0'.repeat(64)}  ${pkgName}-runtime.tar.gz\n`
    : `${digest}  ${pkgName}-runtime.tar.gz\n`
  writeFileSync(join(dir, 'SHA256SUMS'), sums)
  return { dir, version, archive, argvFile }
}

function run(args, env = {}) {
  return spawnSync('sh', [launcher, ...args], {
    cwd: root,
    env: { ...process.env, LD_LIBRARY_PATH: 'should-be-dropped', DSH_WFXM_NODE_BIN: process.execPath, ...env },
    encoding: 'utf8',
    timeout: 120_000,
  })
}

try {
  check('help documents the release entry points', () => {
    const result = run(['--help'])
    equal(result.status, 0, `--help exit: ${result.stderr}`)
    for (const flag of ['--release', '--archive', '--app-dir', '--repo']) {
      assert(result.stdout.includes(flag), `help mentions ${flag}`)
    }
  })

  check('--archive verifies, unpacks, links current and forwards flags', () => {
    const fixture = makePackage('ok', '2026.12.11-99')
    const appDir = join(fixture.dir, 'app')
    const result = run(['--archive', fixture.archive, '--app-dir', appDir, '--env-file', '/tmp/custom.env', '--no-start'])
    equal(result.status, 0, `archive install: ${result.stdout}${result.stderr}`)
    assert(result.stdout.includes('sha256 ok'), 'checksum reported')

    const target = join(appDir, `dsh-wfxm-${fixture.version}`)
    assert(existsSync(join(target, 'scripts', 'install.mjs')), 'package unpacked')
    const link = join(appDir, 'current')
    assert(lstatSync(link).isSymbolicLink(), 'current is a symlink')
    equal(readlinkSync(link), `dsh-wfxm-${fixture.version}`, 'current points at the version')

    const argv = readFileSync(fixture.argvFile, 'utf8').split('\n')
    assert(argv.includes('--no-start'), 'forwarded --no-start')
    assert(argv.includes('/tmp/custom.env'), 'forwarded --env-file value')
    assert(!argv.includes('--archive') && !argv.includes('--app-dir'), 'release flags are consumed')
  })

  check('DSH_WFXM_RELEASE_BASE installs --release latest from a mirror', () => {
    const fixture = makePackage('mirror', '2026.12.14-7')
    const mirror = join(fixture.dir, 'mirror', 'releases', 'download')
    const tagDir = join(mirror, `v${fixture.version}`)
    mkdirSync(tagDir, { recursive: true })
    copyFileSync(fixture.archive, join(tagDir, basename(fixture.archive)))
    copyFileSync(join(fixture.dir, 'SHA256SUMS'), join(tagDir, 'SHA256SUMS'))
    writeFileSync(join(mirror, 'latest'), `v${fixture.version}\n`)

    const appDir = join(fixture.dir, 'app')
    const result = run(['--release', 'latest', '--app-dir', appDir, '--no-start'], {
      DSH_WFXM_RELEASE_BASE: `file://${mirror}`,
    })
    equal(result.status, 0, `mirror install: ${result.stdout}${result.stderr}`)
    assert(result.stdout.includes('sha256 ok'), 'checksum verified from the mirror')
    assert(result.stdout.includes('unpacked'), 'package unpacked from the mirror')
    equal(readlinkSync(join(appDir, 'current')), `dsh-wfxm-${fixture.version}`, 'current switched')
    const argv = readFileSync(fixture.argvFile, 'utf8').split('\n')
    assert(argv.includes('--no-start'), 'flags forwarded through the release path')
  })

  check('a second run reuses the unpacked tree', () => {
    const fixture = makePackage('reuse', '2026.12.11-98')
    const appDir = join(fixture.dir, 'app')
    equal(run(['--archive', fixture.archive, '--app-dir', appDir]).status, 0, 'first run')
    const marker = join(appDir, `dsh-wfxm-${fixture.version}`, 'marker.txt')
    writeFileSync(marker, 'keep\n')
    const second = run(['--archive', fixture.archive, '--app-dir', appDir])
    equal(second.status, 0, `second run: ${second.stderr}`)
    assert(second.stdout.includes('reuse'), 'reuse reported')
    assert(existsSync(marker), 'no re-unpack happened')
  })

  check('--force re-unpacks over an existing version', () => {
    const fixture = makePackage('force', '2026.12.11-97')
    const appDir = join(fixture.dir, 'app')
    equal(run(['--archive', fixture.archive, '--app-dir', appDir]).status, 0, 'first run')
    const marker = join(appDir, `dsh-wfxm-${fixture.version}`, 'marker.txt')
    writeFileSync(marker, 'drop\n')
    const second = run(['--archive', fixture.archive, '--app-dir', appDir, '--force'])
    equal(second.status, 0, `force run: ${second.stderr}`)
    assert(!existsSync(marker), 'tree was unpacked again')
  })

  check('a checksum mismatch stops before touching current', () => {
    const good = makePackage('good', '2026.12.11-96')
    const appDir = join(good.dir, 'app')
    equal(run(['--archive', good.archive, '--app-dir', appDir]).status, 0, 'baseline install')
    const link = join(appDir, 'current')
    equal(readlinkSync(link), `dsh-wfxm-${good.version}`, 'baseline current')

    const bad = makePackage('bad', '2026.12.11-95', { corruptSums: true })
    const result = run(['--archive', bad.archive, '--app-dir', appDir])
    assert(result.status !== 0, 'mismatch must fail')
    assert(result.stderr.includes('校验失败'), `names the failure: ${result.stderr}`)
    equal(readlinkSync(link), `dsh-wfxm-${good.version}`, 'current unchanged after failure')
    assert(!existsSync(join(appDir, `dsh-wfxm-${bad.version}`)), 'bad version not unpacked')
  })

  check('an archive with .. members is rejected', () => {
    const dir = temp('unsafe')
    const evil = join(dir, 'evil.txt')
    writeFileSync(evil, 'x\n')
    const archive = join(dir, 'dsh-wfxm-2026.12.11-94-runtime.tar.gz')
    // GNU tar: rewrite the member name to escape the destination.
    const tar = spawnSync('tar', ['-czf', archive, '-C', dir, '--transform', 's|^|../|', 'evil.txt'], {
      encoding: 'utf8',
    })
    if (tar.status !== 0) {
      console.log('skip  (tar --transform unavailable)')
      return
    }
    writeFileSync(join(dir, 'SHA256SUMS'),
      `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  dsh-wfxm-2026.12.11-94-runtime.tar.gz\n`)
    const result = run(['--archive', archive, '--app-dir', join(dir, 'app')])
    assert(result.status !== 0, 'unsafe archive must fail')
    assert(result.stderr.includes('拒绝解包'), `names the reason: ${result.stderr}`)
    assert(!existsSync(join(dir, 'app', 'dsh-wfxm-2026.12.11-94')), 'nothing unpacked')
  })

  check('a local archive without checksums warns but still installs', () => {
    const fixture = makePackage('nosums', '2026.12.11-93')
    spawnSync('rm', ['-f', join(fixture.dir, 'SHA256SUMS')])
    const appDir = join(fixture.dir, 'app')
    const result = run(['--archive', fixture.archive, '--app-dir', appDir])
    equal(result.status, 0, `no-sums install: ${result.stdout}${result.stderr}`)
    assert(result.stderr.includes('跳过 SHA256'), 'warns about the missing checksum file')
    assert(existsSync(join(appDir, `dsh-wfxm-${fixture.version}`, 'install.sh')), 'package unpacked')
  })
} finally {
  for (const dir of temps) {
    spawnSync('rm', ['-rf', dir], { timeout: 30_000 })
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
