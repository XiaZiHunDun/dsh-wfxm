export type { Decision, DecisionMode, DecisionParse, DecisionRepeat, DecisionRisk, ParseDecisionOptions } from './decision.js'
export {
  DEFAULT_MAX_INTENT_CHARS,
  DEFAULT_MAX_REASON_CHARS,
  DEFAULT_MAX_REMINDER_CHARS,
  DEFAULT_MAX_REPLY_CHARS,
  DEFAULT_CALENDAR_DAYS,
  MAX_CALENDAR_DAYS,
  MAX_QUERY_ARGS_BYTES,
  MAX_QUERY_PURPOSE_CHARS,
  QUERY_FIELDS,
  MAX_SCOPE_ITEM_CHARS,
  MAX_SCOPE_ITEMS,
  MIN_SCOPE_ITEMS,
  MAX_REMINDER_AHEAD_MS,
  MAX_REMINDER_INDEX,
  extractJsonObject,
  parseDecision,
} from './decision.js'
export type { FrontDeskQueryTool, QueryArgRule, QueryArgsCheck, QueryToolSpec } from './query-tools.js'
export {
  DEFAULT_QUERY_TIMEOUT_MS,
  FRONT_DESK_QUERY_TOOLS,
  MAX_QUERY_TOOLS,
  QUERY_TOOL_SPECS,
  isQueryTool,
  queryToolLabel,
  queryToolNames,
  queryToolRegistryProblems,
  queryToolTimeout,
  validateQueryArgs,
} from './query-tools.js'
export type { DeskMatch, DeskRepeat } from './desk.js'
export { DEFAULT_DESK_LEAD_MINUTES, MAX_DESK_INDEX, MAX_DESK_LEADS, MAX_DESK_TEXT, matchDeskAction } from './desk.js'
export { crossProjectMemoryRefusalText, isCrossProjectFactQuestion } from './cross-project-memory.js'
export type { FrontDeskNote, FrontDeskReason, ContextTrimmedReason } from './reason.js'
export {
  BYPASS_TARGET_KINDS,
  CLOSED_REASON_FAMILIES,
  CONTEXT_TRIMMED_PREFIX,
  DECISION_ACTIONS,
  DESK_KINDS,
  FRONT_DESK_REASONS,
  OPEN_REASON_FAMILIES,
  QUICK_ANSWER_KINDS,
  contextTrimmedReason,
  decisionReason,
  degradedReason,
  deskReason,
  ignoredReason,
  isFrontDeskNote,
  isFrontDeskReason,
  queryEmptyReason,
  queryFailedReason,
  queryReason,
  queryUnavailableReason,
  quickAnswerReason,
  targetReason,
  withContextTrim,
} from './reason.js'
export type { ContextBlockId, ContextPack, ContextPackInput, LiveTaskView, ReceiptView } from './context-pack.js'
export { buildContextPack } from './context-pack.js'
// Slice S-BR：管家只读边界（docs/23 §3.5/§5.3）—— ⑤ 的读子集 + ⑥ 的记忆召回。
export type {
  DeskReadPort,
  DeskReceiptView,
  DeskTaskBinding,
  DeskTaskView,
  MemoryReadPort,
  MemoryReadSearchOptions,
} from './read-ports.js'
export { collectMaterials, MAX_MATERIALS, MAX_MATERIAL_NAME, MAX_MATERIAL_PATH } from './materials.js'
export type { ThreadMaterialView } from './materials.js'
export {
  STRUCTURED_KINDS,
  MAX_STRUCTURED_DETAIL,
  structuredKindOf,
  structuredReplyOf,
} from './structured.js'
export type { StructuredKind } from './structured.js'
export type {
  BudgetPort,
  BudgetView,
  CalendarViewRequest,
  ForegroundHandler,
  ForegroundInput,
  ForegroundOutcome,
  FrontDeskQueryPort,
  FrontDeskQueryResult,
  HealthPort,
  HealthWaterView,
  MailTodoRequest,
  OrchestratorForegroundOptions,
  ReminderConditionView,
  ReminderPort,
  ReminderView,
} from './foreground.js'
export {
  DEFAULT_LIVE_STATUSES,
  DEGRADED_REPLY,
  MEMORY_UNAVAILABLE_REPLY,
  NON_TEXT_REPLY,
  QUERY_RESULT_MAX_BYTES,
  QUERY_SECOND_HOP_REPLY,
  QUERY_TIMEOUT_MS,
  buildQuerySecondHopPrompt,
  createOrchestratorForeground,
  matchCalendarViewRequest,
  matchMailTodoRequest,
  plainTextAnswer,
  queryFailedReply,
  queryUnavailableReply,
} from './foreground.js'
export type { ConversationTurn, DecisionContextInput, DecisionPromptTrace, ReminderPromptItem } from './prompt.js'
export { buildDecisionPrompt, buildDecisionPromptTrace } from './prompt.js'
export {
  PROMPT_PREFIX_TURN_PLACEHOLDER,
  buildStablePrefixHash,
  stablePrefixLines,
  stablePrefixText,
} from './prompt-prefix.js'
export type { PromptAssetInfo, PromptBlockId, PromptBlockInfo } from './prompt-assets.js'
export {
  DECISION_PROMPT_STAMP,
  FRONT_DESK_DATA_LAYER,
  FRONT_DESK_IDENTITY,
  PERSONA_ASSET_ID,
  PERSONA_ASSET_VERSION,
  PROMPT_BLOCKS,
  composePromptStamp,
  decisionContractCoreLines,
  decisionContractLines,
  decisionRuleLines,
  decisionToolLines,
  hashPromptText,
  listPromptAssets,
  listPromptBlocks,
  personaPatchPath,
  promptAssetStamp,
  promptBlockText,
  queryToolLines,
} from './prompt-assets.js'
export type {
  QuickAnswer,
  QuickAnswerOptions,
  QuickChecks,
  QuickRequest,
  QuickRequestKind,
  ResourceSnapshot,
} from './quick-answer.js'
export {
  createQuickAnswer,
  formatLogErrors,
  formatPortStatus,
  formatResources,
  formatTasks,
  formatUnitStatus,
  matchQuickRequest,
  parseQuickRequest,
} from './quick-answer.js'
export type { ModelFailure, ModelFailureInput, ModelFailureKind, TurnEventLike } from './model-errors.js'
export {
  MODEL_FAILURE_KINDS,
  MODEL_FAILURE_REPLIES,
  ModelFailureError,
  asModelFailure,
  classifyModelFailure,
  classifyTurnFailure,
  modelFailureError,
  modelFailureOf,
  modelFailureReply,
} from './model-errors.js'
export type { DecisionRunner, DshDecisionRunnerOptions } from './runner.js'
export {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  createDshDecisionRunner,
  defaultPatchPath,
} from './runner.js'
export {
  DEFAULT_DECISION_RUNNER,
  createDecisionRunner,
  createFallbackDecisionRunner,
} from './runner-factory.js'
export type {
  SemanticDigestConversation,
  SemanticDigestInput,
  SemanticDigestMessage,
  SemanticDigestOptions,
  SemanticDigestTask,
} from './semantic.js'
export {
  DEFAULT_SEMANTIC_MAX_CHARS,
  MAX_SEMANTIC_CONVERSATIONS,
  MAX_SEMANTIC_MESSAGES,
  MAX_SEMANTIC_MESSAGE_CHARS,
  MAX_SEMANTIC_RECEIPT_CHARS,
  MAX_SEMANTIC_TASKS,
  MAX_SEMANTIC_TASK_CHARS,
  buildSemanticDigestPrompt,
  parseSemanticDigest,
  summarizeConversationSemantics,
} from './semantic.js'
export type {
  CreateDecisionRunnerOptions,
  DecisionRunnerHandle,
  DecisionRunnerKind,
  ModelFallbackOptions,
} from './runner-factory.js'
export type {
  DshSdkTurnOptions,
  ResidentTurn,
  SdkDecisionRunner,
  SdkDecisionRunnerOptions,
  ThreadSessionHarness,
  ThreadSessionLike,
  ThreadTurnResult,
} from './sdk-runner.js'
export {
  DEFAULT_SDK_PROFILE,
  DEFAULT_SDK_TIMEOUT_MS,
  createDshSdkTurn,
  createSdkDecisionRunner,
  defaultSdkPatchPath,
  runOnThreadSession,
  runOnThreadSessionWithEvents,
} from './sdk-runner.js'
