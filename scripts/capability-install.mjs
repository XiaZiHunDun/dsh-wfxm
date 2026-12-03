#!/usr/bin/env node
/**
 * docs/25 I-5a: host-side executor for local skill installs.
 *
 *   node scripts/capability-install.mjs list [--status pending]
 *   node scripts/capability-install.mjs capabilities [--type skill] [--status enabled]
 *   node scripts/capability-install.mjs doctor
 *   node scripts/capability-install.mjs policy promote
 *   node scripts/capability-install.mjs approve <id> [--actor owner]
 *   node scripts/capability-install.mjs reject <id>
 *   node scripts/capability-install.mjs install <id> [--replace] [--root <repo>]
 *   node scripts/capability-install.mjs rollback <id>
 *   node scripts/capability-install.mjs enable <skill> | disable <skill>
 *
 * The model can only file a proposal (R1 tool). This script is the control
 * plane: `install` loads `config/policy.yaml` (or DSH_WFXM_POLICY) and refuses
 * when `capabilities.install` is `deny`; `ask`/`allow` still need `approve`.
 *
 * No network, npm or git: the source must be a local directory with SKILL.md.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CapabilityInstallError,
  createMemoryStore,
  decideCapabilityProposal,
  disableSkill,
  enableSkill,
  installCapabilityProposal,
  memoryDbPath,
  rollbackCapabilityInstall,
} from '../plugins/knowledge/lib/index.js'
import { loadPolicy } from '../plugins/governance/lib/index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const command = argv[0] ?? 'list'
const id = argv[1]
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at === -1 || argv[at + 1] === undefined ? fallback : argv[at + 1]
}
const actor = flag('actor', 'owner')
const repoRoot = resolve(flag('root', root))
const needsId = ['approve', 'reject', 'install', 'rollback', 'enable', 'disable'].includes(command)

const store = createMemoryStore(memoryDbPath())
try {
  if (needsId && (id === undefined || id === '')) {
    console.error(`${command} requires a proposal id`)
    process.exitCode = 2
  } else {
    switch (command) {
      case 'list': {
        const status = flag('status')
        const rows = store.listCapabilityProposals(
          status === undefined ? {} : { status, limit: 200 },
        )
        if (rows.length === 0) console.log('no capability proposals')
        for (const row of rows) {
          console.log(`${row.id}  ${row.status.padEnd(10)} ${row.type} ${row.name}  ${row.sourceRef}  sha256=${row.checksum.slice(0, 12)}`)
        }
        break
      }
      case 'policy': {
        if (id !== 'promote') {
          console.error('usage: capability-install.mjs policy promote')
          process.exitCode = 2
          break
        }
        const configDir = join(repoRoot, 'config')
        const activePath = join(configDir, 'policy.yaml')
        const pendingPath = join(configDir, 'policy.pending.yaml')
        if (!existsSync(pendingPath)) {
          console.error('no config/policy.pending.yaml; stage one from the Capabilities UI first')
          process.exitCode = 2
          break
        }
        const yaml = readFileSync(pendingPath, 'utf8')
        if (!/^capabilities:/m.test(yaml) || !/^\s+install:/m.test(yaml)) {
          console.error('pending policy must contain capabilities.install')
          process.exitCode = 2
          break
        }
        if (existsSync(activePath)) copyFileSync(activePath, `${activePath}.bak`)
        const tmp = `${activePath}.tmp-${process.pid}`
        writeFileSync(tmp, yaml)
        renameSync(tmp, activePath)
        rmSync(pendingPath)
        console.log('policy promoted to config/policy.yaml (restart required); previous file kept at policy.yaml.bak')
        break
      }
      case 'doctor': {
        const policy = loadPolicy()
        const caps = store.listCapabilities({ limit: 500 })
        const counts = store.capabilityCounts()
        const pending = store.listCapabilityProposals({ status: 'pending', limit: 50 })
        const restart = caps.filter((item) => item.detail?.restartRequired === true)
        const unhealthy = caps.filter((item) => item.health?.ok === false)
        console.log(`policy: ${policy === null ? 'missing (deny)' : `install=${policy.capabilities.install}`}`)
        console.log(`capabilities: ${caps.length} (tool=${counts.tool} skill=${counts.skill} mcp=${counts.mcp} plugin=${counts.plugin})`)
        console.log(`pending proposals: ${pending.length}`)
        for (const proposal of pending) {
          console.log(`  pending ${proposal.id} ${proposal.type} ${proposal.name}`)
        }
        console.log(`restart required: ${restart.length}`)
        for (const item of restart) console.log(`  restart ${item.id} (${item.source.ref})`)
        console.log(`unhealthy: ${unhealthy.length}`)
        for (const item of unhealthy) console.log(`  unhealthy ${item.id}: ${item.health.detail ?? ''}`)
        break
      }
      case 'capabilities': {
        const type = flag('type')
        const status = flag('status')
        const rows = store.listCapabilities({
          ...type === undefined ? {} : { type },
          ...status === undefined ? {} : { status },
          limit: 500,
        })
        console.log(`${rows.length} capabilities`)
        for (const row of rows) {
          console.log(`${row.id}  ${row.status.padEnd(11)} ${row.scope}  ${row.source.ref}`)
        }
        break
      }
      case 'approve':
      case 'reject': {
        const proposal = decideCapabilityProposal(
          store,
          id,
          command === 'approve' ? 'approve' : 'reject',
          { actor },
        )
        console.log(`${proposal.id} -> ${proposal.status}`)
        break
      }
      case 'install': {
        const policy = loadPolicy()
        if (policy === null) {
          console.error('no policy file (DSH_WFXM_POLICY); installation denied')
          process.exitCode = 2
          break
        }
        const result = installCapabilityProposal(store, id, {
          root: repoRoot,
          policy: policy.capabilities,
          actor,
          replace: argv.includes('--replace'),
        })
        console.log(`installed ${result.name} -> ${relative(repoRoot, result.target)} (${result.capabilityId})`)
        break
      }
      case 'enable':
      case 'disable': {
        const result = command === 'enable'
          ? enableSkill(store, id, { root: repoRoot, actor })
          : disableSkill(store, id, { root: repoRoot, actor })
        console.log(`${result.capabilityId} -> ${result.status} (${result.target})`)
        break
      }
      case 'rollback': {
        const result = rollbackCapabilityInstall(store, id, { root: repoRoot, actor })
        console.log(`rolled back ${result.capabilityId} (${result.proposalId})`)
        break
      }
      default:
        console.error(`unknown command: ${command}`)
        console.error('usage: capability-install.mjs list | capabilities | doctor | policy promote | approve <id> | reject <id> | install <id> [--replace] | rollback <id> | enable <skill> | disable <skill>')
        process.exitCode = 2
    }
  }
} catch (error) {
  if (error instanceof CapabilityInstallError) {
    console.error(`${error.code}: ${error.message}`)
  } else {
    console.error(error instanceof Error ? error.message : String(error))
  }
  process.exitCode = 1
} finally {
  store.close()
}
