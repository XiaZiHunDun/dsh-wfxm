/**
 * docs/35 M3: tiered auto-capture verification.
 *
 * Run: node plugins/knowledge/scripts/verify-auto-extract.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captureMemoryFromTurn,
  createMemoryStore,
  extractMemoryCandidate,
} from '../lib/index.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    const ok = fn()
    if (ok) {
      pass += 1
      console.log(`PASS  ${name}`)
    } else {
      fail += 1
      console.log(`FAIL  ${name}`)
    }
  } catch (error) {
    fail += 1
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-wfxm-m3-'))

try {
  const store = createMemoryStore(join(dir, 'm3.sqlite'))
  const proj = store.upsertProject({ name: 'Alpha', rootPath: '/tmp/alpha' })
  const projId = proj.id

  check('explicit declaration writes directly to global memory_facts', () => {
    const out = captureMemoryFromTurn(store, { text: '记住我偏好 pnpm 管理依赖', projectId: projId })
    return out.action === 'written'
      && out.tier === 'direct'
      && out.fact?.scope === 'global'
      && out.fact?.projectId === null
      && out.fact?.predicate === 'package_manager'
  })

  check('duplicate explicit declaration is skipped cleanly', () => {
    const out = captureMemoryFromTurn(store, { text: '记住我偏好 pnpm 管理依赖', projectId: null })
    return out.action === 'duplicate' && out.tier === 'direct'
  })

  check('user correction supersedes previous live fact without deleting it', () => {
    const out = captureMemoryFromTurn(store, { text: '别用 pnpm 了，改用 bun', projectId: null })
    const live = store.liveFacts({ scope: 'global', subject: 'owner', predicate: 'package_manager' })
    return out.action === 'superseded'
      && out.tier === 'direct'
      && live.length === 1
      && live[0].value.includes('bun')
  })

  check('implicit preference and dietary constraint file pending proposals', () => {
    const out1 = captureMemoryFromTurn(store, { text: '我对海鲜过敏，聚餐要注意', projectId: null })
    const out2 = captureMemoryFromTurn(store, { text: '我习惯回复简洁一点，不要长篇大论', projectId: projId })
    return out1.action === 'proposed' && out1.tier === 'proposal' && out1.proposal?.scope === 'global'
      && out2.action === 'proposed' && out2.tier === 'proposal' && out2.proposal?.scope === 'global'
      && out2.proposal?.projectId === null
  })

  check('duplicate pending proposal is not filed twice', () => {
    const out = captureMemoryFromTurn(store, { text: '我对海鲜过敏，聚餐要注意', projectId: null })
    return out.action === 'duplicate' && out.tier === 'proposal'
  })

  check('project convention requires active projectId and stays project-scoped proposal', () => {
    const withoutProj = extractMemoryCandidate({ text: '本项目默认监听端口 8081', projectId: null })
    const withProj = captureMemoryFromTurn(store, { text: '本项目默认监听端口 8081', projectId: projId })
    return withoutProj === null
      && withProj.action === 'proposed'
      && withProj.proposal?.scope === 'project'
      && withProj.proposal?.projectId === projId
      && withProj.proposal?.predicate === 'port'
  })

  check('noise gate blocks questions, ephemeral commands, reminders, secrets, and long pastes', () => {
    const samples = [
      '我平时用什么包管理器？',
      '帮我查一下今天的天气',
      '提醒我明天早上9点开会',
      '停止 01a2a628',
      '记住我的密钥是 sk-1234567890abcdef',
      '我习惯' + '很长的一段日志'.repeat(40),
      '好的',
    ]
    return samples.every((text) => extractMemoryCandidate({ text, projectId: projId }) === null)
  })

  store.close()
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
