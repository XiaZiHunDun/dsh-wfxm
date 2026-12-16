export {
  createHealthStore,
  defaultHealthDbPath,
} from './store.js'
export type {
  HealthKind,
  HealthRecordWrite,
  HealthStore,
  StoredHealthRecord,
} from './store.js'
export {
  DEFAULT_SUMMARY_DAYS,
  HealthError,
  KIND_LABEL,
  MAX_NOTE,
  MAX_SUMMARY_DAYS,
  MAX_WATER_CUPS,
  MAX_WEIGHT_KG,
  MIN_WEIGHT_KG,
  UNIT_BY_KIND,
  addHealthRecord,
  formatRecordValue,
  formatRecordedAt,
  healthKindLabel,
  isOffsetDateTime,
  renderSummary,
  summarizeHealth,
  validateLogArgs,
  validateSummaryArgs,
} from './query.js'
export type {
  HealthErrorCode,
  HealthLogRequest,
  HealthSummaryRequest,
  HealthSummaryResult,
} from './query.js'
export { HEALTH_TIME_ZONE, formatShanghai, shanghaiMidnight, todayInShanghai } from './time.js'
// Slice S-V: 前台直接记饮水用的端口（结构同 orchestrator 的 `HealthPort`）。
export { createHealthWaterPort } from './water-port.js'
export type { HealthWaterPort, HealthWaterView } from './water-port.js'
export {
  HEALTH_TOOL_PORT,
  HEALTH_TOOL_RISK,
  apply,
  inject,
  name,
  registerHealthTools,
} from './tools.js'
export type { ContextLike, HealthToolsDeps } from './tools.js'
