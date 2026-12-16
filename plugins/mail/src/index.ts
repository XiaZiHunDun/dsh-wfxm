export type { MailAccount, MailConfigOptions, MailConfigResult, MailSmtp, MailSmtpResult } from './config.js'
export {
  DEFAULT_ARCHIVE_FOLDER,
  DEFAULT_CREDENTIALS_PATH,
  DEFAULT_DRAFT_FOLDER,
  DEFAULT_MAIL_ATTACHMENTS_DIR,
  DEFAULT_MAIL_ATTACHMENT_MAX_BYTES,
  DEFAULT_MAIL_CONFIG_PATH,
  DEFAULT_SENT_FOLDER,
  MAX_MAIL_ATTACHMENT_MAX_BYTES,
  MIN_MAIL_ATTACHMENT_MAX_BYTES,
  readArchiveFolder,
  readDraftFolder,
  readDraftFolderOverride,
  readMailAccount,
  readMailAttachmentMaxBytes,
  readMailAttachmentsDir,
  readMailSmtp,
  readSentFolder,
  readSentFolderOverride,
  resolveSecretRef,
} from './config.js'
export {
  MailError,
  archiveMail,
  countMailFolder,
  downloadMailAttachment,
  draftMail,
  lookupMail,
  queryMail,
  readMail,
  searchMail,
  sendMail,
} from './query.js'
export type {
  MailArchiveRequest,
  MailArchiveResult,
  MailAttachmentInfo,
  MailAttachmentRequest,
  MailAttachmentResult,
  MailDraftRequest,
  MailDraftResult,
  MailErrorCode,
  MailFolderCountRequest,
  MailFolderCountResult,
  MailLookupItem,
  MailLookupRequest,
  MailLookupResult,
  MailMessageSummary,
  MailReadRequest,
  MailReadResult,
  MailSearchRequest,
  MailSearchResult,
  MailSendRequest,
  MailSendResult,
  QueryMailOptions,
} from './query.js'
export {
  buildMailDigest,
  classifyMail,
  isAutomatedSender,
  renderDigest,
} from './digest.js'
export type { MailDigestGroup, MailDigestRequest, MailDigestResult } from './digest.js'
export {
  DEFAULT_DIGEST_TIME_ZONE,
  digestDue,
  localDayMinutes,
  parseDigestEnv,
  readDigestState,
  writeDigestState,
} from './schedule.js'
export type { MailDigestConfig, MailDigestState } from './schedule.js'
export {
  MAX_TODO_ITEMS,
  MAX_TODO_TEXT,
  buildTodoExtractionPrompt,
  parseMailTodos,
  renderMailTodos,
} from './todos.js'
export type {
  MailTodoItem,
  MailTodoSource,
  RenderTodosOptions,
  TodoPromptInput,
} from './todos.js'
export {
  DEFAULT_MAIL_RULE_INTERVAL_MS,
  MAIL_RULE_SCAN_LIMIT,
  MAIL_RULE_WINDOW_HOURS,
  createMailRulePatrol,
  formatRuleHitAsk,
} from './rule-patrol.js'
export type {
  MailRuleBinding,
  MailRuleGateway,
  MailRuleLogger,
  MailRulePatrol,
  MailRulePatrolOptions,
  MailRuleSearch,
} from './rule-patrol.js'
export { createMailRuleStore, defaultMailDbPath } from './rule-store.js'
export type {
  MailHitStatus,
  MailRuleHitWrite,
  MailRulePriority,
  MailRuleStore,
  MailRuleWrite,
  StoredMailHit,
  StoredMailRule,
} from './rule-store.js'
export {
  MAIL_TOOL_PORT,
  MAIL_TOOL_RISK,
  apply,
  inject,
  isIsoDate,
  name,
  registerMailTools,
  resolveAttachmentDir,
  validateArchiveArgs,
  validateAttachmentArgs,
  validateDigestArgs,
  validateOutgoingArgs,
  validateReadArgs,
  validateSearchArgs,
} from './tools.js'
export type { ContextLike, MailArchiveArgs, MailOutgoingArgs, MailToolsDeps } from './tools.js'
