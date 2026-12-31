/**
 * Production entry (docs/16): one long-running process, no browser, no human.
 *
 *   node scripts/serve.mjs            # start (Feishu long connection + worker + outbox)
 *   node scripts/serve.mjs --check [--env-file PATH]  # eight startup steps, then exit 0
 *
 * Composition only — the same modules the dev harnesses use, wired once:
 *   ① ingest → orchestrator foreground → ⑤ worker → executor → Verifier
 *   → receipt → ① outbox → Feishu transport → chat
 *
 * Environment (all optional outside systemd):
 *   DSH_WFXM_DATA_DIR   source: <repo>/.wfxm/serve; release: ~/.local/share/dsh-wfxm/data
 *   DSH_WFXM_DB / _WORKDIR / _SNAPSHOT_DIR / _READINESS / _LOCK
 *   DSH_WFXM_CHANNEL    feishu | loopback (drills only; loopback has no inbound)
 *   DSH_WFXM_FOREGROUND orchestrator | rule        (default orchestrator)
 *   DSH_WFXM_DECIDE_RUNNER sdk | headless, DSH_WFXM_DECIDE_TIMEOUT_MS
 *   DSH_WFXM_DSH_BIN    default dsh
 *   DSH_WFXM_FEISHU_CONFIG / _CREDENTIALS  default $HOME/.dsh paths
 *
 * Exit codes: 0 normal stop, 1 startup/self-check failure, 3 already running.
 */

import { accessSync, constants, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { loadEnvFile } from './lib/env-file.mjs'

import { createDshExecutor, createExpertExecutor } from '@dsh-wfxm/executor'
import { createChangeStore } from '@dsh-wfxm/changes'
import { createEvalStore, createL2Runner, createCandidatePromoter, formatEvalWeekly } from '@dsh-wfxm/eval'
import {
  countCalendarEvents,
  createCalendarReminderPatrol,
  createCalendarStore,
  renderCalendarView,
  shanghaiMidnight,
  todayInShanghai,
  viewCalendar,
} from '@dsh-wfxm/calendar'
import {
  buildApprovalConfirmCard,
  buildApprovalResultCard,
  createFeishuChannel,
  createFeishuTransport,
  createLarkClient,
  createOpenAiTranscriber,
  loadFeishuCredentials,
} from '@dsh-wfxm/feishu'
import { createApprovalStore, createGrantStore, loadPolicy } from '@dsh-wfxm/governance'
import {
  composeOutboundSafe,
  createAdmission,
  digestTextDraft,
  inboundText,
  parseAdmissionEnv,
  presentationPayload,
  redactedText,
  summarizeConversationDigest,
} from '@dsh-wfxm/gateway'
import { createWfxmHost, createRuleForeground } from '@dsh-wfxm/host'
import { computeTraceMetrics, createTelemetryStore, formatTraceWeekly } from '@dsh-wfxm/telemetry'
import {
  buildMailDigest,
  buildTodoExtractionPrompt,
  countMailFolder,
  createMailRulePatrol,
  createMailRuleStore,
  isAutomatedSender,
  lookupMail,
  parseDigestEnv,
  parseMailTodos,
  readArchiveFolder,
  readDraftFolder,
  readMail,
  readMailAccount,
  readSentFolder,
  renderMailTodos,
  searchMail,
} from '@dsh-wfxm/mail'
import { applyCapabilityApprovalDecision, assembleTaskMemoryView, captureMemoryFromTurn, checkFacts, createAgentRagRecordStateProbe, createMemoryExplicitCapturePort, createMemoryProposalPort, createMemoryProvider, createMemoryReadPort, createMemoryStore, createPathProbe, createProjectLookupPort, createProviderMemoryReadPort, finalizeTaskMemoryContext, formatAgentRagCorpusSnapshot, formatAgentRagProposalReconcile, formatFactHealth, formatPendingProposals, indexSessionTurn, pruneSessionTurns, readMemoryProviderConfig, reconcileAgentRagConfirmedProposals, resolveDeskRecordIdsForTask, snapshotAgentRagCorpusHealth, takePendingDeskMemoryRecordIds, wrapMemoryReadPortWithLedger } from '@dsh-wfxm/knowledge'
import { createExpiryPort, createExpiryReminderPatrol, createReminderPort, createReminderStore, createTodoPort, createTodoStore, createWatchPatrol, createWatchPort } from '@dsh-wfxm/reminder'
// Slice S-Q: 月度预算与超支提醒（本地 `finance_budgets`，无外部账号）。
import { buildReport, createBudgetPort, createBudgetReminderPatrol, createFinanceStore, validateReportArgs } from '@dsh-wfxm/finance'
// Slice S-U: 只读查询层直连本地账本/清单，不经过任务层。
import { createHealthStore, createHealthWaterPort, summarizeHealth, validateSummaryArgs } from '@dsh-wfxm/health'
import { createHomeStore, listPantry, validateListPantryArgs } from '@dsh-wfxm/home'
// Slice S-AX：任务层 `im_sent` 判据读 `im_send` 写的本地台账（只读计数）。
import { countImSends, imLedgerPath } from '@dsh-wfxm/im'
// Slice S-AJ: 天气条件提醒的预报查询，复用任务层同一个免密钥只读函数。
import { weatherForecast } from '@dsh-wfxm/media'
import {
  FRONT_DESK_QUERY_TOOLS,
  createDecisionRunner,
  createFallbackDecisionRunner,
  createOrchestratorForeground,
  listPromptAssets,
  listPromptBlocks,
  matchDeskAction,
  summarizeConversationSemantics,
} from '@dsh-wfxm/orchestrator'
import {
  createPreimageRollbackPort,
  createSnapshotPort,
  createSnapshotStore,
  restoreWorkspace,
} from '@dsh-wfxm/snapshot'
import {
  createInspectionPatrol,
  createResourceProbe,
  createSystemdAdapter,
  aggregateRouting,
  deriveSuggestions,
  evaluateTraceHealth,
  formatRoutingWeekly,
  formatSuggestionDigest,
  formatSuggestionWeekly,
  probeListeningPorts,
  probeLogErrors,
  readInspectionConfig,
  readPatrolConfig,
  readTraceHealthConfig,
  spawnRunner,
} from '@dsh-wfxm/svcops'
import { createFrontDeskTaskPort, createIsolationResolver, summarizeTaskDigest } from '@dsh-wfxm/tasks'
import {
  AlreadyRunningError,
  EXIT_ALREADY_RUNNING,
  EXIT_STARTUP_FAILED,
  StartupError,
  acquireInstanceLock,
  assertModules,
  assertTaskProfileBundles,
  assertZeroToolAsset,
  frontdeskSurfaces,
  parseServeConfig,
  removeReadiness,
  runStartup,
  writeReadiness,
} from './lib/startup.mjs'

// better-sqlite3 / dsh both break when Trae injects an old libstdc++ path.
delete process.env.LD_LIBRARY_PATH

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const envFileIndex = args.indexOf('--env-file')
const envFileArgument = envFileIndex === -1
  ? args.find((arg) => arg.startsWith('--env-file='))
  : null
const envFile = envFileIndex !== -1
  ? args[envFileIndex + 1]
  : envFileArgument?.slice('--env-file='.length)
if (envFile !== undefined) {
  if (!envFile) {
    console.error('serve: --env-file needs a path')
    process.exit(2)
  }
  const resolvedEnvFile = resolve(envFile)
  if (!existsSync(resolvedEnvFile)) {
    console.error(`serve: env file not found: ${resolvedEnvFile}`)
    process.exit(2)
  }
  // Explicit operator intent only; unlike service/doctor, serve does not
  // auto-load ~/.config. Current process env wins over file values.
  Object.assign(process.env, loadEnvFile(resolvedEnvFile), process.env)
}
if (checkOnly) {
  // `--check` may migrate/recover the configured DB, but it must never open a
  // Feishu WS, send messages or invoke a model. Operator environment wins over
  // the env-file above, so force the inbound-free/rule-only mode explicitly.
  process.env.DSH_WFXM_CHANNEL = 'loopback'
  process.env.DSH_WFXM_FOREGROUND = 'rule'
}
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
/** docs/25 I-5c: how often pending install proposals are turned into cards. */
const CAPABILITY_APPROVAL_SCAN_MS = 15_000
/** Fail closed when `policy.yaml` is unreadable: never install by accident. */
const FALLBACK_CAPABILITY_POLICY = {
  install: 'deny',
  sources: ['builtin', 'workspace', 'filesystem'],
  network: 'off',
  allow: [],
  deny: [],
  skillTrust: 'owner',
  autoEnable: false,
}

function currentCapabilityPolicy() {
  try {
    return loadPolicy()?.capabilities ?? FALLBACK_CAPABILITY_POLICY
  } catch (error) {
    log('capability-approval:warn', `policy unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return FALLBACK_CAPABILITY_POLICY
  }
}

function log(step, detail) {
  const text = detail === undefined ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
  console.log(`[${new Date().toISOString()}] ${step}${text}`)
}

/** Slice S-U: 结果 JSON 上限；超出就按列表对半裁并标 `truncated`。 */
const QUERY_JSON_MAX_BYTES = 8 * 1024
const QUERY_MAX_EVENTS = 30
const QUERY_MAX_GROUPS = 31
const QUERY_MAX_PANTRY = 50
const QUERY_DAY_MS = 86_400_000
/** Slice S-Z: 邮件只读查询的上限（与提示词里写给模型的口径一致）。 */
const MAIL_LOOKUP_LIMIT = 3
const MAIL_LOOKUP_CHARS = 1200
const MAIL_LOOKUP_DEFAULT_DAYS = 7

/** 上海（固定 UTC+8）今天往前 `days` 天，返回 `YYYY-MM-DD`。 */
function shanghaiDaysAgo(now, days) {
  return new Date(now.getTime() + 8 * 3_600_000 - days * QUERY_DAY_MS).toISOString().slice(0, 10)
}

/** 裁到 8 KiB 以内：只按顶层列表字段对半裁，标 `truncated`，`rows` 始终是真实条数。 */
function fitQueryResult(tool, payload) {
  let current = payload.data
  let text = JSON.stringify(current)
  while (Buffer.byteLength(text, 'utf8') > QUERY_JSON_MAX_BYTES) {
    const listKey = ['events', 'groups', 'items', 'projects']
      .find((key) => Array.isArray(current?.[key]) && current[key].length > 0)
    if (listKey === undefined) {
      current = { truncated: true, rows: payload.rows }
      break
    }
    current = {
      ...current,
      [listKey]: current[listKey].slice(0, Math.floor(current[listKey].length / 2)),
      truncated: true,
    }
    text = JSON.stringify(current)
  }
  return {
    ok: true,
    tool,
    rows: payload.rows,
    data: current,
    ...payload.evidenceRef === undefined ? {} : { evidenceRef: payload.evidenceRef },
  }
}

/**
 * Slice S-U（docs/34 §四 `frontdesk.query-tier`）：前台只读查询端口。
 *
 * 只调包内已导出的校验器 / 读方法（`validateReportArgs` + `buildReport`、
 * `validateSummaryArgs` + `summarizeHealth`、`validateListPantryArgs` +
 * `listPantry`、`lookupMail`），不在组合根重写业务规则。任何参数、存储或
 * 邮箱配置错误都返回 `ok:false`，由前台统一回「没拿到数据」，不抛、不建任务。
 *
 * Slice S-Z：`mail_lookup` 走 `@dsh-wfxm/mail` 的只读 `lookup` 动作——一次 IMAP
 * 登录里搜索 + 读前 3 封正文（≤1200 字/封），不发送、不删除、不标已读。
 */
function createFrontDeskQueries({ calendarStore, financeStore, healthStore, homeStore, now }) {
  const handlers = {
    calendar_events(args) {
      const from = typeof args.from === 'string' ? args.from : todayInShanghai(now())
      const days = typeof args.days === 'number' ? args.days : 7
      const startMs = shanghaiMidnight(from)
      const events = calendarStore
        .listEvents({ startMs, endMs: startMs + days * QUERY_DAY_MS })
        .slice(0, QUERY_MAX_EVENTS)
        .map((event) => ({
          summary: event.summary,
          start: event.startAt,
          end: event.endAt,
          ...event.location === '' ? {} : { location: event.location },
          ...event.attendees.length === 0 ? {} : { attendees: event.attendees },
        }))
      return { rows: events.length, data: { from, days, events }, evidenceRef: `query:calendar_events:${from}` }
    },
    finance_report(args) {
      const request = validateReportArgs(args, now())
      const report = buildReport(request, { store: financeStore })
      return {
        rows: report.count,
        data: { ...report, groups: report.groups.slice(0, QUERY_MAX_GROUPS) },
        evidenceRef: `query:finance_report:${report.from}~${report.to}`,
      }
    },
    health_summary(args) {
      const request = validateSummaryArgs(args)
      const summary = summarizeHealth(request, { store: healthStore, now: () => now() })
      return { rows: summary.records, data: summary, evidenceRef: `query:health_summary:${summary.from}~${summary.to}` }
    },
    pantry_list(args) {
      const request = validateListPantryArgs(args)
      const pantry = listPantry(request, { store: homeStore, now: () => now() })
      return {
        rows: pantry.items.length,
        data: { today: pantry.today, items: pantry.items.slice(0, QUERY_MAX_PANTRY) },
        evidenceRef: `query:pantry_list:${pantry.today}`,
      }
    },
    async mail_lookup(args) {
      // Slice S-Z：邮箱没配置就说「没接上」，不把它吞成空结果。
      const account = readMailAccount()
      if (!account.ok) return { ok: false, tool: 'mail_lookup', rows: 0, error: 'mail-config' }
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      // `days` 已在白名单层换算成 `since`；没给天窗口就按提示词承诺的 7 天。
      const since = typeof args.since === 'string'
        ? args.since
        : shanghaiDaysAgo(now(), MAIL_LOOKUP_DEFAULT_DAYS - 1)
      // 一次 IMAP 登录里搜索 + 读前 3 封；只读，不发、不删、不标已读。
      // S-AL：未读/星标旗标必须透传给 Python，否则「重要未读」会退化成空条件。
      const found = await lookupMail(
        {
          query,
          since,
          limit: MAIL_LOOKUP_LIMIT,
          maxChars: MAIL_LOOKUP_CHARS,
          ...(args.unread === true ? { unread: true } : {}),
          ...(args.flagged === true ? { flagged: true } : {}),
        },
        { account: account.account },
      )
      return {
        rows: found.items.length,
        data: {
          query: found.query,
          total: found.total,
          scanned: found.scanned,
          skipped: found.skipped,
          items: found.items,
        },
        evidenceRef: 'query:mail_lookup',
      }
    },
  }

  return {
    async run(tool, args) {
      const handler = handlers[tool]
      if (handler === undefined) return { ok: false, tool, rows: 0, error: `unknown-tool:${tool}` }
      try {
        const payload = await handler(args ?? {})
        // 端口自带失败结果（例如邮箱未配置）：原样交给前台，不包装成成功。
        if (payload?.ok === false) return payload
        return fitQueryResult(tool, payload)
      } catch (error) {
        return { ok: false, tool, rows: 0, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/**
 * `systemctl show -p ActiveEnterTimestamp` prints `Fri 2026-11-13 16:41:14 CST`.
 * systemd 249 has no `--timestamp=unix`, so strip the weekday/zone and parse the
 * local wall clock (same host, same zone as the task's `startedAt` comparison).
 */
function systemdStampMs(value) {
  if (typeof value !== 'string') return null
  const match = /^[A-Za-z]{3}\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/.exec(value.trim())
  if (match === null) return null
  const parsed = Date.parse(`${match[1]}T${match[2]}`)
  return Number.isNaN(parsed) ? null : parsed
}

function resolveExecutable(bin) {
  const candidates = bin.includes('/')
    ? [bin]
    : (process.env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, bin))
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {
      // keep looking
    }
  }
  return null
}

async function main() {
  let config
  try {
    config = parseServeConfig()
  } catch (error) {
    fail(error)
    return
  }

  let lock
  try {
    lock = acquireInstanceLock(config.lockPath)
  } catch (error) {
    if (error instanceof AlreadyRunningError) {
      log('serve:already-running', error.message)
      process.exit(EXIT_ALREADY_RUNNING)
    }
    fail(error)
    return
  }
  log('[startup] 1/8 config ok')
  log('config', { dataDir: config.dataDir, db: config.dbPath, channel: config.channel, foreground: config.foreground })
  // docs/25 A-1 / docs/33 §4.1: the exact natural-language assets and prompt
  // blocks this process runs with.
  log('prompt-assets', [
    ...listPromptAssets().map((asset) => asset.stamp),
    ...listPromptBlocks().map((block) => block.stamp),
  ].join(' '))
  // Slice BT: one flag for the whole outbound presentation layer.
  log('presentation', { enabled: config.presentation })

  // Filled in by the startup steps, closed by `shutdown`.
  let stores = null
  let telemetry = null
  // docs/35 M5: patrol memoryHealth reads the same provider instance the
  // executor/front desk use; assigned in the modules step.
  let memoryProvider = null
  let host = null
  let channel = null
  let decideRunner = null
  let todoRunner = null
  let transport = null
  let patrol = null
  let calendarStore = null
  let calendarReminder = null
  // Slice S-Q: 预算与账本共用 `config.dbPath`；超支提醒单独一个巡逻。
  let financeStore = null
  let budgetReminder = null
  let expiryReminder = null
  let watchPatrol = null
  // Slice S-U: 健康汇总与生活清单同样只读这两份本地库（与任务层同库不同表）。
  let healthStore = null
  let homeStore = null
  // Slice S-X: 邮件规则订阅（`mail_rules` / `mail_rule_hits`，同库不同模块）。
  let mailRuleStore = null
  let mailRulePatrol = null
  let capabilityApprovalTimer = null
  let stopping = false
  let seq = 0

  // The dispatcher only pumps after `host.start()`, which runs after step 7, so
  // forwarding is never observed before the real transport exists.
  const forwardedTransport = {
    async send(item) {
      if (transport === null) throw new Error('transport-not-started')
      return transport.send(item)
    },
  }

  const plan = [
    {
      id: 2,
      name: 'storage',
      run() {
        mkdirSync(config.dataDir, { recursive: true })
        mkdirSync(config.workdir, { recursive: true })
        mkdirSync(config.snapshotDir, { recursive: true })
        mkdirSync(config.attachmentDir, { recursive: true })
        mkdirSync(config.outboxFilesDir, { recursive: true })
        mkdirSync(config.mediaDir, { recursive: true })
        const approvals = createApprovalStore(config.dbPath)
        try {
          stores = {
            approvals,
            grants: createGrantStore(config.dbPath),
            memory: createMemoryStore(config.dbPath),
            snapshot: createSnapshotStore(config.dbPath),
            // Slice AT (J5): 提醒与任务同库不同表；本模块是 reminders 的唯一写者。
            reminders: createReminderStore(config.dbPath),
            // Slice BY (J5): 个人待办清单；与提醒同模块、同库、不同表。
            todos: createTodoStore(config.dbPath),
            // Slice AV: 变更台账；⑦ 是 changes 的唯一写者。
            changes: createChangeStore(config.dbPath),
            // P2-2: 测评台账；eval 模块是 eval_* 三表的唯一写者。
            eval: createEvalStore(config.dbPath),
          }
        } catch (error) {
          approvals.close()
          throw error
        }
        // P6-1: one store for the whole process; the host owns its shutdown.
        telemetry = createTelemetryStore({
          dbPath: config.dbPath,
          traceDir: join(config.dataDir, 'traces'),
        })
        log('storage', { db: config.dbPath })
      },
    },
    {
      id: 3,
      name: 'modules',
      run() {
        assertModules({
          createMemoryStore,
          createEvalStore,
          createReminderStore,
          createTodoStore,
          createChangeStore,
          createSnapshotStore,
          createApprovalStore,
          createGrantStore,
          createWfxmHost,
          createDshExecutor,
          createTelemetryStore,
          createDecisionRunner,
          createResourceProbe,
        })
        // AR6: every project lives under one root in v1; ⑥'s `projects.root_path`
        // is the seam where per-project roots land later.
        const snapshotPort = createSnapshotPort({
          store: stores.snapshot,
          snapshotDir: config.snapshotDir,
          resolveRoot: () => config.workdir,
        })
        const projectPort = createProjectLookupPort(stores.memory)
        // B4-b: per-task workdir. `stores.tasks` is assigned when the host is
        // built below, so resolve it lazily; no task => the legacy shared root.
        let isolation = null
        const workdirResolver = async (task) => {
          const record = stores.tasks?.getTask(task.id) ?? null
          if (record === null) return config.workdir
          const project = record.projectId === null ? null : stores.memory.getProject(record.projectId)
          if (project === null) return config.workdir
          isolation ??= createIsolationResolver({
            tasks: stores.tasks,
            telemetry,
            logger: {
              info: (message) => log('isolation', message),
              warn: (message) => log('isolation:warn', message),
            },
          })
          return isolation(record, project, config.workdir)
        }
        // Slice BR: one provider for task recall; the same env selects local
        // (default, no agent-rag needed) or agent-rag. Misconfigured agent-rag
        // fails here instead of silently switching who owns preferences.
        memoryProvider = createMemoryProvider({ store: stores.memory, env: process.env })
        log('memory', { provider: memoryProvider.name })
        const taskFallbackModel = config.fallbackModelProvider !== null && config.fallbackModelName !== null
          ? { provider: config.fallbackModelProvider, model: config.fallbackModelName }
          : null
        const dshExecutor = createDshExecutor({
          dshBin: config.dshBin,
          // Slice S-BO: dsh events carry no model id; the host knows what it configured.
          model: config.modelName,
          // B-6: task quota degradation reuses the front-desk fallback route.
          fallbackModel: taskFallbackModel,
          env: {
            ...process.env,
            // docs/25 H-6: the task child may read attachments/media and write
            // generated images into `media/` (delivered via [[ATTACH]]).
            DSH_WFXM_MEDIA_DIR: config.mediaDir,
            DSH_WFXM_MEDIA_MODE: 'workspace',
            DSH_WFXM_MEDIA_READ_ROOTS: [config.mediaDir, config.attachmentDir].join(':'),
            DSH_WFXM_MEDIA_DAILY_UNITS: String(config.mediaDailyUnits),
          },
          telemetry,
          defaultWorkdir: config.workdir,
          workdirResolver: config.worktreeIsolation ? workdirResolver : undefined,
          timeoutMs: config.executorTimeoutMs,
          // Slice S-BF：诊断任务给更宽的墙钟，其余模式沿用 executorTimeoutMs。
          modeTimeoutMs: { diagnose: config.diagnoseTimeoutMs },
          memoryContext: async (task) => {
            const pending = takePendingDeskMemoryRecordIds()
            const deskIds = resolveDeskRecordIdsForTask(stores?.memory, task.originMsgId ?? null, pending)
            const block = await assembleTaskMemoryView(memoryProvider, {
              goal: task.intent,
              projectId: task.projectId ?? null,
              omitRecordIds: deskIds,
            })
            // docs/36 §4.3 / §十三: record-level observation of same-turn
            // duplicate injection (usage-report aggregates `task:memory` lines).
            const overlap = block.recordIds.filter((id) => deskIds.includes(id)).length
            log('task:memory', JSON.stringify({
              taskId: task.id,
              desk: deskIds.length,
              injected: block.recordIds.length,
              overlap,
            }))
            return finalizeTaskMemoryContext(block, deskIds)
          },
          // Slice BK (I5): tokens always recorded; USD only when prices are set.
          // Slice CC (M8): null = unlimited; the executor kills on overrun.
          tokenBudget: config.taskTokenBudget > 0 ? config.taskTokenBudget : null,
          // Slice AU: 单次尝试的工具调用上限；0 = 不限（执行器到限杀子进程）。
          maxToolCalls: config.taskMaxToolCalls > 0 ? config.taskMaxToolCalls : null,
          // One attempt = one checkpoint, so ④ pre-images and ⑤ rollback share
          // the same step id (13 §3.4 步级回滚).
          checkpoints: {
            beginCheckpoint: (input) => stores.tasks.beginCheckpoint(input),
            closeCheckpoint: (id, status) => stores.tasks.closeCheckpoint(id, status),
          },
          // docs/25 B-1: project verifyCmd wins, then the operator override;
          // the executor falls back to package.json lint/typecheck/test.
          postWriteVerify: {
            enabled: config.postWriteVerify,
            command: config.verifyCmd,
            commandFor: (task) => {
              const record = stores.tasks?.getTask(task.id) ?? null
              if (record === null || record.projectId === null) return null
              return stores.memory.getProject(record.projectId)?.verifyCmd ?? null
            },
            timeoutMs: config.verifyTimeoutMs,
          },
          // docs/25 C-3: the overlay itself comes from DSH_WFXM_TASK_COMPACT_*.
          taskCompaction: null,
        })
        if (taskFallbackModel !== null) {
          log('task:fallback', `${config.modelProvider ?? 'default'}/${config.modelName ?? 'default'} -> ${taskFallbackModel.provider}/${taskFallbackModel.model}`)
        }
        // Slice CH (O1): project default comes from ⑥'s public API at the
        // composition root; the executor never reads another module's table.
        const defaultExpert = process.env.DSH_WFXM_DEFAULT_EXPERT ?? 'dsh'
        const executor = createExpertExecutor({
          adapters: [{ name: 'dsh', execute: dshExecutor }],
          defaultExpert,
          projectExpert: (projectId) => {
            const project = stores.memory.getProject(projectId)
            return project?.defaultExpert ?? null
          },
          telemetry,
        })
        log('expert', { default: defaultExpert, adapters: ['dsh'] })
        const systemd = createSystemdAdapter({ runner: spawnRunner })
        // Slice AZ (AR37): the policy version in force at boot. Wake
        // re-verification rejects grants issued under a different version.
        const policyVersion = loadPolicy()?.version ?? null
        log('policy', { version: policyVersion })
        // H2: fail the service at boot on a malformed admission config rather
        // than silently running without a gate.
        const admission = createAdmission(parseAdmissionEnv(process.env))
        log('admission', {
          channels: process.env.DSH_WFXM_ADMISSION_CHANNELS ?? 'all',
          rate: process.env.DSH_WFXM_ADMISSION_RATE ?? 'off',
        })
        // Slice BD (J2): 每日摘要；配置非法在启动期就失败，不静默降级为“没开”。
        const mailDigest = parseDigestEnv(process.env, {
          statePath: join(dirname(config.dbPath), 'mail-digest-state.json'),
        })
        log('digest', mailDigest === null
          ? { at: 'off' }
          : { at: mailDigest.at, channel: mailDigest.channelId, chat: mailDigest.chatId ?? 'latest' })
        // Slice S: deterministic read-only checks for the front desk's quick answers.
        const quickLogWindowMinutes = readInspectionConfig(process.env).thresholds.logWindowMinutes
        // Slice BP (J4): 日程正本在本机库。读给前台/断言用同一个 store，
        // 并把库路径传给 worker，保证工具写入与这里读到的是同一份数据。
        process.env.DSH_WFXM_DB ??= config.dbPath
        calendarStore = createCalendarStore(config.dbPath)
        // Slice S-Q: 预算与账本同库；前台写预算、巡逻读超支，都走这一份 store。
        financeStore = createFinanceStore(config.dbPath)
        // Slice S-U: 健康汇总与生活清单的只读端口共用这两个 store（迁移在包内）。
        healthStore = createHealthStore(config.dbPath)
        homeStore = createHomeStore(config.dbPath)
        // Slice S-X: 邮件规则同库；前台登记、巡逻读命中，都走这一份 store。
        mailRuleStore = createMailRuleStore(config.dbPath)
        // docs/25 I-5c: a capability card is decided by the same `approvals`
        // store, but its effect is an install, not a task resume. Best-effort:
        // the approval is already recorded when this runs.
        const capabilityApprovalEffect = (record, decision, actorId) => {
          const proposalId = record.impact?.proposalId
          if (typeof proposalId !== 'string' || proposalId === '') return
          let result
          try {
            result = applyCapabilityApprovalDecision(stores.memory, {
              proposalId,
              decision,
              actor: actorId,
              root: repoRoot,
              policy: currentCapabilityPolicy(),
            })
          } catch (error) {
            log('capability-approval:warn', `apply failed: ${error instanceof Error ? error.message : String(error)}`)
            return
          }
          log('capability-approval', { proposalId, code: result.code, message: result.message })
          const threadId = record.impact?.threadId
          if (typeof threadId !== 'string' || threadId === '' || host === null) return
          try {
            host.stores.gateway.enqueueOutbox({
              topic: 'say',
              threadId,
              payload: { text: result.message },
            })
          } catch (error) {
            log('capability-approval:warn', `reply failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        host = createWfxmHost({
          dbPath: config.dbPath,
          executor,
          telemetry,
          transport: forwardedTransport,
          presentation: config.presentation,
          duplicateWindowMs: config.duplicateWindowSeconds * 1000,
          // Slice AS: 任务存活时，确定性 desk 命令（取消/列出提醒等）不进任务槽，
          // 否则会被当成补充指令并重启任务（2026-12-17 真机 L31）。
          deskCommandCheck: (text) => matchDeskAction(text, new Date()) !== null,
          snapshot: snapshotPort,
          project: projectPort,
          rollback: createPreimageRollbackPort(stores.snapshot),
          approvals: stores.approvals,
          approvalEffect: capabilityApprovalEffect,
          grants: stores.grants,
          policyVersion,
          admission,
          mailDigest,
          reminders: stores.reminders,
          // Slice S-R：条件提醒「那时在开会就顺延」在宿主点火时判定。
          // 同一份日历正本（上面已初始化），只看该时刻是否落在一个日程里。
          calendarBusyAt: (ms) => calendarStore.listEvents({ startMs: ms, endMs: ms + 1 }).length > 0,
          // Slice S-AJ：天气条件提醒到点判定。只查三天（今天/明天/后天），
          // 查询失败由宿主降级成普通提醒（不因为查不到天气就丢一条提醒）。
          weatherLookup: async (location) => {
            const forecast = await weatherForecast({ location, days: 3 })
            return forecast.days
          },
          changes: stores.changes,
          // P2-2: `/eval` 落库；`/eval run l2` 只有开发机设置了 AGENT_EVAL_ROOT 才可用。
          eval: {
            store: stores.eval,
            // P7-2: nightly 把快照写到数据目录（release 只读）；有就优先读它。
            snapshotPath: join(config.dataDir, 'eval', 'latest.json'),
            runner: createL2Runner({
              root: process.env.AGENT_EVAL_ROOT ?? null,
              timeoutMs: 600_000,
              // L2 报告落 dsh 数据目录，避免污染两个 consumer 共用的 agent-eval checkout。
              reportDir: join(config.dataDir, 'eval', 'runs'),
              // P2-5: 有生产脱敏轨迹时，L2 门禁跑真实轨迹而不是内置种子。
              trajectoryDir: join(fileURLToPath(new URL('..', import.meta.url)), 'eval', 'trajectory'),
            }),
            // P2-3: 候选不写 release（运行时只读），统一落数据目录。
            promoter: createCandidatePromoter({
              root: process.env.AGENT_EVAL_ROOT ?? null,
              candidatesDir: join(config.dataDir, 'eval', 'candidates'),
            }),
            // P7-1: 失败任务的脱敏轨迹也落同一候选目录，相对数据目录记路径。
            fromTask: {
              candidatesDir: join(config.dataDir, 'eval', 'candidates'),
              root: config.dataDir,
            },
          },
          // Startup recovery restores a `dir:` workspace snapshot before the
          // worker may re-queue anything (Slice AV).
          restoreWorkspace: (snapshotId) => {
            const snapshot = stores.snapshot.getSnapshot(snapshotId)
            if (snapshot === null) throw new Error(`snapshot ${snapshotId} not found`)
            restoreWorkspace({ root: config.workdir, locator: snapshot.locator })
          },
          // H4: same file governance treats as its kill switch; the file (not
          // memory) is the source of truth so a restart keeps the stop state.
          // Never inside the release: releases are immutable and owned by the
          // deploy user, while the service runs as dshwfxm.
          haltFile: process.env.DSH_WFXM_HALT_FILE
            ?? join(process.env.DSH_WFXM_DATA_DIR ?? fileURLToPath(new URL('..', import.meta.url)), 'KILL'),
          worker: {
            // T-D10: 常驻 worker 数（1..8，默认 1）；>1 时保留 1 个槽给 human 任务。
            count: (() => {
              const raw = Number(process.env.DSH_WFXM_WORKERS ?? 1)
              return Number.isInteger(raw) && raw >= 1 ? Math.min(8, raw) : 1
            })(),
            resourceLocks: config.resourceLocks,
            // Slice CC (M8): 0 disables the daily gate.
            dailyTokenBudget: config.dailyTokenBudget,
            verify: {
              cwd: config.workdir,
              // R3 服务起停模板断言 `service_active` 的只读探针。适配器只认
              // 托管前缀；非托管 unit / 探测失败一律 'unknown' → 断言 skipped
              // → 完成被拒（fail-closed，不把探测不到当成健康）。
              serviceStatus: async (unit) => {
                try {
                  const status = await systemd.status(unit)
                  return status.activeState === 'active' ? 'active' : 'inactive'
                } catch {
                  return 'unknown'
                }
              },
              // `unit_restarted` 的只读探针：拿 ActiveEnterTimestamp 与任务 startedAt 比，
              // 没有它「重启失败但服务本来就在跑」也会被判 pass（2026-11-13 实测）。
              unitState: async (unit) => {
                try {
                  const status = await systemd.status(unit)
                  return {
                    activeState: status.activeState === 'active' ? 'active' : 'inactive',
                    activeEnteredAtMs: systemdStampMs(status.activeEnterTimestamp),
                  }
                } catch {
                  return { activeState: 'unknown', activeEnteredAtMs: null }
                }
              },
              // 邮件夹只读探针（Slice BM/BO）：只 SELECT 取 EXISTS 计数，
              // 不读正文、不移动。邮箱未配置或 IMAP 失败返回 null →
              // 断言 skipped → 完成被拒（fail-closed）。
              mailFolderCount: async (folder, purpose) => {
                const account = readMailAccount()
                if (!account.ok) return null
                const role = purpose === 'sent' ? 'sent' : purpose === 'drafted' ? 'drafted' : 'archive'
                const target = folder ?? (role === 'sent'
                  ? readSentFolder()
                  : role === 'drafted' ? readDraftFolder() : readArchiveFolder())
                try {
                  const result = await countMailFolder({ folder: target, role }, { account: account.account })
                  return { folder: result.folder, count: result.count }
                } catch {
                  return null
                }
              },
              // 本地日程只读计数（Slice BP）：读不到 → null（断言 skipped，
              // 完成被拒，绝不把读不到当成通过）。
              calendarEventCount: (windowDays) => {
                try {
                  return countCalendarEvents({ store: calendarStore, windowDays })
                } catch {
                  return null
                }
              },
              // IM 发送台账只读计数（Slice S-AX）：`im_send` 成功后逐行写
              // `<dataDir>/im-sends.jsonl`，这里只数本任务的行；文件读不了 →
              // null（skipped，完成被拒），没有行 → 0（`im_sent` fail）。
              imSentCount: (taskId) => {
                try {
                  return countImSends({ path: imLedgerPath(), taskId })
                } catch {
                  return null
                }
              },
            },
          },
          foregroundFactory: ({ tasks, cancelRunning }) => {
            if (config.foreground === 'rule') return createRuleForeground({ tasks })
            // Slice BV: the resident runtime may mount the task tools. Only the
            // sdk path supports it; headless stays the tool-less escape hatch.
            // Slice BW: `say` shares the front-desk session; without the task
            // tools flag the write surface stays off (no half-enabled tools).
            const surfaces = frontdeskSurfaces(config)
            const frontdeskTools = surfaces.tools
            const frontdeskWriteTools = surfaces.write
            // docs/25 H-5: media tools share the front-desk gate; without the
            // resident tool surface they stay off even if the bundle is mounted.
            const frontdeskMediaTools = config.frontdeskMediaTools && frontdeskTools
            const sdkOptions = {
              // Slice S-AE: the SDK client's own default is deepseek-official,
              // so the resident front desk only leaves that route when the
              // model role from wfxm.yaml is passed on the handshake.
              ...config.modelProvider === null ? {} : { provider: config.modelProvider },
              ...config.modelName === null ? {} : { model: config.modelName },
              env: {
                // Slice CB (P0-2): the front desk no longer creates tasks; that
                // goes through the submit port. The model only reads status, and
                // may control/roll back this thread's task when write tools are on.
                // Slice CB (P0-3): no `say` — replies take the single `reply` path.
                DSH_WFXM_TASK_TOOL_ONLY: frontdeskTools
                  ? frontdeskWriteTools
                    ? 'task_status,task_control,task_rollback'
                    : 'task_status'
                  : 'none',
                ...frontdeskTools ? { DSH_WFXM_TASK_TOOL_MAX_RISK: 'R1' } : {},
                ...frontdeskWriteTools ? { DSH_WFXM_TASK_TOOL_TURN_GUARD: '1' } : {},
                DSH_WFXM_GATEWAY_TOOL_ONLY: 'none',
                DSH_WFXM_MEDIA_MODE: 'outbox',
                DSH_WFXM_MEDIA_DIR: config.mediaDir,
                DSH_WFXM_MEDIA_DAILY_UNITS: String(config.mediaDailyUnits),
                DSH_WFXM_MEDIA_READ_ROOTS: [config.attachmentDir, config.mediaDir].join(':'),
                DSH_WFXM_MEDIA_TOOL_ONLY: frontdeskMediaTools
                  ? 'image_understand,image_generate'
                  : 'none',
              },
            }
            const primaryRunner = createDecisionRunner({
              kind: config.decideRunner,
              timeoutMs: config.decideTimeoutMs,
              logger: { warn: (message) => log('front:warn', message) },
              // The bundle may stay mounted after a rollback: `none` keeps the
              // tool surface empty even then, so the flag alone reverts behavior.
              sdk: sdkOptions,
            })
            // docs/25 B-6: quota degradation only switches the front desk; the
            // task executor keeps its explicit failure/receipt path.
            const runner = config.fallbackModelProvider !== null && config.fallbackModelName !== null
              ? createFallbackDecisionRunner(
                  primaryRunner,
                  createDecisionRunner({
                    kind: 'sdk',
                    timeoutMs: config.decideTimeoutMs,
                    logger: { warn: (message) => log('front:fallback:warn', message) },
                    sdk: {
                      ...sdkOptions,
                      provider: config.fallbackModelProvider,
                      model: config.fallbackModelName,
                    },
                  }),
                  { logger: { warn: (message) => log('front:warn', message) } },
                )
              : primaryRunner
            if (config.fallbackModelProvider !== null && config.fallbackModelName !== null) {
              log('front:fallback', `${config.modelProvider ?? 'default'}/${config.modelName ?? 'default'} -> ${config.fallbackModelProvider}/${config.fallbackModelName}`)
            }
            if (frontdeskTools) {
              log(
                'front:tools',
                frontdeskWriteTools
                  ? 'task_status / task_control / task_rollback enabled'
                  : 'task_status enabled',
              )
            }
            if (frontdeskWriteTools) {
              log('front:write-tools', 'task_control / task_rollback enabled (turn ticket)')
            }
            if (frontdeskMediaTools) {
              log('front:media', 'image_understand / image_generate enabled (outbox delivery)')
            }
            // Slice S-U: 只读查询层。白名单为空 = 这个部署不教 `query`
            // （`DSH_WFXM_FRONTDESK_QUERY=0`），端口也就不必构造。
            const queryTools = config.frontdeskQuery ? [...FRONT_DESK_QUERY_TOOLS] : []
            if (queryTools.length > 0) {
              log('front:query', `read-only query tools enabled: ${queryTools.join(' / ')}`)
            } else {
              log('front:query', 'disabled (DSH_WFXM_FRONTDESK_QUERY=off)')
            }
            decideRunner = runner
            void runner
              .warm()
              .then(() => log('front:warm', config.decideRunner))
              .catch((error) => log('front:warn', `warm failed: ${error instanceof Error ? error.message : String(error)}`))
            // Slice BN (J2): 邮件待办提取。取数与正文读取都在这里完成，
            // 只在用户明确要求时跑一次独立的 headless 会话；不建任务、不写邮箱。
            const mailAccount = readMailAccount()
            let mailTodos = null
            if (!mailAccount.ok) {
              log('mail:todos', 'disabled (mail not configured)')
            } else {
              const todoRunnerRef = createDecisionRunner({
                kind: 'headless',
                timeoutMs: config.decideTimeoutMs,
                logger: { warn: (message) => log('mail:todos:warn', message) },
              })
              todoRunner = todoRunnerRef
              mailTodos = async ({ hours }) => {
                const now = new Date()
                const since = new Date(now.getTime() - hours * 3_600_000).toISOString().slice(0, 10)
                const search = await searchMail({ since, limit: 50 }, { account: mailAccount.account })
                const digest = buildMailDigest(search, { now, request: { hours, limit: 50 } })
                // 待办提取不依赖确定性分组：模型负责判断，这里只排除自动发件人，
                // 再按时间倒序取前 6 封（否则「回复/处理」关键词没命中的真待办会被漏掉）。
                const picks = [...digest.groups.reply, ...digest.groups.action, ...digest.groups.fyi]
                  .filter((message) => !isAutomatedSender(message.from))
                  .sort((left, right) => Date.parse(right.date) - Date.parse(left.date))
                  .slice(0, 6)
                const sources = []
                for (const message of picks) {
                  try {
                    const body = await readMail(
                      { uid: message.uid, maxChars: 1_500 },
                      { account: mailAccount.account },
                    )
                    sources.push({
                      uid: message.uid,
                      from: message.from,
                      subject: message.subject,
                      date: message.date,
                      text: body.text,
                    })
                  } catch (error) {
                    log('mail:todos:warn', `read uid=${message.uid} failed: ${error instanceof Error ? error.message : String(error)}`)
                  }
                }
                if (sources.length === 0) {
                  return renderMailTodos([], { windowHours: hours, scanned: digest.total })
                }
                const raw = await todoRunnerRef(buildTodoExtractionPrompt({ windowHours: hours, sources }))
                const items = parseMailTodos(raw)
                if (items === null) throw new Error('todo extraction output was not a valid list')
                log('mail:todos', `ok (${sources.length} mails, ${items.length} todos)`)
                return renderMailTodos(items, { windowHours: hours, scanned: digest.total })
              }
              log('mail:todos', 'enabled (headless)')
            }
            return createOrchestratorForeground({
              tasks,
              decide: runner,
              toolsEnabled: frontdeskTools,
              writeToolsEnabled: frontdeskWriteTools,
              mediaToolsEnabled: frontdeskMediaTools,
              // Slice CB (P0-2) / S-D: every task write goes through this port.
              // `onCancel` 必须接上：只改状态不中止子进程，「停掉」就只是看起来停了，
              // 而且单 worker 会被旧子进程占着，后续任务一直排队。
              taskPort: createFrontDeskTaskPort(tasks, { onCancel: cancelRunning }),
              ...(mailTodos === null ? {} : { mailTodos }),
              // Slice BP (J4): 「看看日程」直接读本机日程库，不跑模型、不建任务。
              calendarView: ({ days }) => renderCalendarView(viewCalendar({ days }, { store: calendarStore })),
              probe: createResourceProbe({ runner: spawnRunner }),
              checks: {
                unitStatus: async (unit) => {
                  try {
                    return (await systemd.status(unit)).activeState
                  } catch {
                    return null
                  }
                },
                listeningPorts: () => probeListeningPorts(spawnRunner),
                logErrors: (minutes) => probeLogErrors(spawnRunner, minutes ?? quickLogWindowMinutes),
              },
              // Slice AT (J5): 前台只能写提醒表，不执行任何外部动作。
              reminders: createReminderPort(stores.reminders),
              // Slice BY (J5): 待办同样只写本模块的表，不建任务。
              todos: createTodoPort(stores.todos),
              // J11: 到期事项（账单/订阅/证件/续费）只写本地表，到期前由巡逻另发提醒。
              expiry: createExpiryPort(stores.reminders),
              // J8: 网页监控订阅只写本地表，抓取/对比/变化通知由宿主巡逻完成。
              watch: createWatchPort(stores.reminders),
              // Slice S-Q: 预算只写本地 `finance_budgets`，超支由巡逻另发提醒。
              budgets: createBudgetPort(financeStore),
              // Slice S-V: 喝水在前台直接落一条健康记录（R1 本地写，不建任务）。
              health: createHealthWaterPort(healthStore),
              // Slice S-X: 邮件规则只写本地两表；「确认」才用待办 store 建一条
              // `priority: 1`（高）的待办，忽略只标记。
              memoryProposals: createMemoryProposalPort({
                store: stores.memory,
                provider: memoryProvider,
                probe: createPathProbe(),
              }),
              memoryExplicitCapture: createMemoryExplicitCapturePort({
                store: stores.memory,
                provider: memoryProvider,
              }),
              mailRules: {
                create(input) {
                  const rule = mailRuleStore.createRule(input)
                  return { ruleId: rule.id, keyword: rule.keyword, priority: rule.priority }
                },
                resolve({ hitId, decision, threadId, ownerId }) {
                  const hit = mailRuleStore.getHit(hitId)
                  if (hit === null || hit.status !== 'pending') {
                    throw new Error(`mail rule hit ${hitId} is ${hit === null ? 'missing' : hit.status}`)
                  }
                  if (decision === 'ignore') {
                    mailRuleStore.resolveHit(hitId, 'ignored')
                    return { hitId, subject: hit.subject }
                  }
                  // 先建待办再标记：建失败时命中仍是 pending，owner 可以重发同一条确认。
                  const todo = stores.todos.create({
                    ownerId,
                    threadId,
                    text: `处理邮件：${hit.subject}`,
                    priority: 1,
                  })
                  mailRuleStore.resolveHit(hitId, 'confirmed')
                  log('mail:rules', `confirmed ${hitId} (todo=${todo.id})`)
                  return { hitId, subject: hit.subject, todoId: todo.id }
                },
              },
              // Slice S-U: 单跳只读查询；端口缺失时前台回「这项查询需要 X 能力，
              // 现在还没接上」，不建任务、不审批、不编数据。
              ...queryTools.length === 0
                ? {}
                : {
                    queries: createFrontDeskQueries({
                      calendarStore,
                      financeStore,
                      healthStore,
                      homeStore,
                      now: () => new Date(),
                    }),
                  },
              queryTools,
              // Slice S-E / S-BR (docs/23 §5.3): 记忆只读注入 —— 每轮检索一次，
              // 带来源与日期；管家只拿到 ⑥ 的只读端口，写入属任务层 memory_write。
              // docs/35 M2: delegate to the active MemoryProvider so agent-rag
              // recall reaches the desk; local stays synchronous SQLite.
              memory: wrapMemoryReadPortWithLedger(
                memoryProvider.name === 'agent-rag'
                  ? createProviderMemoryReadPort(memoryProvider, { sessionStore: stores.memory })
                  : createMemoryReadPort(stores.memory),
                { persistTurnLedger: stores.memory },
              ),
              logger: { warn: (message) => log('front:warn', message) },
              // Slice S-BQ (docs/25 E-2): 每轮模型决策的注入体积落
              // `frontdesk_context`，`usage-report` 据此做「节省 vs 注入」对账。
              // `stores` 里没有 gateway（网关 store 归宿主所有），拿 `stores.gateway`
              // 会每轮抛 "reading 'recordFrontDeskContext'"，注入体积一行都不落。
              recordContext: (record) => {
                try {
                  host.stores.gateway.recordFrontDeskContext({
                    triggerId: record.turnId,
                    promptVersion: record.promptVersion,
                    totalChars: record.chars.total,
                    chars: record.chars,
                    trimmed: record.trimmed,
                  })
                } catch (error) {
                  log('front:context:warn', error instanceof Error ? error.message : String(error))
                }
              },
            })
          },
          pumpIntervalMs: config.pumpIntervalMs,
          // Slice AS (A4): receipts over `spillChars` become Markdown files in
          // `outbox-files/`; 0 disables spilling.
          spill: config.spillChars === 0
            ? null
            : { dir: config.outboxFilesDir, thresholdChars: config.spillChars },
          // docs/29 P1: redacted evidence bundles for user-reported failures.
          incidents: { dir: join(config.dataDir, 'incidents') },
          // docs/25 D-1: opt-in transcript index; best-effort inside the host.
          sessionIndex: process.env.DSH_WFXM_SESSION_INDEX === '1' && stores?.memory != null
            ? { indexTurn: (turn) => indexSessionTurn(stores.memory, turn) }
            : null,
          // docs/35 M3: tiered auto-capture (direct for explicit/correction, proposal for implicit).
          // Follows the active provider: agent-rag preferences write through
          // memoryProvider; proposals stay local, matching mem_propose.
          // Natural speech fallback runs asynchronously on the resident decision
          // runner. Each extract gets a unique sessionKey (F29) so concurrent
          // turns never collide on a shared write handle.
          memoryCapture: process.env.DSH_WFXM_MEMORY_AUTO_CAPTURE !== '0' && stores?.memory != null
            ? {
                captureTurn: (turn) => {
                  const llmExtract = decideRunner !== null && process.env.DSH_WFXM_MEMORY_LLM_EXTRACT !== '0'
                    ? (prompt) => decideRunner(prompt, `mem-extract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
                    : null
                  void captureMemoryFromTurn(stores.memory, turn, memoryProvider, { llmExtract })
                    .catch((error) => log('host:warn', `memory auto-capture failed: ${error instanceof Error ? error.message : String(error)}`))
                },
              }
            : null,
          // Slice R: time-only progress notices; `progress: null` disables them.
          progress: config.taskProgress
            ? {
                milestonesMs: config.taskMilestonesMin.map((minute) => minute * 60_000),
                stallMs: config.taskStallMinutes === 0 ? null : config.taskStallMinutes * 60_000,
                pauseOnStall: config.watchdogPause,
              }
            : null,
          logger: {
            warn: (message) => log('host:warn', message),
            // Slice Q: an exhausted outbox row is an error, not a quiet drop.
            error: (message) => log('host:error', message),
          },
        })
        stores.tasks = host.stores.tasks
        log('modules', {
          foreground: config.foreground,
          runner: config.foreground === 'rule' ? null : config.decideRunner,
          reminders: 'on',
          todos: 'on',
          changes: 'on',
          eval: process.env.AGENT_EVAL_ROOT === undefined ? 'read-only' : 'l2-enabled',
          spill: config.spillChars === 0 ? 'off' : config.spillChars,
          progress: config.taskProgress
            ? {
                milestonesMin: config.taskMilestonesMin,
                stallMin: config.taskStallMinutes,
                pauseOnStall: config.watchdogPause,
              }
            : 'off',
        })
      },
    },
    {
      id: 4,
      name: 'profile',
      run() {
        // The front desk's zero-tool guarantee is the overlay's job (AR25 / #11);
        // a rule foreground has no model tools either, so both paths check it.
        assertZeroToolAsset(
          fileURLToPath(new URL('../plugins/orchestrator/assets/frontdesk.sdk.patch.yml', import.meta.url)),
        )
        // docs/23 §5.2：任务子进程的装配也在这里核对。dsh 静默跳过整包时，
        // 插件自己的三件套自检不会运行，只有宿主侧清单能发现"工具消失"。
        const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
        const taskBundles = assertTaskProfileBundles(dshHome)
        log('profile', {
          zeroTools: 'verified',
          taskProfile: taskBundles === 0 ? 'not initialized (skipped)' : `${taskBundles} bundles`,
        })
      },
    },
    {
      id: 5,
      name: 'ports',
      run() {
        const dsh = resolveExecutable(config.dshBin)
        if (dsh === null) throw new Error(`dsh binary not executable: ${config.dshBin} (set DSH_WFXM_DSH_BIN)`)
        try {
          accessSync(config.workdir, constants.W_OK)
          accessSync(config.snapshotDir, constants.W_OK)
          accessSync(config.attachmentDir, constants.W_OK)
          accessSync(config.outboxFilesDir, constants.W_OK)
          accessSync(config.mediaDir, constants.W_OK)
        } catch (error) {
          throw new Error(`data directories not writable: ${error instanceof Error ? error.message : String(error)}`)
        }
        for (const [key, path] of [
          ['DSH_WFXM_FEISHU_CONFIG', config.feishuConfigPath],
          ['DSH_WFXM_CREDENTIALS', config.credentialsPath],
        ]) {
          if (path !== null && !existsSync(path)) throw new Error(`${key} not found: ${path}`)
        }
        log('ports', { dsh, workdir: config.workdir, channel: config.channel })
      },
    },
    {
      id: 6,
      name: 'recovery',
      async run() {
        // Slice AV: 先还原上一条进程遗留的半应用工作区，再让 ⑤ 重排任务——
        // 反过来的话，重试会踩在尚未回滚的改动上（docs/11 §5.4）。
        const settled = await host.recoverChanges()
        log('recovery:changes', settled)
        log('halt', { halted: host.isHalted() })
        const recovered = host.worker.recover()
        log('recovery', { requeued: recovered.requeued.length, failed: recovered.failed.length })
      },
    },
    {
      id: 7,
      name: 'channel',
      async run() {
        if (config.channel === 'loopback') {
          // Drills / --check only: no inbound, so startup can be exercised end to
          // end (steps 7-8 included) without a second Feishu long connection.
          channel = { start: async () => {}, stop: async () => {} }
          transport = {
            async send(item) {
              seq += 1
              return { externalMsgId: `loop-${item.id}-${seq}` }
            },
          }
          await channel.start()
          log('channel', 'loopback (no inbound)')
          return
        }
        const credentials = loadFeishuCredentials({
          ...config.feishuConfigPath === null ? {} : { configPath: config.feishuConfigPath },
          ...config.feishuAppId === null ? {} : { appId: config.feishuAppId },
          ...config.credentialsPath === null ? {} : { credentialsPath: config.credentialsPath },
        })
        const client = await createLarkClient({
          appId: credentials.appId,
          appSecret: credentials.appSecret,
          ...credentials.domain === null ? {} : { domain: credentials.domain },
        })
        // Slice BI (A8): voice transcription is optional; without ASR config the
        // channel keeps its explicit "转写未启用" note.
        const transcriber = config.asr === null ? null : createOpenAiTranscriber(config.asr)
        log('asr', transcriber === null
          ? 'disabled'
          : { model: config.asr.model, baseUrl: config.asr.baseUrl })
        transport = createFeishuTransport({
          client,
          patchDelayMs: 8000,
          resolveChatId: (threadId) => host?.stores.gateway.getThread(threadId)?.chatId ?? null,
          // S-BT: 群聊回复引用 owner 最近一条被接收的消息，并在正文前 @ 他们；
          // 单聊或渠道没给 `chat_type` 时返回 null，按普通消息发。
          resolveGroupReply: (threadId) => {
            const gatewayStore = host?.stores.gateway
            if (gatewayStore === undefined) return null
            const thread = gatewayStore.getThread(threadId)
            if (thread === null || thread.chatType === null || thread.chatType === 'p2p') return null
            const owner = gatewayStore.listActors().find((actor) => actor.kind === 'owner') ?? null
            const binding = owner === null
              ? null
              : gatewayStore.listBindings().find((row) => row.actorId === owner.id) ?? null
            return {
              quoteMsgId: gatewayStore.lastInboundExternalMsgId(threadId),
              ownerOpenId: binding?.externalUserId ?? null,
            }
          },
          logger: {
            info: (message, meta) => log('transport', meta === undefined ? message : { message, ...meta }),
            warn: (message, meta) => log('transport:warn', meta === undefined ? message : { message, ...meta }),
            error: (message, meta) => log('transport:error', meta === undefined ? message : { message, ...meta }),
          },
        })
        channel = createFeishuChannel({
          appId: credentials.appId,
          appSecret: credentials.appSecret,
          ...credentials.domain === null ? {} : { domain: credentials.domain },
          // S-BS: 群聊只在 @ 机器人 且发送者是 owner 时放行；判断 @ 需要 bot 的 open_id。
          botOpenId: credentials.botOpenId,
          onMessage,
          onCardAction,
          // Slice AS (A8): images/files/voice land under the data directory and
          // their paths are appended to the message text.
          attachments: {
            // docs/25 H-2: swept by `scripts/attachments.mjs sweep --apply`.
            dir: config.attachmentDir,
            resource: client.im.v1.messageResource,
            ...(transcriber === null ? {} : { transcribe: transcriber }),
          },
          logger: {
            info: (message, meta) => log('channel', meta === undefined ? message : { message, ...meta }),
            warn: (message, meta) => log('channel:warn', meta === undefined ? message : { message, ...meta }),
            error: (message, meta) => log('channel:error', meta === undefined ? message : { message, ...meta }),
          },
        })
        // Fresh install: print a one-time code instead of silently rejecting the
        // first stranger (docs/14 §四). The code is not logged after pairing.
        if (host.stores.gateway.listBindings().length === 0) {
          const actor = host.stores.gateway.listActors().find((item) => item.kind === 'owner')
            ?? host.stores.gateway.createActor({ kind: 'owner', displayName: 'owner' })
          const minted = host.stores.gateway.mintPairingCode({
            actorId: actor.id,
            channelId: credentials.appId,
          })
          log('pairing', { hint: `在飞书给机器人发：/bind ${minted.code}`, expiresAt: minted.expiresAt })
        }
        await channel.start()
        log('channel', { appId: credentials.appId })
      },
    },
    {
      id: 8,
      name: 'readiness',
      run() {
        writeReadiness(config.readinessPath, {
          pid: process.pid,
          channel: config.channel,
          foreground: config.foreground,
          dbPath: config.dbPath,
          pairingRequired: config.channel === 'feishu'
            && host.stores.gateway.listBindings().length === 0,
        })
        log('readiness', config.readinessPath)
      },
    },
  ]

  try {
    await runStartup(plan, { logger: log, total: 8 })
  } catch (error) {
    await shutdown(EXIT_STARTUP_FAILED, error)
    return
  }

  if (checkOnly) {
    await shutdown(0, '--check passed')
    return
  }

  host.start()
  startPatrol()
  startCalendarReminders()
  startBudgetReminders()
  startExpiryReminders()
  startWatchPatrol()
  startMailRulePatrol()
  startCapabilityApprovalScan()
  log('ready', { pid: process.pid, channel: config.channel })

  /**
   * docs/25 I-5c: pending install proposals with a task thread become R2
   * approval cards. Proposals without `taskId` keep the CLI-only path.
   */
  function startCapabilityApprovalScan() {
    const seen = new Set()
    const scan = () => {
      if (stopping || host === null) return
      let proposals = []
      try {
        proposals = stores.memory.listCapabilityProposals({ status: 'pending', limit: 500 })
      } catch (error) {
        log('capability-approval:warn', `scan failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      for (const proposal of proposals) {
        if (proposal.approvalId !== null || proposal.taskId === null) continue
        if (seen.has(proposal.id)) continue
        const task = host.stores.tasks.getTask(proposal.taskId)
        if (task === null) continue
        const thread = host.stores.gateway.getThread(task.threadId)
        if (thread === null) continue
        try {
          const approval = host.requestApproval({
            level: 'R2',
            summary: `安装能力：${proposal.type} ${proposal.name}`,
            impact: {
              proposalId: proposal.id,
              type: proposal.type,
              name: proposal.name,
              checksum: proposal.checksum,
              sourceRef: proposal.sourceRef,
              threadId: task.threadId,
            },
            threadId: task.threadId,
            chatId: thread.chatId,
            channelId: thread.channelId,
            correlationId: `capability:${proposal.id}`,
          })
          stores.memory.setCapabilityProposalApproval(proposal.id, approval.approvalId)
          seen.add(proposal.id)
          log('capability-approval', { proposalId: proposal.id, approvalId: approval.approvalId })
        } catch (error) {
          log('capability-approval:warn', `proposal ${proposal.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    capabilityApprovalTimer = setInterval(scan, CAPABILITY_APPROVAL_SCAN_MS)
    capabilityApprovalTimer.unref?.()
  }

  /**
   * Slice BQ: 会前提醒。独立于巡检 patrol，按分钟级扫描本机日程；
   * `DSH_WFXM_CALENDAR_REMINDER_MINUTES=0` 可关闭。
   */
  function startCalendarReminders() {
    const leadMinutes = Number(process.env.DSH_WFXM_CALENDAR_REMINDER_MINUTES ?? 10)
    const intervalSeconds = Number(process.env.DSH_WFXM_CALENDAR_REMINDER_INTERVAL_SECONDS ?? 60)
    if (!Number.isFinite(leadMinutes) || leadMinutes <= 0) {
      log('calendar:reminder', 'disabled (DSH_WFXM_CALENDAR_REMINDER_MINUTES=0)')
      return
    }
    const intervalMs = Number.isFinite(intervalSeconds) && intervalSeconds > 0
      ? intervalSeconds * 1000
      : 60_000
    try {
      calendarReminder = createCalendarReminderPatrol({
        store: calendarStore,
        gateway: host.stores.gateway,
        leadMinutes,
        intervalMs,
        logger: {
          info: (message) => log('calendar:reminder', message),
          warn: (message) => log('calendar:reminder:warn', message),
        },
      })
      calendarReminder.start()
      log('calendar:reminder', `enabled (lead=${leadMinutes}m, every=${intervalMs / 1000}s)`)
    } catch (error) {
      log('calendar:reminder:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Slice S-Q: 超支提醒。小时级扫描本地 `finance_budgets`，超支且还没提醒过的
   * 推一条（与账本同一库）；`DSH_WFXM_BUDGET_REMINDER_INTERVAL_SECONDS=0` 可关闭。
   */
  function startBudgetReminders() {
    const intervalSeconds = Number(process.env.DSH_WFXM_BUDGET_REMINDER_INTERVAL_SECONDS ?? 3600)
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
      log('budget:reminder', 'disabled (DSH_WFXM_BUDGET_REMINDER_INTERVAL_SECONDS=0)')
      return
    }
    const intervalMs = intervalSeconds * 1000
    try {
      budgetReminder = createBudgetReminderPatrol({
        store: financeStore,
        gateway: host.stores.gateway,
        intervalMs,
        logger: {
          info: (message) => log('budget:reminder', message),
          warn: (message) => log('budget:reminder:warn', message),
        },
      })
      budgetReminder.start()
      log('budget:reminder', `enabled (every=${intervalMs / 1000}s)`)
    } catch (error) {
      log('budget:reminder:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * J11: 到期事项巡检。小时级扫描 `expiry_items`，到期前 `leadDays` 天推一条；
   * `DSH_WFXM_EXPIRY_REMINDER_INTERVAL_SECONDS=0` 可关闭。
   */
  function startExpiryReminders() {
    const intervalSeconds = Number(process.env.DSH_WFXM_EXPIRY_REMINDER_INTERVAL_SECONDS ?? 3600)
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
      log('expiry:reminder', 'disabled (DSH_WFXM_EXPIRY_REMINDER_INTERVAL_SECONDS=0)')
      return
    }
    const intervalMs = intervalSeconds * 1000
    try {
      expiryReminder = createExpiryReminderPatrol({
        store: stores.reminders,
        gateway: host.stores.gateway,
        intervalMs,
        logger: {
          info: (message) => log('expiry:reminder', message),
          warn: (message) => log('expiry:reminder:warn', message),
        },
      })
      expiryReminder.start()
      log('expiry:reminder', `enabled (every=${intervalMs / 1000}s)`)
    } catch (error) {
      log('expiry:reminder:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * J8: 网页监控巡检。默认 5 分钟一轮，按订阅自身间隔抓取公开网页；
   * 首次只建基线，内容 hash 变化才经 outbox 通知。
   * `DSH_WFXM_WATCH_INTERVAL_SECONDS=0` 可关闭。
   */
  function startWatchPatrol() {
    const intervalSeconds = Number(process.env.DSH_WFXM_WATCH_INTERVAL_SECONDS ?? 300)
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
      log('watch:patrol', 'disabled (DSH_WFXM_WATCH_INTERVAL_SECONDS=0)')
      return
    }
    const intervalMs = intervalSeconds * 1000
    try {
      watchPatrol = createWatchPatrol({
        store: stores.reminders,
        gateway: host.stores.gateway,
        intervalMs,
        logger: {
          info: (message) => log('watch:patrol', message),
          warn: (message) => log('watch:patrol:warn', message),
        },
      })
      watchPatrol.start()
      log('watch:patrol', `enabled (every=${intervalMs / 1000}s)`)
    } catch (error) {
      log('watch:patrol:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Slice S-X: 邮件规则巡检。15 分钟一轮，只扫最近 24 小时、最多 10 封，
   * 逐封读正文（≤2000 字）做关键词匹配；命中只入队一条询问（带 hitId），
   * **不直接建待办**。`DSH_WFXM_MAIL_RULE_INTERVAL_SECONDS=0` 可关闭。
   */
  function startMailRulePatrol() {
    const intervalSeconds = Number(process.env.DSH_WFXM_MAIL_RULE_INTERVAL_SECONDS ?? 900)
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
      log('mail:rules', 'disabled (DSH_WFXM_MAIL_RULE_INTERVAL_SECONDS=0)')
      return
    }
    const account = readMailAccount()
    if (!account.ok) {
      log('mail:rules', 'disabled (mail not configured)')
      return
    }
    const intervalMs = intervalSeconds * 1000
    try {
      mailRulePatrol = createMailRulePatrol({
        store: mailRuleStore,
        gateway: host.stores.gateway,
        intervalMs,
        search: async ({ keyword, hours, limit }) => {
          const since = new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 10)
          const found = await searchMail({ since, limit }, { account: account.account })
          // 中文不靠 IMAP 服务端搜索：取回候选后本地读正文做大小写不敏感匹配。
          const needle = keyword.toLowerCase()
          const hits = []
          for (const message of found.messages.slice(0, limit)) {
            try {
              const body = await readMail(
                { uid: message.uid, maxChars: 2_000 },
                { account: account.account },
              )
              const haystack = `${body.subject}\n${body.text}`.toLowerCase()
              if (!haystack.includes(needle)) continue
              hits.push({
                uid: message.uid,
                subject: body.subject === '' ? message.subject : body.subject,
                from: body.from === '' ? message.from : body.from,
              })
            } catch (error) {
              log('mail:rules:warn', `read uid=${message.uid} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          return hits
        },
        logger: {
          info: (message) => log('mail:rules', message),
          warn: (message) => log('mail:rules:warn', message),
        },
      })
      mailRulePatrol.start()
      log('mail:rules', `enabled (every=${intervalMs / 1000}s)`)
    } catch (error) {
      log('mail:rules:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * G2/G3: the host ticks, svcops inspects, module ⑥ (outbox) delivers. Patrol
   * failures are logged and never block inbound serving; `--check` returns
   * before this point, so drills stay side-effect free.
   */
  function startPatrol() {
    const { config: patrolConfig, warnings } = readPatrolConfig(process.env)
    for (const warning of warnings) log('patrol:warn', warning)
    if (patrolConfig.intervalMinutes <= 0) {
      log('patrol', 'disabled (DSH_WFXM_PATROL_INTERVAL_MINUTES=0)')
      return
    }
    const inspection = readInspectionConfig(process.env)
    for (const warning of inspection.warnings) log('patrol:warn', warning)
    // P7-6：轨迹阈值（失败率/p95），建议与即时告警共用同一组判定。
    const { thresholds: traceThresholds, warnings: traceWarnings } = readTraceHealthConfig(process.env)
    for (const warning of traceWarnings) log('patrol:warn', warning)
    // Slice O: a dedicated headless runner keeps the summary turn away from the
    // resident front-desk session (no interleaving) and pays one cold start per
    // day at most. `foreground=rule` drills have no model, so they skip it.
    const semanticRunner = config.semanticDigest && config.foreground === 'orchestrator'
      ? createDecisionRunner({
          kind: 'headless',
          timeoutMs: config.decideTimeoutMs,
          logger: { warn: (message) => log('semantic:warn', message) },
        })
      : null
    log('semantic', semanticRunner === null
      ? (config.semanticDigest ? 'disabled (foreground=rule)' : 'disabled (DSH_WFXM_SEMANTIC_DIGEST)')
      : `enabled (headless, ${config.decideTimeoutMs}ms)`)

    // ①/⑤ own the data; this root only reads. `title` lets the weekly report
    // reuse the same counts without pretending to be a daily digest, and
    // `semantic:false` keeps the weekly message model-free (Slice P).
    const gatewayStore = host.stores.gateway
    const taskStore = host.stores.tasks

    // P7-6：轨迹指标（事件 + attempt）只在这一处读；失败返回 null，调用方静默跳过。
    const readTraceMetrics = (from, to) => {
      if (telemetry === null) return null
      try {
        const window = { from: from.toISOString(), to: to.toISOString(), limit: 5_000 }
        return computeTraceMetrics({
          events: telemetry.query(window).rows,
          attempts: telemetry.attemptsSince(window),
        })
      } catch (error) {
        log('patrol:warn', `trace metrics failed: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    }

    const buildConversationDigest = async ({ from, to, title, semantic }) => {
      const taskById = new Map(taskStore.listTasks().map((task) => [task.id, task]))
      const messages = gatewayStore.listInbox({
        since: from.toISOString(),
        until: to.toISOString(),
      })
      const links = taskStore.listTaskThreads()
      const digest = summarizeConversationDigest({
        threads: gatewayStore.listThreads().map((thread) => ({
          threadId: thread.id,
          chatId: thread.chatId,
          kind: thread.kind,
          topicId: thread.topicId,
        })),
        messages: messages.map((item) => ({
          threadId: item.threadId,
          chatId: item.chatId,
          kind: item.kind,
          status: item.status,
          receivedAt: item.receivedAt,
        })),
        tasks: links.flatMap((link) => {
          const task = taskById.get(link.taskId)
          return task === undefined
            ? []
            : [{
                taskId: task.id,
                threadId: link.threadId,
                createdAt: task.createdAt,
                intent: task.intent,
              }]
        }),
        window: { from, to, ...(title === undefined ? {} : { title }) },
      })
      if (digest === null) return null

      let text = digest.text
      if (!semantic || semanticRunner === null) return text

      // Assemble the same window for the model: ① texts are already
      // redacted by the owner (`inboundText`); ⑤ contributes intent/status/
      // receipt. Nothing here is logged except counts.
      const groups = new Map()
      const group = (key, at) => {
        let entry = groups.get(key)
        if (entry === undefined) {
          entry = { messages: [], tasks: [], taskIds: new Set(), lastAt: at }
          groups.set(key, entry)
        }
        return entry
      }
      for (const item of messages) {
        if (item.kind !== 'message') continue
        const key = item.threadId !== null
          ? `thread:${item.threadId}`
          : item.chatId !== null
            ? `chat:${item.chatId}`
            : null
        if (key === null) continue
        const body = inboundText(item.content)
        if (body === null) continue
        const entry = group(key, item.receivedAt)
        entry.messages.push({ at: item.receivedAt, text: body })
        if (item.receivedAt > entry.lastAt) entry.lastAt = item.receivedAt
      }
      for (const link of links) {
        const task = taskById.get(link.taskId)
        if (task === undefined) continue
        const created = Date.parse(task.createdAt)
        if (!(created >= from.getTime() && created <= to.getTime())) continue
        const entry = group(`thread:${link.threadId}`, task.createdAt)
        if (entry.taskIds.has(task.id)) continue
        entry.taskIds.add(task.id)
        const latest = taskStore.listReceipts(task.id).at(-1)
        entry.tasks.push({
          intent: redactedText(typeof task.intent === 'string' ? task.intent : ''),
          status: task.status,
          receipt: latest === undefined ? null : redactedText(latest.summary),
        })
      }
      const conversations = [...groups.values()]
        .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
        .slice(0, 5)
      const summary = await summarizeConversationSemantics(
        { window: { from, to }, conversations },
        { runner: semanticRunner },
      )
      log('semantic', summary === null
        ? 'summary unavailable; structured digest kept'
        : `summary ok (${conversations.length} conversations)`)
      if (summary === null) return text
      const [head, ...rest] = text.split('\n')
      text = [head, summary, ...rest].join('\n')
      return text
    }

    // Slice CC (M8): one line for today's spend; quiet when nothing was used
    // and no cap is configured. Tokens are input+output.
    const dayKey = (at) => {
      const month = String(at.getMonth() + 1).padStart(2, '0')
      const day = String(at.getDate()).padStart(2, '0')
      return `${at.getFullYear()}-${month}-${day}`
    }
    // Slice CD (G4): the fact health read in this cycle feeds suggestions.
    let lastFactReview = 0
    const budgetLine = (at) => {
      const usage = taskStore.dailyUsage(dayKey(at))
      const tokens = usage.inputTokens + usage.outputTokens
      if (tokens === 0 && config.taskTokenBudget === 0 && config.dailyTokenBudget === 0) return null
      const caps = [
        config.taskTokenBudget > 0 ? `单任务 ${config.taskTokenBudget}` : null,
        config.dailyTokenBudget > 0 ? `每日 ${config.dailyTokenBudget}` : null,
      ].filter((item) => item !== null)
      const cap = caps.length === 0 ? '' : `（上限 ${caps.join(' / ')}）`
      const cost = usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(2)}` : ''
      return `预算：今日 tokens ${tokens}${cap}${cost}`
    }

    // Slice BY (J5): 未完成待办并入任务日报（同一个每日闸），空清单不加段。
    // 待办按 owner 全局可见：取所有已配对 actor，没绑定时退回未配对作用域。
    const todoDigestLine = () => {
      try {
        const owners = new Set(gatewayStore.listBindings().map((binding) => binding.actorId))
        if (owners.size === 0) owners.add(null)
        const rows = []
        for (const ownerId of owners) rows.push(...stores.todos.listOpen(ownerId, 20))
        if (rows.length === 0) return null
        const lines = rows.slice(0, 3).map((item, index) => `${index + 1}. ${item.text}`)
        const more = rows.length > 3 ? `（共 ${rows.length} 条）` : ''
        return `待办：${rows.length} 条未完成${more}\n${lines.join('\n')}`
      } catch (error) {
        log('patrol:warn', `todo digest failed: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    }

    try {
      patrol = createInspectionPatrol({
        dbPath: config.dbPath,
        // Slice S-BJ：静默窗口水位落盘，重启后不把持续性告警再推一遍。
        alertStatePath: join(config.dataDir, 'patrol-alert-state.json'),
        config: patrolConfig,
        thresholds: inspection.thresholds,
        expectedPorts: inspection.expectedPorts,
        // Slice M: task digest shares the daily gate with the inspection digest
        // but goes out as its own message; ⑤ owns the data, this root only reads.
        taskDigest: ({ from, to }) => {
          const digest = summarizeTaskDigest(taskStore.listTasks(), { from, to })
          const parts = [digest?.text ?? null, todoDigestLine(), budgetLine(to)]
            .filter((part) => part !== null && part !== '')
          return parts.length === 0 ? null : parts.join('\n')
        },
        // Slice N/O: conversation digest reads ① threads/inbox and ⑤ task links.
        // The structured body never carries message text; Slice O adds one
        // model-written paragraph on top, and any failure keeps the body.
        conversationDigest: ({ from, to }) => buildConversationDigest({ from, to, semantic: true }),
        // Slice P: weekly body = ⑦ inspection section (built by the patrol) +
        // these ⑤/① sections. No model, no message bodies beyond the intent.
        weeklySections: async ({ from, to }) => {
          const tasks = summarizeTaskDigest(taskStore.listTasks(), {
            from,
            to,
            title: '任务（近 7 天）',
          })?.text ?? null
          const conversations = await buildConversationDigest({
            from,
            to,
            title: '会话（近 7 天）',
            semantic: false,
          })
          // P7-1: 窗口内失败且有轨迹、还没回流成候选的任务数。
          const productionBacklog = (() => {
            if (stores?.eval === undefined || stores?.eval === null || telemetry === null) return 0
            try {
              const fromMs = from.getTime()
              const toMs = to.getTime()
              const covered = new Set(stores.eval.listFindings({ limit: 500 })
                .filter((finding) => finding.suite === 'production')
                .map((finding) => finding.taskId))
              let count = 0
              for (const task of taskStore.listTasks()) {
                if (task.status !== 'failed' || covered.has(task.id)) continue
                const at = Date.parse(task.finishedAt ?? task.startedAt ?? task.createdAt)
                if (!Number.isFinite(at) || at < fromMs || at >= toMs) continue
                if (telemetry.query({ taskId: task.id, limit: 1 }).rows.length > 0) count += 1
              }
              return count
            } catch (error) {
              log('weekly:backlog:warn', error instanceof Error ? error.message : String(error))
              return 0
            }
          })()
          // P2-4: 周报带上 open findings；没有 run/finding 时该段自动省略。
          const evalSection = stores?.eval === undefined || stores?.eval === null
            ? null
            : formatEvalWeekly({
                runs: stores.eval.listRuns({ limit: 100 }),
                findings: stores.eval.listOpenFindings(20),
                from,
                to,
                productionBacklog,
                statusCounts: stores.eval.countFindingsByStatus(),
              })
          // P6-3: ⑦ 自己的轨迹指标（Top 错误码/阶段/时延/工具与执行失败率/可诊断率）。
          // 读取失败只丢这一段，不影响任务/会话/测评段。
          let traceSection = null
          try {
            const window = { from: from.toISOString(), to: to.toISOString(), limit: 5_000 }
            traceSection = telemetry === null
              ? null
              : formatTraceWeekly(computeTraceMetrics({
                  events: telemetry.query(window).rows,
                  attempts: telemetry.attemptsSince(window),
                }))
          } catch (error) {
            log('weekly:trace:warn', error instanceof Error ? error.message : String(error))
          }
          // §六 第 3 条：建议采纳率（按建议创建时间落在近 7 天窗口）。
          let suggestionSection = null
          try {
            suggestionSection = formatSuggestionWeekly(taskStore.countSuggestions({ from, to }))
          } catch (error) {
            log('weekly:suggestion:warn', error instanceof Error ? error.message : String(error))
          }
          // G8：路由决策与任务结果按专家聚合；没有决策时整段省略。
          let routingSection = null
          try {
            const routing = aggregateRouting({
              decisions: gatewayStore.listRouteDecisions(),
              tasks: taskStore.listTasks(),
              from,
              to,
            })
            routingSection = routing === null ? null : formatRoutingWeekly(routing)
          } catch (error) {
            log('weekly:routing:warn', error instanceof Error ? error.message : String(error))
          }
          return [tasks, conversations, evalSection, suggestionSection, routingSection, traceSection]
            .filter((section) => section !== null && section !== '')
            .join('\n') || null
        },
        // Slice Q: outbound failures/backlog were invisible after the retry
        // ceiling; the daily digest and weekly report each carry one line.
        // ① owns the counts, this root only formats them.
        outboxDigest: ({ from, to }) => {
          const health = gatewayStore.outboxHealth({ since: from, now: to })
          const retrying = health.retrying > 0 ? `（重试 ${health.retrying}）` : ''
          return `出站：失败 ${health.failed} · 积压 ${health.pending}${retrying}`
        },
        // Slice BU (O2): read-only fact health; the knowledge owner renders the
        // section, the patrol only appends it and gates the conflict alert.
        memoryHealth: async ({ to }) => {
          const memoryStore = stores?.memory
          if (memoryStore === undefined || memoryStore === null) return null
          const report = await checkFacts({
            store: memoryStore,
            now: to,
            probe: createPathProbe(),
          })
          lastFactReview = report.reviewCandidates.length
          // G5 (Slice CF): pending proposals are a reminder, not a finding —
          // they ride the same read-only section so a forgotten proposal is
          // visible once a day without blocking the patrol.
          memoryStore.expireProposals(to.toISOString())
          let reconcileHint = null
          let g5Orphans = 0
          let agentRagSplit = 0
          let agentRagDrift = 0
          let agentRagSlotConflicts = 0
          let agentRagOpsHint = null
          if (memoryProvider?.name === 'agent-rag') {
            const ragConfig = readMemoryProviderConfig(process.env)
            // docs/36 A.6 drift pass: reconcile retires confirmed proposals whose
            // corpus record is gone, so it needs the same tri-state probe as O2.
            const recordState = ragConfig.agentRag === null
              ? undefined
              : createAgentRagRecordStateProbe(ragConfig.agentRag)
            try {
              const reconcile = await reconcileAgentRagConfirmedProposals({
                store: memoryStore,
                provider: memoryProvider,
                probe: createPathProbe(),
                ...recordState === undefined ? {} : { recordState },
              })
              reconcileHint = formatAgentRagProposalReconcile(reconcile)
              g5Orphans = reconcile.stillOrphaned
              if (reconcile.errors.length > 0) {
                log('patrol:warn', `G5 reconcile: ${reconcile.errors.slice(0, 3).join('; ')}`)
              }
            } catch (error) {
              log('patrol:warn', `G5 reconcile failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            try {
              if (ragConfig.agentRag !== null) {
                const snapshot = await snapshotAgentRagCorpusHealth({
                  store: memoryStore,
                  recordState: createAgentRagRecordStateProbe(ragConfig.agentRag),
                  agentRag: ragConfig.agentRag,
                  now: to,
                })
                const digest = formatAgentRagCorpusSnapshot(snapshot)
                agentRagOpsHint = digest.startsWith('agent-rag corpus: ok') ? null : digest
                agentRagSplit = snapshot.localPreferenceSplit
                agentRagDrift = snapshot.proposalDrift
                agentRagSlotConflicts = snapshot.activeSlotConflictGroups
              }
            } catch (error) {
              log('patrol:warn', `agent-rag ops health failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          // docs/35 M5: prune expired session turns (30d retention) and preview
          // memory bloat without mutating live records automatically.
          try {
            pruneSessionTurns(memoryStore, { now: to })
            memoryStore.pruneTurnLedgers(new Date(to.getTime() - 7 * 86_400_000).toISOString())
          } catch (error) {
            log('patrol:warn', `session prune failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          let compactHint = null
          if (memoryProvider?.name === 'agent-rag') {
            try {
              const preview = await memoryProvider.compact({ maxChars: 2500, apply: false })
              if (preview.supported && preview.dropped > 0) {
                compactHint = `记忆膨胀预览：共 ${preview.total} 条，超出 2500 字预算 ${preview.dropped} 条（可用 mem_compact apply=true 或 mem_expire 归档，支持 mem_restore 找回）`
              }
            } catch (error) {
              log('patrol:warn', `memory compact preview failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          const pending = memoryStore.listProposals({ status: 'pending', limit: 20 })
          const sections = [
            formatFactHealth(report),
            formatPendingProposals(pending, to),
            agentRagOpsHint,
            reconcileHint,
            compactHint,
          ].filter((section) => section !== null)
          return sections.length === 0
            ? null
            : {
              text: sections.join('\n'),
              conflicts: report.counts.conflict,
              ...g5Orphans === 0 ? {} : { g5Orphans },
              ...agentRagSplit === 0 ? {} : { agentRagSplit },
              ...agentRagDrift === 0 ? {} : { agentRagDrift },
              ...agentRagSlotConflicts === 0 ? {} : { agentRagSlotConflicts },
            }
        },
        // Slice CD (G4): advisory only — derives from state already collected and
        // never creates a task. "做 #n" still goes through the normal approval.
        // P7-6：把近 7 天轨迹指标接到同一组建议规则上。
        traceHealth: ({ from, to }) => {
          const metrics = readTraceMetrics(from, to)
          if (metrics === null) return null
          const breaches = evaluateTraceHealth(
            {
              attempts: metrics.attempts,
              failedAttempts: metrics.failedAttempts,
              p95Ms: metrics.durationP95Ms,
            },
            traceThresholds,
          )
          if (breaches.length === 0) return null
          return {
            reasons: breaches.map((breach) => breach.reason),
            key: breaches.map((breach) => breach.kind).sort().join(','),
          }
        },
        suggestionDigest: ({ to, candidates }) => {
          const since = new Date(to.getTime() - 7 * 24 * 3_600_000)
          const tasks = taskStore.listTasks()
          const failed = tasks.filter(
            (task) => task.status === 'failed'
              && task.finishedAt !== null
              && Date.parse(task.finishedAt) >= since.getTime(),
          )
          const usage = taskStore.dailyUsage(dayKey(to))
          const budget = config.dailyTokenBudget > 0
            ? { tokens: usage.inputTokens + usage.outputTokens, limit: config.dailyTokenBudget }
            : null
          const metrics = readTraceMetrics(since, to)
          // G8：专家失败率进同一组建议；没有路由决策时为 null。
          let routingStats = null
          try {
            routingStats = aggregateRouting({ decisions: gatewayStore.listRouteDecisions(), tasks, from: since, to })
          } catch (error) {
            log('patrol:warn', `routing stats failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          // P7-3: 建议落库后带稳定 id 展示；已采纳/已忽略的同内容不再出现。
          const derived = deriveSuggestions({
            candidates,
            failures: {
              retryExhausted: failed.filter((task) => task.attempt >= task.maxAttempts).length,
              nonRetryable: failed.filter((task) => task.attempt < task.maxAttempts).length,
              conflicts: tasks.filter((task) => task.mergeState === 'conflict').length,
            },
            reviewFacts: lastFactReview,
            budget,
            trace: metrics === null
              ? null
              : {
                  health: {
                    attempts: metrics.attempts,
                    failedAttempts: metrics.failedAttempts,
                    p95Ms: metrics.durationP95Ms,
                  },
                  thresholds: traceThresholds,
                },
            routing: routingStats === null ? null : { experts: routingStats.experts },
          })
          const records = taskStore.recordSuggestions({
            day: dayKey(to),
            items: derived,
            now: to.toISOString(),
          })
          return formatSuggestionDigest(records)
        },
        deliver: ({ text, dedupeKey, draft }) => {
          // v1 has one owner; `listBindings` is ascending, so the newest live
          // binding is the current recipient.
          const bindings = host.stores.gateway.listBindings()
          const openId = bindings.at(-1)?.externalUserId
          if (openId === undefined) {
            log('patrol:warn', 'no live owner binding; push dropped')
            return
          }
          // Slice BT: compose before enqueue; the same draft always yields the
          // same payload, so a retry never re-renders.
          let payload = { text, openId }
          if (config.presentation) {
            const composed = composeOutboundSafe(draft ?? digestTextDraft(text), text, (error) => {
              log('presentation:warn', error instanceof Error ? error.message : String(error))
            })
            payload = { ...presentationPayload(composed), openId }
            log('presentation', composed.meta)
          }
          const item = host.stores.gateway.enqueueOutbox({
            topic: 'say',
            payload,
            dedupeKey,
          })
          log('patrol', { queued: dedupeKey, outbox: item.id })
        },
        logger: {
          info: (message) => log('patrol', message),
          warn: (message) => log('patrol:warn', message),
        },
      })
      patrol.start()
    } catch (error) {
      log('patrol:warn', `failed to start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function onMessage(message) {
    log('in', { msgId: message.msgId, chatId: message.chatId, replyToMsgId: message.replyToMsgId })
    const turn = await host.ingest({
      channelId: message.channelId,
      msgId: message.msgId,
      externalUserId: message.externalUserId,
      kind: 'message',
      content: message.content,
      chatId: message.chatId,
      chatType: message.chatType,
      mentionedBot: message.mentionedBot,
      topicId: message.topicId,
      rootMsgId: message.rootMsgId,
      replyToMsgId: message.replyToMsgId,
    })
    log('route', {
      target: turn.result.target,
      bypass: turn.result.bypassReason,
      followUp: turn.result.followUp === null
        ? null
        : { matchedBy: turn.result.followUp.matchedBy, taskId: turn.result.followUp.taskId },
      relay: turn.result.relay ?? null,
      control: turn.result.control ?? null,
      wake: turn.result.wake ?? null,
      foreground: turn.foreground,
      error: turn.error ?? turn.result.error,
    })
    // Ack / direct reply leave immediately; the worker loop owns execution.
    await host.pump()
  }

  /** `card.action.trigger` sink; Feishu needs a toast within a few seconds. */
  async function onCardAction(action) {
    log('card', { msgId: action.msgId, chatId: action.chatId, action: action.action })
    const turn = await host.ingest({
      channelId: action.channelId,
      msgId: action.msgId,
      externalUserId: action.externalUserId,
      kind: 'card_action',
      content: action.action,
      ...action.chatId === null ? {} : { chatId: action.chatId },
      ...action.replyToMsgId === null ? {} : { replyToMsgId: action.replyToMsgId },
    })
    log('card:result', {
      inbox: turn.result.inbox.status,
      approval: turn.result.approval ?? null,
      error: turn.error ?? turn.result.error,
    })
    // Feishu requires the callback answer within ~3s; the card patch is
    // intentionally delayed, so never await the pump here.
    void host.pump().catch((error) => {
      log('pump:error', { error: error instanceof Error ? error.message : String(error) })
    })
    const approval = turn.result.approval ?? null
    if (approval === null) return { ok: true, toast: '已处理' }
    // R3's first click is a staged, expected step — not a failure (Slice L).
    if (approval.ok === false && approval.code === 'confirm-required') {
      const record = stores?.approvals.get(approval.approvalId) ?? null
      const card = record === null
        ? undefined
        : buildApprovalConfirmCard({
          kind: 'approval_confirm',
          approvalId: approval.approvalId,
          level: record.level,
          summary: record.summary,
          nonce: approval.nonce ?? record.nonce,
          ...record.expiresAt === null ? {} : { expiresAt: record.expiresAt },
          ...record.externalMsgId === null ? {} : { externalMsgId: record.externalMsgId },
        })
      return {
        ok: true,
        toast: '已批准第一步，请点击「确认执行」',
        ...card === undefined ? {} : { card: { type: 'raw', data: card } },
      }
    }
    if (approval.ok) {
      const card = buildApprovalResultCard({
        approvalId: approval.approvalId,
        decision: approval.status === 'approved' ? 'approved' : 'rejected',
      })
      return {
        ok: true,
        toast: approval.status === 'approved' ? '已批准' : '已拒绝',
        card: { type: 'raw', data: card },
      }
    }
    return {
      ok: false,
      toast: approval.code === 'not-pending' ? '该审批已处理' : `处理失败：${approval.code}`,
    }
  }

  async function shutdown(code, reason) {
    if (stopping) return
    stopping = true
    if (capabilityApprovalTimer !== null) {
      clearInterval(capabilityApprovalTimer)
      capabilityApprovalTimer = null
    }
    if (reason instanceof StartupError) {
      log('startup:failed', { step: `${reason.step}/8`, name: reason.stepName, message: reason.message })
      if (reason.cause !== undefined) log('startup:cause', reason.cause instanceof Error ? reason.cause.message : String(reason.cause))
    } else if (reason !== undefined) {
      log('shutdown', reason)
    }
    try {
      host?.stop()
      // Drain what is already queued before dropping the long connection.
      for (let i = 0; i < 3 && host !== null; i += 1) {
        const pumped = await host.pump()
        if ((pumped.dispatch?.sent ?? 0) === 0) break
      }
    } catch (error) {
      log('shutdown:warn', `flush failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await channel?.stop()
    } catch (error) {
      log('shutdown:warn', `channel stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await decideRunner?.close()
      await todoRunner?.close()
    } catch (error) {
      log('shutdown:warn', `decision runner close failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      calendarReminder?.stop()
    } catch (error) {
      log('shutdown:warn', `calendar reminder stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      budgetReminder?.stop()
    } catch (error) {
      log('shutdown:warn', `budget reminder stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      expiryReminder?.stop()
    } catch (error) {
      log('shutdown:warn', `expiry reminder stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      watchPatrol?.stop()
    } catch (error) {
      log('shutdown:warn', `watch patrol stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      mailRulePatrol?.stop()
    } catch (error) {
      log('shutdown:warn', `mail rule patrol stop failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      patrol?.stop()
    } catch (error) {
      log('shutdown:warn', `patrol close failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      host?.close()
      // The host owns the telemetry store; only close it here when startup
      // failed before the host existed.
      if (host === null) telemetry?.close()
      stores?.approvals.close()
      stores?.grants.close()
      stores?.memory.close()
      stores?.snapshot.close()
      stores?.reminders.close()
      stores?.changes.close()
      stores?.eval.close()
      calendarStore?.close()
      financeStore?.close()
      healthStore?.close()
      homeStore?.close()
      mailRuleStore?.close()
    } catch (error) {
      log('shutdown:warn', `close failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    removeReadiness(config.readinessPath)
    lock.release()
    process.exit(code)
  }

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => void shutdown(0, signal))
  }
  // readiness 在步 8 已写出；这条日志表示信号处理已装好，停机不会落到默认 SIGTERM。
  log('serve', 'signals ready')

  // Keep the process alive even in loopback mode (no channel timers).
  setInterval(() => {}, 60_000)
  await new Promise(() => {})
}

function fail(error) {
  if (error instanceof StartupError) {
    log('startup:failed', { step: `${error.step}/8`, name: error.stepName, message: error.message })
  } else {
    log('startup:failed', error instanceof Error ? error.message : String(error))
  }
  process.exit(EXIT_STARTUP_FAILED)
}

await main()
