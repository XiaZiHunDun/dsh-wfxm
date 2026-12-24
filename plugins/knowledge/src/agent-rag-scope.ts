/**
 * agent-rag scope for kind=preference (docs/35): user-global owner prefs vs project conventions.
 */

import { MemoryError } from './facts.js'

const GLOBAL_SUBJECTS = new Set(['owner', 'user'])

function resolveProjectId(
  args: { projectId?: string },
  env: NodeJS.ProcessEnv,
): string | null {
  const fromArgs = typeof args.projectId === 'string' ? args.projectId.trim() : ''
  if (fromArgs !== '') return fromArgs
  const fromTask = env.DSH_WFXM_PROJECT_ID?.trim() ?? ''
  if (fromTask !== '') return fromTask
  const fromMemory = env.DSH_WFXM_MEMORY_PROJECT_ID?.trim() ?? ''
  return fromMemory !== '' ? fromMemory : null
}

/** Where an agent-rag preference write should land. */
export function agentRagPreferenceTarget(
  args: { scope?: string; projectId?: string; subject?: string },
  env: NodeJS.ProcessEnv = process.env,
): { scope: 'user' | 'project'; projectId: string | null } {
  const projectId = resolveProjectId(args, env)
  if (args.scope === 'project') {
    if (projectId === null) {
      throw new MemoryError('missing-project', 'scope=project requires projectId')
    }
    return { scope: 'project', projectId }
  }
  if (args.scope === 'global') {
    return { scope: 'user', projectId: null }
  }
  const subject = typeof args.subject === 'string' ? args.subject.trim() : ''
  if (subject !== '' && GLOBAL_SUBJECTS.has(subject)) {
    return { scope: 'user', projectId: null }
  }
  if (projectId !== null) {
    return { scope: 'project', projectId }
  }
  return { scope: 'user', projectId: null }
}

type AutoCaptureScopeInput = {
  scope: string
  projectId: string | null
  subject: string
  predicate?: string
  value?: string
  reason?: string
}

/** auto-capture: where agent-rag should store a direct preference write. */
export function agentRagScopeForCandidate(
  candidate: AutoCaptureScopeInput,
  turnProjectId: string | null = null,
): { scope: 'user' | 'project'; projectId: string | null } {
  const projectId = candidate.projectId ?? turnProjectId
  if (candidate.scope === 'project' && candidate.projectId !== null) {
    return { scope: 'project', projectId: candidate.projectId }
  }
  const subject = candidate.subject.trim()
  if (subject !== '' && GLOBAL_SUBJECTS.has(subject)) {
    if (
      projectId !== null
      && candidate.reason === 'explicit-declaration'
      && (
        candidate.predicate === 'port'
        || /^(?:本|此)项目/.test((candidate.value ?? '').trim())
      )
    ) {
      return { scope: 'project', projectId }
    }
    return { scope: 'user', projectId: null }
  }
  if (projectId !== null) {
    return { scope: 'project', projectId }
  }
  return { scope: 'user', projectId: null }
}
