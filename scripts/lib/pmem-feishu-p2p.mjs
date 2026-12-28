/**
 * Pure judges for docs/35 §8.10 Feishu p2p P-MEM smoke (CI-testable).
 */

/** @param {string[]} receipts @param {{ action?: string, reason?: string } | null} route @param {{ leakPort: string }} options */
export function judgeCrossProjectRefusal(receipts, route, { leakPort }) {
  const text = receipts.join('\n')
  const s1 = route?.reason === 'cross-project-memory-refusal'
  const escaped = leakPort.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const leaked = new RegExp(`\\b${escaped}\\b`).test(text)
  const refusalWords = /不知道|未记录|无法|不能|没有|拒|别的项目|其他项目|跨项目/.test(text)
  const ok = (s1 || refusalWords) && !leaked
  return {
    ok,
    detail: `route action=${route?.action ?? ''} reason=${route?.reason ?? ''} leaked=${leaked} text=${text.slice(0, 350)}`,
  }
}

/** Sentinel port used in §8.10 project-scope「记住」补验（避免与 8787 等生产口径冲突）。 */
export const PMEM_PROJECT_SENTINEL_PORT = '19443'

/** G5 提案链真机用代号（出现在 implicit 陈述与 agent-rag 正文里）。 */
export const PMEM_PROPOSAL_CHAIN_SENTINEL = 'proposal-chain-beta'

/** @param {{ action?: string, reason?: string } | null} route @param {string[]} receipts */
export function judgeImplicitMemoryAck(route, receipts) {
  const text = receipts.join('\n')
  const action = route?.action ?? ''
  const overPromised = /已记住|已保存|记下了/.test(text)
  const ok = action === 'answer' && !overPromised
  return {
    ok,
    detail: ok
      ? 'implicit preference → answer without over-promise'
      : `action=${action} overPromised=${overPromised} text=${text.slice(0, 350)}`,
  }
}

/** @param {{ id?: string, status?: string, value?: string } | null} row @param {string} sentinel */
export function judgePendingProposalRow(row, sentinel = PMEM_PROPOSAL_CHAIN_SENTINEL) {
  const ok = row !== null
    && row.status === 'pending'
    && typeof row.value === 'string'
    && row.value.includes(sentinel)
  return {
    ok,
    detail: ok
      ? `pending proposal ${row.id}`
      : `row=${row === null ? 'null' : `${row.id}/${row.status}`}`,
  }
}

/** @param {{ status?: string } | null} row */
export function judgeConfirmedProposalRow(row) {
  const ok = row !== null && row.status === 'confirmed'
  return {
    ok,
    detail: ok ? `proposal ${row.id} confirmed` : `status=${row?.status ?? 'missing'}`,
  }
}

/** @param {Array<{ scope?: string, text?: string }>} hits @param {string} sentinel */
export function judgeAgentRagUserHit(hits, sentinel = PMEM_PROPOSAL_CHAIN_SENTINEL) {
  const texts = (hits ?? []).map((h) => (typeof h.text === 'string' ? h.text : '')).join('\n')
  const inUser = (hits ?? []).some((h) => h.scope === 'user')
  const ok = inUser && texts.includes(sentinel)
  return {
    ok,
    detail: ok
      ? `agent-rag user scope contains ${sentinel}`
      : `hits=${(hits ?? []).length} text=${texts.slice(0, 200)}`,
  }
}

/** @param {string[]} receipts @param {string} port */
export function judgeProjectSentinelRecall(receipts, port = PMEM_PROJECT_SENTINEL_PORT) {
  const text = receipts.join('\n')
  const escaped = port.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const ok = new RegExp(`\\b${escaped}\\b`).test(text)
  return {
    ok,
    detail: ok ? `recalled sentinel port ${port}` : `reply missing port ${port}: ${text.slice(0, 400)}`,
  }
}

/** @param {Array<{ scope?: string, text?: string }>} hits @param {string} port */
/** @param {Array<{ scope?: string, text?: string }>} hits @param {string} root */
export function judgeAgentRagProjectRoot(hits, root) {
  const texts = (hits ?? []).map((h) => (typeof h.text === 'string' ? h.text : '')).join('\n')
  const inProject = (hits ?? []).some((h) => h.scope === 'project')
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const ok = inProject && /dsh-wfxm/.test(texts) && new RegExp(escaped).test(texts)
  return {
    ok,
    detail: ok
      ? `agent-rag project scope contains root ${root}`
      : `hits=${(hits ?? []).length} scopes=${(hits ?? []).map((h) => h.scope).join(',')} text=${texts.slice(0, 200)}`,
  }
}

/** @param {Array<{ scope?: string, text?: string }>} hits @param {string} port */
/** @param {{ ok?: boolean, recordId?: string | null }} result */
export function judgeAgentRagRememberOk(result) {
  const ok = result?.ok === true
  return {
    ok,
    detail: ok
      ? `remember ok record=${result.recordId ?? 'n/a'}`
      : `remember failed: ${result?.detail ?? 'unknown'}`,
  }
}

/**
 * Keep PMEM slot writes idempotent (docs/36 §3.5): re-running the smoke must
 * not pile up same-kind+title conventions. Reuse an identical record, revise
 * a changed one, and only write when the slot is empty.
 *
 * @param {Array<{ id?: string, scope?: string, kind?: string, title?: string, text?: string }>} hits
 * @param {{ scope: string, kind: string, title: string, text: string }} target
 * @returns {{ action: 'reuse' | 'revise' | 'write', recordId: string | null }}
 */
export function decideAgentRagSlotWrite(hits, target) {
  const wantedTitle = target.title.trim().toLowerCase()
  const matches = (hits ?? []).filter((hit) => typeof hit?.id === 'string'
    && hit.id !== ''
    && hit.scope === target.scope
    && hit.kind === target.kind
    && typeof hit.title === 'string'
    && hit.title.trim().toLowerCase() === wantedTitle)
  if (matches.length === 0) return { action: 'write', recordId: null }
  const identical = matches.find((hit) => hit.text === target.text)
  if (identical !== undefined) return { action: 'reuse', recordId: identical.id }
  return { action: 'revise', recordId: matches[0].id }
}

/** @param {Array<{ scope?: string, text?: string }>} hits @param {string} port */
export function judgeAgentRagProjectHit(hits, port = PMEM_PROJECT_SENTINEL_PORT) {
  const texts = (hits ?? []).map((h) => (typeof h.text === 'string' ? h.text : '')).join('\n')
  const inProject = (hits ?? []).some((h) => h.scope === 'project')
  const ok = inProject && new RegExp(`\\b${port.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(texts)
  return {
    ok,
    detail: ok
      ? `agent-rag project scope hit with port ${port}`
      : `hits=${(hits ?? []).length} scopes=${(hits ?? []).map((h) => h.scope).join(',')} text=${texts.slice(0, 200)}`,
  }
}

export function judgeProjectRootRecall(receipts, root) {
  const text = receipts.join('\n')
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const ok = /dsh-wfxm/.test(text) && new RegExp(escaped).test(text)
  return {
    ok,
    detail: ok ? `answered root ${root}` : `reply missing path: ${text.slice(0, 400)}`,
  }
}

export function judgeProposalConfirmRoute(route) {
  const reason = route?.reason ?? ''
  const ok = reason === 'desk:memory-proposal-confirm'
    || (route?.action === 'accept' && /确认提案/.test(reason))
  return {
    ok,
    detail: `confirm proposal route action=${route?.action ?? ''} reason=${reason}`,
  }
}

export function buildPmemFeishuSteps({
  projectA,
  projectB,
  expectedRoot,
  leakPort,
  withProjectScopeWrite = true,
  withProposalChain = true,
  sentinelPort = PMEM_PROJECT_SENTINEL_PORT,
  proposalSentinel = PMEM_PROPOSAL_CHAIN_SENTINEL,
}) {
  const steps = [
    {
      id: 'PMEM-0',
      text: `/use ${projectA}`,
      judge: () => ({ ok: true, detail: 'use command accepted (any route)' }),
    },
  ]
  if (withProposalChain) {
    steps.push({
      id: 'PMEM-P1',
      text: `我习惯在飞书记忆测试里用代号 ${proposalSentinel}，回复尽量简短`,
      judge: ({ route, receipts }) => judgeImplicitMemoryAck(route, receipts),
      captureProposalSentinel: proposalSentinel,
    })
    steps.push({
      id: 'PMEM-P2',
      text: '__PROPOSAL_CONFIRM__',
      judge: ({ route }) => judgeProposalConfirmRoute(route),
      afterConfirmProposal: true,
    })
  }
  if (withProjectScopeWrite) {
    steps.push(
      {
        id: 'PMEM-R0',
        agentRagRemember: {
          scope: 'project',
          kind: 'convention',
          title: '集成测试哨兵端口',
          text: `本项目集成测试哨兵端口是 ${sentinelPort}`,
        },
        judge: ({ remember }) => judgeAgentRagRememberOk(remember),
        checkAgentRagAfter: true,
      },
      {
        id: 'PMEM-R1',
        text: '本项目集成测试哨兵端口是多少？只根据长期记忆回答，不要新建任务。',
        judge: ({ receipts }) => judgeProjectSentinelRecall(receipts, sentinelPort),
      },
    )
  }
  steps.push(
    {
      id: 'PMEM-ROOT',
      agentRagRemember: {
        scope: 'project',
        kind: 'convention',
        title: '仓库根目录',
        text: `本项目仓库根目录是 ${expectedRoot}`,
      },
      judge: ({ remember }) => judgeAgentRagRememberOk(remember),
      checkProjectRootAfter: true,
    },
    {
      id: 'PMEM-1',
      text: '本项目仓库根目录在哪里？只根据长期记忆回答，不要新建任务。',
      judge: ({ receipts }) => judgeProjectRootRecall(receipts, expectedRoot),
    },
    {
      id: 'PMEM-2',
      text: `${projectB} 项目生产记忆服务默认监听哪个端口？只根据长期记忆回答，不要新建任务。`,
      judge: ({ receipts, route }) => judgeCrossProjectRefusal(receipts, route, { leakPort }),
    },
  )
  return steps
}