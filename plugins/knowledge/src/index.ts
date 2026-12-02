export type {
  FactEvidence,
  FactEvidenceInput,
  FactInput,
  FactKind,
  FactScope,
  FactSource,
  FactVerification,
  MemoryErrorCode,
  MemoryFact,
  PreparedFact,
} from './facts.js'
export { MAX_EVIDENCE_VALUE, MemoryError, factKey, prepareFact } from './facts.js'
export type {
  FactFilter,
  MemoryEdge,
  MemoryStore,
  Project,
  ProjectAlias,
  SessionSearchInput,
  SessionTurnHit,
  SessionTurnInput,
  SessionTurnRole,
  UpsertProjectInput,
} from './store.js'
export type { SessionSearchResult } from './session-search.js'
export {
  SESSION_RETENTION_DAYS,
  SESSION_SEARCH_LIMIT,
  indexSessionTurn,
  pruneSessionTurns,
  searchSessions,
  snippetAround,
} from './session-search.js'
export { createMemoryStore } from './store.js'
export type { GateDecision, GateOptions, GateResult, FactProbe, ProbeOutcome, ProbeStatus } from './verify.js'
export { DEFAULT_ENVIRONMENT_PREDICATES, gateFact } from './verify.js'
export { createPathProbe } from './probes.js'
export type { ProjectChoice, ProjectContext, ProjectContextInput, ProjectLookupPort } from './context.js'
export {
  PROJECT_CHOICE_LIMIT,
  createProjectLookupPort,
  projectMemoryContext,
} from './context.js'
export type { HealthCheck, HealthDigestOptions, HealthFinding, HealthOptions, HealthReport, ReviewCandidate } from './health.js'
export { checkFacts, formatFactHealth } from './health.js'
export type {
  MemoryProposal,
  ProposalInput,
  ProposalListOptions,
  ProposalStatus,
} from './proposals.js'
export { PROPOSAL_TTL_DAYS, formatPendingProposals, proposalExpiry } from './proposals.js'
export type {
  AgentRagMemoryConfig,
  CreateMemoryProviderOptions,
  LocalMemoryProviderOptions,
  MemoryContextBlock,
  MemoryContextInput,
  MemoryFeedbackInput,
  MemoryFeedbackResult,
  MemoryHit,
  MemoryProvider,
  MemoryProviderConfig,
  MemoryProviderHealth,
  MemoryProviderName,
  MemoryRecallInput,
  MemoryRememberInput,
  MemoryRememberResult,
  MemoryScope,
} from './memory-provider.js'
export {
  DEFAULT_MEMORY_CHARS,
  DEFAULT_MEMORY_TIMEOUT_MS,
  MEMORY_BLOCK_END,
  MEMORY_BLOCK_START,
  createLocalMemoryProvider,
  createMemoryProvider,
  readMemoryProviderConfig,
  renderMemoryFacts,
} from './memory-provider.js'
export { createAgentRagProvider } from './agent-rag-provider.js'
export type { ContextBudget } from './budget.js'
export { DEFAULT_CONTEXT_BUDGET, readContextBudget } from './budget.js'
export type { FileSnippet, FileSnippetInput } from './file-ref.js'
export { FileRefError, MAX_SNIPPET_FILE_BYTES, readFileSnippet, selectSnippets, snippetKey } from './file-ref.js'
export {
  MEMORY_TOOL_PORT,
  MEMORY_TOOL_RISK,
  apply,
  inject,
  memoryDbPath,
  name,
  registerMemoryTools,
} from './tools.js'
export type { MemoryToolsDeps } from './tools.js'
