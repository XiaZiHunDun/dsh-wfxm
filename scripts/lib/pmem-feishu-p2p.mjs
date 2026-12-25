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

/** @param {string[]} receipts @param {string} root */
/** Sentinel port used in §8.10 project-scope「记住」补验（避免与 8787 等生产口径冲突）。 */
export const PMEM_PROJECT_SENTINEL_PORT = '19443'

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

export function buildPmemFeishuSteps({
  projectA,
  projectB,
  expectedRoot,
  leakPort,
  withProjectScopeWrite = true,
  sentinelPort = PMEM_PROJECT_SENTINEL_PORT,
}) {
  const steps = [
    {
      id: 'PMEM-0',
      text: `/use ${projectA}`,
      judge: () => ({ ok: true, detail: 'use command accepted (any route)' }),
    },
  ]
  if (withProjectScopeWrite) {
    steps.push(
      {
        id: 'PMEM-R0',
        text: `记住：本项目集成测试哨兵端口是 ${sentinelPort}`,
        judge: () => ({ ok: true, detail: 'remember sent (agent-rag checked in PMEM-R1)' }),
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