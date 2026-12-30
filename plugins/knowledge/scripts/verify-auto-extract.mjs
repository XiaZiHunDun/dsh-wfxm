/**
 * docs/35 M3: tiered auto-capture verification.
 *
 * Run: node plugins/knowledge/scripts/verify-auto-extract.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captureExplicitMemoryFromChat,
  captureMemoryFromTurn,
  createMemoryStore,
  extractMemoryCandidate,
  recallFacts,
} from '../lib/index.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    const ok = await fn()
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

  await check('captureExplicitMemoryFromChat matches explicit declaration only', async () => {
    const explicit = await captureExplicitMemoryFromChat(store, {
      text: '记住回复尽量用简体中文',
      projectId: projId,
    })
    const implicit = await captureExplicitMemoryFromChat(store, {
      text: '我习惯用 pnpm',
      projectId: projId,
    })
    return explicit.action === 'written'
      && implicit.action === 'skipped'
      && implicit.reason === 'no-direct-candidate'
  })

  await check('explicit declaration writes directly to global memory_facts', async () => {
    const out = await captureMemoryFromTurn(store, { text: '记住我偏好 pnpm 管理依赖', projectId: projId })
    return out.action === 'written'
      && out.tier === 'direct'
      && out.fact?.scope === 'global'
      && out.fact?.projectId === null
      && out.fact?.predicate === 'package_manager'
  })

  await check('duplicate explicit declaration is skipped cleanly', async () => {
    const out = await captureMemoryFromTurn(store, { text: '记住我偏好 pnpm 管理依赖', projectId: null })
    return out.action === 'duplicate' && out.tier === 'direct'
  })

  await check('explicit commitment writes agent-rag kind=commitment with validTo', async () => {
    const writes = []
    const provider = {
      name: 'agent-rag',
      recall: async () => [],
      remember: async (input) => {
        writes.push(input)
        return { written: true, reason: 'created', id: 'mem_c1' }
      },
    }
    const validTo = '2026-11-13T15:59:00.000Z'
    const out = await captureExplicitMemoryFromChat(store, {
      text: '交报告',
      projectId: null,
      kind: 'commitment',
      validTo,
    }, provider)
    const local = await captureExplicitMemoryFromChat(store, {
      text: '交报告',
      projectId: null,
      kind: 'commitment',
      validTo,
    })
    return out.action === 'written'
      && out.reason === 'explicit-commitment'
      && writes.length === 1
      && writes[0].scope === 'user'
      && writes[0].kind === 'commitment'
      && writes[0].title === '承诺：交报告'
      && writes[0].text === '交报告'
      && writes[0].validTo === validTo
      && local.action === 'skipped'
      && local.reason === 'commitment-requires-agent-rag'
  })

  await check('explicit commitment duplicate skips write; changed deadline supersedes old record', async () => {
    const validTo = '2026-11-13T15:59:00.000Z'
    const writes = []
    const existing = {
      id: 'mem_c1',
      scope: 'user',
      kind: 'commitment',
      title: '承诺：交报告',
      text: '交报告',
      validTo,
    }
    const provider = {
      name: 'agent-rag',
      recall: async () => [existing],
      remember: async (input) => {
        writes.push(input)
        return { written: true, reason: 'created', id: 'mem_c2' }
      },
    }
    const duplicate = await captureExplicitMemoryFromChat(store, {
      text: '交报告',
      projectId: null,
      kind: 'commitment',
      validTo,
    }, provider)
    const moved = await captureExplicitMemoryFromChat(store, {
      text: '交报告',
      projectId: null,
      kind: 'commitment',
      validTo: '2026-11-20T15:59:00.000Z',
    }, provider)
    return duplicate.action === 'duplicate'
      && writes.length === 1
      && writes[0].validTo === '2026-11-20T15:59:00.000Z'
      && writes[0].supersedes?.[0] === 'mem_c1'
      && moved.action === 'superseded'
  })

  await check('F34: correction with a colon separator stores no leading colon', async () => {
    const colonStore = createMemoryStore(join(dir, 'm3-colon.sqlite'))
    try {
      const out = await captureMemoryFromTurn(
        colonStore,
        { text: '更正一下：以后我改用 bun，不再用 pnpm。', projectId: null },
      )
      const facts = colonStore.liveFacts({ scope: 'global', subject: 'owner', predicate: 'package_manager' })
      return out.action === 'written'
        && facts.length === 1
        && facts[0].value.startsWith('以后我改用 bun')
        && !facts[0].value.startsWith('：')
    } finally {
      colonStore.close()
    }
  })

  await check('user correction supersedes previous live fact without deleting it', async () => {
    const out = await captureMemoryFromTurn(store, { text: '别用 pnpm 了，改用 bun', projectId: null })
    const live = store.liveFacts({ scope: 'global', subject: 'owner', predicate: 'package_manager' })
    return out.action === 'superseded'
      && out.tier === 'direct'
      && live.length === 1
      && live[0].value.includes('bun')
  })

  await check('F35/F37: distinct explicit memories coexist and Chinese slot queries recall them', async () => {
    const s = createMemoryStore(join(dir, 'f35.sqlite'))
    try {
      await captureMemoryFromTurn(s, { text: '记住：发布窗口固定在周二上午', projectId: null })
      const second = await captureMemoryFromTurn(s, { text: '记住：我的默认分支是 main', projectId: null })
      await captureMemoryFromTurn(s, { text: '更正一下：以后我改用 bun，不再用 pnpm', projectId: null })
      const explicit = s.liveFacts({ scope: 'global', subject: 'owner', predicate: 'explicit_memory' })
      const pkg = recallFacts(s, { text: '我平时用哪个包管理器？', projectId: null, limit: 5 })
      const window = recallFacts(s, { text: '发布窗口定在什么时候？', projectId: null, limit: 5 })
      return second.action === 'written'
        && explicit.length === 2
        && explicit.some((fact) => fact.value.includes('周二'))
        && explicit.some((fact) => fact.value.includes('main'))
        && pkg.some((fact) => fact.value.includes('bun'))
        && window.some((fact) => fact.value.includes('周二'))
    } finally {
      s.close()
    }
  })

  await check('implicit preference and dietary constraint file pending proposals', async () => {
    const out1 = await captureMemoryFromTurn(store, { text: '我对海鲜过敏，聚餐要注意', projectId: null })
    const out2 = await captureMemoryFromTurn(store, { text: '我习惯回复简洁一点，不要长篇大论', projectId: projId })
    return out1.action === 'proposed' && out1.tier === 'proposal' && out1.proposal?.scope === 'global'
      && out2.action === 'proposed' && out2.tier === 'proposal' && out2.proposal?.scope === 'global'
      && out2.proposal?.projectId === null
  })

  await check('duplicate pending proposal is not filed twice', async () => {
    const out = await captureMemoryFromTurn(store, { text: '我对海鲜过敏，聚餐要注意', projectId: null })
    return out.action === 'duplicate' && out.tier === 'proposal'
  })

  await check('project convention requires active projectId and stays project-scoped proposal', async () => {
    const withoutProj = extractMemoryCandidate({ text: '本项目默认监听端口 8081', projectId: null })
    const withProj = await captureMemoryFromTurn(store, { text: '本项目默认监听端口 8081', projectId: projId })
    return withoutProj === null
      && withProj.action === 'proposed'
      && withProj.proposal?.scope === 'project'
      && withProj.proposal?.projectId === projId
      && withProj.proposal?.predicate === 'port'
  })

  await check('noise gate blocks questions, ephemeral commands, reminders, secrets, and long pastes', async () => {
    const samples = [
      '我平时用什么包管理器？',
      '帮我查一下今天的天气',
      '提醒我明天早上9点开会',
      '停止 01a2a628',
      '记住我的密钥是 sk-1234567890abcdef',
      '我习惯' + '很长的一段日志'.repeat(40),
      '好的',
      // F26 (docs/35 L2): a proposal-confirm command carries a bare machine id;
      // it must never be captured as preference content.
      '记住 58417467-a1b2-4137-b673-ef3f072e5194',
      '记住 12345678',
    ]
    return samples.every((text) => extractMemoryCandidate({ text, projectId: projId }) === null)
  })

  await check('agent-rag provider mode: explicit 记住 with projectId uses project scope', async () => {
    const remembered = []
    const provider = {
      name: 'agent-rag',
      async recall() { return [] },
      async remember(input) {
        remembered.push(input)
        return { written: true, recordId: 'rec-proj', reason: 'test' }
      },
      async context() { return { text: null, recordIds: [] } },
      async feedback() { return { accepted: 0, reason: 'test' } },
      async health() { return { provider: 'agent-rag', ok: true, reason: 'test', degraded: false } },
      async listForgotten() { return { supported: true, items: [], reason: '' } },
      async restore() { return { supported: true, restored: [], reason: '' } },
      async expire() { return { supported: true, forgotten: [], reason: '' } },
      async compact() { return { supported: true, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' } },
      async forget() { return { supported: true, deleted: 0, reason: '' } },
    }
    const out = await captureMemoryFromTurn(
      store,
      { text: '记住 本项目服务默认监听 9443 端口', projectId: projId },
      provider,
    )
    return out.action === 'written'
      && remembered.length === 1
      && remembered[0].scope === 'project'
      && remembered[0].projectId === projId
  })

  await check('agent-rag provider mode: direct preference writes go through provider.remember', async () => {
    const remembered = []
    const provider = {
      name: 'agent-rag',
      async recall() { return [] },
      async remember(input) {
        remembered.push(input)
        return { written: true, recordId: 'rec-1', reason: 'test' }
      },
      async context() { return { text: null, recordIds: [] } },
      async feedback() { return { accepted: 0, reason: 'test' } },
      async health() { return { provider: 'agent-rag', ok: true, reason: 'test', degraded: false } },
      async listForgotten() { return { supported: true, items: [], reason: '' } },
      async restore() { return { supported: true, restored: [], reason: '' } },
      async expire() { return { supported: true, forgotten: [], reason: '' } },
      async compact() { return { supported: true, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' } },
      async forget() { return { supported: true, deleted: 0, reason: '' } },
    }
    const out = await captureMemoryFromTurn(store, { text: '以后统一用 bun 管理依赖', projectId: null }, provider)
    const facts = store.liveFacts({ scope: 'global', subject: 'owner', predicate: 'package_manager' })
    return out.action === 'written'
      && out.tier === 'direct'
      && remembered.length === 1
      && remembered[0].scope === 'user'
      && remembered[0].kind === 'preference'
      && remembered[0].title === 'owner.package_manager'
      && facts.length === 1
      && facts[0].value.includes('bun')
  })

  await check('cross-channel duplicate preference (different wording slot, same value) is skipped', async () => {
    const existing = {
      id: 'pref-channel-a',
      scope: 'user',
      kind: 'preference',
      title: 'owner.explicit_memory',
      text: '喜欢喝美式',
    }
    const writes = []
    const provider = {
      name: 'agent-rag',
      async recall(input) {
        return input.text.includes('喜欢喝美式') ? [existing] : []
      },
      async remember(input) {
        writes.push(input)
        return { written: true, recordId: 'pref-channel-b', reason: 'test' }
      },
    }
    const out = await captureMemoryFromTurn(store, { text: '以后喜欢喝美式', projectId: null }, provider)
    return out.action === 'duplicate'
      && out.tier === 'direct'
      && out.reason === 'already-live'
      && writes.length === 0
  })

  await check('cross-channel implicit preference proposal is skipped when already active in agent-rag', async () => {
    const active = {
      id: 'pref-channel-a',
      scope: 'user',
      kind: 'preference',
      title: 'owner.response_style',
      text: '回复都简短一点',
    }
    const provider = {
      name: 'agent-rag',
      async recall(input) {
        return input.text.includes('回复都简短一点') ? [active] : []
      },
      async remember() {
        return { written: true, recordId: 'should-not-write', reason: 'test' }
      },
    }
    const out = await captureMemoryFromTurn(store, { text: '我习惯回复都简短一点', projectId: null }, provider)
    return out.action === 'duplicate'
      && out.tier === 'proposal'
      && out.reason === 'already-live'
      && out.proposal === undefined
  })

  await check('LLM fallback captures indirect speech into direct (>=0.85) or proposal (0.6-0.85) and skips chatter', async () => {
    const remembered = []
    const provider = {
      name: 'agent-rag',
      async recall() { return [] },
      async remember(input) {
        remembered.push(input)
        return { written: true, recordId: 'rec-llm', reason: 'test' }
      },
      async context() { return { text: null, recordIds: [] } },
      async feedback() { return { accepted: 0, reason: 'test' } },
      async health() { return { provider: 'agent-rag', ok: true, reason: 'test', degraded: false } },
      async listForgotten() { return { supported: true, items: [], reason: '' } },
      async restore() { return { supported: true, restored: [], reason: '' } },
      async expire() { return { supported: true, forgotten: [], reason: '' } },
      async compact() { return { supported: true, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' } },
      async forget() { return { supported: true, deleted: 0, reason: '' } },
    }
    const directOut = await captureMemoryFromTurn(
      store,
      { text: '前几年打球把左膝盖弄伤了，现在医生不让跑步，只能游泳或骑车', projectId: null },
      provider,
      {
        llmExtract: async () => '{"candidates":[{"predicate":"health_knee","value":"左膝旧伤不能跑步，只能游泳或骑车","confidence":0.92}]}',
      },
    )
    const propOut = await captureMemoryFromTurn(
      store,
      { text: '每次开会超过半小时我就走神，真是受不了', projectId: null },
      provider,
      {
        llmExtract: async () => '{"candidates":[{"predicate":"meeting_duration","value":"开会超过半小时容易走神","confidence":0.75}]}',
      },
    )
    let calledOnKnowledgeQuery = false
    const skippedOut = await captureMemoryFromTurn(
      store,
      { text: '解释一下 TCP 三次握手为什么不能是两次', projectId: null },
      provider,
      {
        llmExtract: async () => {
          calledOnKnowledgeQuery = true
          return '{"candidates":[]}'
        },
      },
    )
    return directOut.action === 'written' && remembered.length === 1
      && propOut.action === 'proposed' && propOut.proposal?.predicate === 'meeting_duration'
      && skippedOut.action === 'skipped' && !calledOnKnowledgeQuery
  })

  await check('LLM multi-fact extraction persists multiple candidates and supersedes prior slot on update', async () => {
    const remembered = []
    const existing = [
      { id: 'old-loc-1', scope: 'user', kind: 'preference', title: 'owner.work_location', text: '目前常驻北京朝阳区办公' },
    ]
    const provider = {
      name: 'agent-rag',
      async recall(input) {
        if (input.text.includes('work_location') || input.text.includes('上海')) return existing
        return []
      },
      async remember(input) {
        remembered.push(input)
        return { written: true, recordId: `rec-${remembered.length}`, reason: 'test' }
      },
      async context() { return { text: null, recordIds: [] } },
      async feedback() { return { accepted: 0, reason: 'test' } },
      async health() { return { provider: 'agent-rag', ok: true, reason: 'test', degraded: false } },
      async listForgotten() { return { supported: true, items: [], reason: '' } },
      async restore() { return { supported: true, restored: [], reason: '' } },
      async expire() { return { supported: true, forgotten: [], reason: '' } },
      async compact() { return { supported: true, summary: '', total: 0, kept: 0, dropped: 0, applied: false, supersededIds: [], reason: '' } },
      async forget() { return { supported: true, deleted: 0, reason: '' } },
    }
    const multiOut = await captureMemoryFromTurn(
      store,
      { text: '我女儿今年上小学三年级，每周六上午要上钢琴课', projectId: null },
      provider,
      {
        llmExtract: async () => JSON.stringify({
          candidates: [
            { predicate: 'child_grade', value: '女儿今年上小学三年级', confidence: 0.92 },
            { predicate: 'child_schedule', value: '女儿每周六上午要上钢琴课', confidence: 0.95 },
          ],
        }),
      },
    )
    const updateOut = await captureMemoryFromTurn(
      store,
      { text: '对了，下个月公司把我调去上海张江了，以后常驻上海办公', projectId: null },
      provider,
      {
        llmExtract: async () => JSON.stringify({
          candidates: [
            { predicate: 'work_location_city', value: '下个月起调去上海张江，以后常驻上海办公', confidence: 0.95 },
          ],
        }),
      },
    )
    return multiOut.action === 'written'
      && remembered.length === 3
      && remembered[0].title === 'owner.child_grade'
      && remembered[1].title === 'owner.child_schedule'
      && updateOut.action === 'superseded'
      && Array.isArray(remembered[2].supersedes)
      && remembered[2].supersedes.length === 1
      && remembered[2].supersedes[0] === 'old-loc-1'
  })

  store.close()
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${pass} passed · ${fail} failed`)
if (fail > 0) process.exit(1)
