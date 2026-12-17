/**
 * Deterministic risk escalation for the front desk (17 §7.1 / §8.3).
 *
 * The model may only propose R0/R1 (`parseDecision` rejects R2/R3), so opening
 * R2/R3 cannot come from the model — it comes from this rule layer, which can
 * only raise risk, never lower it. An escalation ships with the template
 * assertion that makes the task verifiable (13 §3.1: R2+ without criteria is
 * refused at both submit and completion).
 *
 * v1 template: restart/start of a managed systemd unit → R3 + `unit_restarted`
 * (proof the restart happened) + `service_active` (proof it is healthy now).
 * v2 template: writing to an explicit absolute file → R2 + `file_exists`.
 * v3 template: archiving mail → R2 + `mail_archived` (the archive folder is
 * readable and non-empty). v4 template: sending mail → R3 + `mail_sent`;
 * drafting mail → R2 + `mail_drafted`. v5 template: creating/updating a
 * calendar event → R2 + `calendar_event`. v6 template: an addressed IM send
 * (给X发消息 / 发消息给X / 把X同步给某人) → R3 + `im_sent`. Matching templates
 * stack: a combined intent keeps both assertions instead of silently dropping
 * one.
 * Anything without a derivable assertion stays at its baseline risk, so the
 * "no criteria, no R2+" invariant is never bypassed.
 *
 * The plans are computed over **two** texts (`planTaskRiskForTexts`): the
 * owner's raw sentence and the model's rewritten intent. Only reading the
 * rewritten intent let a path, recipient or unit disappear with the rewrite
 * (2026-12-11 实测：写入（/etc/…）被判 R1 直接执行，审批卡没有出现).
 */

import { MAX_ASSERTIONS, prepareAssertions, type PreparedAssertion } from './assertions.js'
import type { RiskLevel } from './model.js'

export interface RiskPlan {
  risk: RiskLevel
  /** Which rule fired, for the route decision / audit trail. */
  reasons: string[]
  assertions: PreparedAssertion[]
}

const START_OP = /(重启|重新启动|启动|拉起|restart|\bstart\b)/i
const EXPLICIT_UNIT = /\b(dsh-wfxm-managed-[a-z0-9][a-z0-9-]*\.service)\b/i
const NAMED_SERVICE =
  /(?:重启|重新启动|启动|拉起|restart|\bstart\b)\s*(?:一下|一遍)?\s*([a-z0-9][a-z0-9_.-]{0,40})\s*(?:服务|service)/i
/** A verb followed by this is a question about state, not a command. */
const STATE_QUESTION = /^\s*(是否|有没有|正常|健康|状态)/
/** How close the verb must sit to the unit to count as operating on it. */
const VERB_WINDOW = 14

/**
 * Was the start verb used as an *operation* on this unit? Distance alone is not
 * enough: "dsh-wfxm-managed-demo.service 启动是否正常" reads like a command but is
 * a question, and escalating it to R3 made a pure log read need two approvals
 * (2026-11-13 实测).
 */
function startOpNear(intent: string, unit: string): boolean {
  const at = intent.toLowerCase().indexOf(unit)
  if (at < 0) return false
  const matches = (window: string): boolean => {
    const hit = START_OP.exec(window)
    if (hit === null) return false
    return !STATE_QUESTION.test(window.slice(hit.index + hit[0].length))
  }
  const before = intent.slice(Math.max(0, at - VERB_WINDOW), at)
  const after = intent.slice(at + unit.length, at + unit.length + VERB_WINDOW)
  return matches(before) || matches(after)
}

function normalizeManaged(name: string): string {
  const bare = name.toLowerCase().replace(/\.service$/, '')
  return `${bare.startsWith('dsh-wfxm-managed-') ? bare : `dsh-wfxm-managed-${bare}`}.service`
}

/** Return the managed systemd unit this intent is starting/restarting, if unambiguous. */
export function managedUnitFor(intent: string): string | null {
  const explicit = EXPLICIT_UNIT.exec(intent)
  if (explicit !== null && startOpNear(intent, explicit[1].toLowerCase())) return explicit[1].toLowerCase()
  const named = NAMED_SERVICE.exec(intent)
  if (named !== null) return normalizeManaged(named[1])
  return null
}

const FILE_WRITE_OP = /(创建|新建|写入|写到|写进|写成|生成|保存|追加|修改|改成|编辑)/
/**
 * Absolute path with ≥2 segments and an extension. A relative path is *not*
 * escalated: `file_exists` stats the path verbatim, and the service cwd is the
 * release dir, not the task workspace — resolving it would be a guess.
 *
 * The delimiter sets include the full-width forms (`（“【「` … `，。；、！？`):
 * a path typed inside Chinese punctuation used to slip through, so a write to
 * `/etc/...` stayed R1 and executed without an approval card (2026-12-11 实测).
 */
const WRITTEN_FILE =
  /(?:^|[\s"'`（(“‘「『【〈《])(\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)+\.[A-Za-z0-9]{1,8})(?=$|[\s"'`”）)’」』】〉》)，。；;、！？：,])/

/** Return the absolute file this intent writes to, if it is unambiguous. */
export function writtenFileFor(intent: string): string | null {
  if (!FILE_WRITE_OP.test(intent)) return null
  const hit = WRITTEN_FILE.exec(intent)
  return hit === null ? null : hit[1]
}

/** Mail nouns, plus an explicit uid — "归档 uid 123" names a mail target. */
const MAIL_TARGET = '(?:邮件|收件箱|邮箱|inbox|e-?mail|\\bmail\\b|uid\\s*\\d+)'
const MAIL_TOKEN = new RegExp(MAIL_TARGET, 'i')
const ARCHIVE_TOKEN = /(归档|存档|\barchive\b)/i
/**
 * Read-only requests about the archive folder are not operations:
 * 「查看归档邮件」「归档邮件里有什么」「归档夹里还有几封」.
 */
const MAIL_ARCHIVE_READ =
  /(?:查看|看看|看一下|列出|显示|搜索|查找|找出|有哪些|多少|几封|状态|历史)[^。；;，,]{0,10}(?:归档|存档|archive)|(?:归档|存档|archive)(?:的|过)?\s*(?:邮件|邮件夹|邮箱)\s*(?:里|中|的)|(?:归档|存档)\s*(?:夹|箱)/i
/** Operation shapes: 归档…邮件 / 把…邮件…归档 / 邮件…归档 / archive the mail. */
const MAIL_ARCHIVE_OP: readonly RegExp[] = [
  new RegExp(`(?:归档|存档)\\s*(?:一下|一遍|这些|那几|这|那)?\\s*[^。；;，,]{0,12}?${MAIL_TARGET}`, 'i'),
  new RegExp(`(?:把|将)[^。；;，,]{0,30}?${MAIL_TARGET}[^。；;，,]{0,20}?(?:归档|存档)`, 'i'),
  new RegExp(`${MAIL_TARGET}[^。；;，,]{0,12}?(?:归档|存档)`, 'i'),
  /\barchive\b[^.;,]{0,30}\b(?:mail|email|inbox)\b/i,
]

/** Is this intent an archive operation (not a question about the archive)? */
export function isMailArchiveIntent(intent: string): boolean {
  if (!MAIL_TOKEN.test(intent) || !ARCHIVE_TOKEN.test(intent)) return false
  if (MAIL_ARCHIVE_READ.test(intent)) return false
  return MAIL_ARCHIVE_OP.some((pattern) => pattern.test(intent))
}

/** 发送操作；问句与否定不算。 */
const MAIL_SEND_OP: readonly RegExp[] = [
  new RegExp(`(?:发送|发出|寄出|发)\\s*(?:一封|一个|这封|那封)?\\s*[^。；;，,]{0,20}?${MAIL_TARGET}`, 'i'),
  new RegExp(`(?:给|向|和)[^。；;，,]{0,30}?(?:发送|发出|寄出|发)[^。；;，,]{0,10}?${MAIL_TARGET}`, 'i'),
  /\bsend\b[^.;,]{0,40}\b(?:e-?mail|mail)\b/i,
]
const MAIL_SEND_READ =
  /(查看|看看|看一下|列出|显示|搜索|查找|已发送|发送记录|发送历史|发送状态|发送成功|发送失败|有没有(?:已)?发送|怎么发|如何发|能不能发|能否发送|可以发吗)/i
const MAIL_SEND_NEGATION = /(不要|别|无需|不用|禁止)\s*(?:再)?\s*(?:发送|发出|寄出|发)/i

export function isMailSendIntent(intent: string): boolean {
  if (!MAIL_TOKEN.test(intent)) return false
  if (MAIL_SEND_READ.test(intent) || MAIL_SEND_NEGATION.test(intent)) return false
  return MAIL_SEND_OP.some((pattern) => pattern.test(intent))
}

/** 起草/保存草稿；读草稿夹不算。 */
const MAIL_DRAFT_OP: readonly RegExp[] = [
  new RegExp(`(?:起草|拟|写)\\s*(?:一封|一个|这封)?\\s*[^。；;，,]{0,20}?${MAIL_TARGET}`, 'i'),
  /(?:保存(?:为|成)?|存为|存成)\s*(?:一封|一个)?\s*(?:邮件)?\s*草稿/i,
  /\b(?:draft|save\s+as\s+draft)\b/i,
]
const MAIL_DRAFT_READ = /(查看|看看|打开|列出|显示|有多少|几封|草稿夹|草稿箱|草稿里)/i

export function isMailDraftIntent(intent: string): boolean {
  if (!MAIL_TOKEN.test(intent)) return false
  if (MAIL_DRAFT_READ.test(intent)) return false
  return MAIL_DRAFT_OP.some((pattern) => pattern.test(intent))
}

/**
 * IM（飞书）主动发消息。名称与地址不在这里解析（机器人没有群列表权限），
 * 模板只看「定向发消息」的句式：给某人发消息 / 发消息给某人 / 把 X 同步给某人。
 * 走任务层 R3 是因为 `im_send` 的工具级审批在裸运行时恒为 unavailable
 * （2026-12-17 真机：审批端返回 unavailable，消息没发出）。
 */
const IM_MESSAGE_NOUN = '(?:消息|私信)'
const IM_RECIPIENT = '(?:同行人|同事|客户|团队|群|他们|大家|朋友|家人)'
const IM_SEND_OP: readonly RegExp[] = [
  // 「给团队发消息」「用 im 给会话 oc_… 发一条消息」（地址可达 40 字符）
  new RegExp(
    `(?:给|向|和|跟|对)[^。；;，,]{0,40}?(?:发送|发出|发|转发|推送)(?:一下|一条|一个|个|条)?[^。；;，,]{0,6}?${IM_MESSAGE_NOUN}`,
    'i',
  ),
  // 「发消息给团队」「把消息发到群里」
  new RegExp(
    `(?:发送|发出|发|转发|推送)(?:一下|一条|一个|个|条)?[^。；;，,]{0,10}?${IM_MESSAGE_NOUN}[^。；;，,]{0,6}?(?:给|到)`,
    'i',
  ),
  // 「把消息发到群里」
  new RegExp(
    `(?:把|将)[^。；;，,]{0,10}?${IM_MESSAGE_NOUN}[^。；;，,]{0,6}?(?:发送|发出|发|转发|推送)[^。；;，,]{0,6}?(?:到|给)`,
    'i',
  ),
  // 「把行程同步给同行人」
  new RegExp(`(?:同步|转发|推送)(?:一下)?给[^。；;，,]{0,20}?${IM_RECIPIENT}`, 'i'),
]
const IM_SEND_READ =
  /(查看|看看|看一下|看下|列出|显示|搜索|查找|发送记录|发送历史|已发送|有没有(?:已)?发送|怎么发|如何发|能不能发|能否发送|可以发吗|要不要发|该不该发)/i
const IM_SEND_NEGATION = /(不要|别|无需|不用|禁止)\s*(?:再)?\s*(?:发送|发出|发|转发|同步)/i

export function isImSendIntent(intent: string): boolean {
  if (IM_SEND_READ.test(intent) || IM_SEND_NEGATION.test(intent)) return false
  return IM_SEND_OP.some((pattern) => pattern.test(intent))
}

/** 日程/日历写操作；只读与问句不升级。 */
const CALENDAR_TOKEN = /(日程|日历|calendar)/i
const CALENDAR_WRITE_OP =
  /(创建|新建|建立|添加|加一个|加个|安排|约|定在|定到|改到|改在|修改|改成|更新|调整|推迟|提前)/
const CALENDAR_WRITE_READ =
  /(查看|看看|看一下|看下|列出|显示|有哪些|有什么|多少|哪些|忙不忙|空不空|有没有|查询|状态)/
const CALENDAR_WRITE_NEGATION = /(不要|别|不用|无需|禁止)\s*(?:再)?\s*(?:创建|新建|添加|安排|修改|改|更新|调整)/
/** 「今天的安排」「明天的日程安排」是读；带宾语（安排一个/一场）则是写。 */
const CALENDAR_SCHEDULE_NOUN =
  /(?:今天|明天|后天|本周|这周|下周|最近|未来)[^。；;，,]{0,6}安排(?!一个|个|一场|一回|会议|会|日程|日历)/

/** Is this intent a calendar write (create/update) rather than a read? */
export function isCalendarWriteIntent(intent: string): boolean {
  if (!CALENDAR_TOKEN.test(intent)) return false
  if (CALENDAR_WRITE_READ.test(intent)) return false
  if (CALENDAR_WRITE_NEGATION.test(intent)) return false
  if (!CALENDAR_WRITE_OP.test(intent)) return false
  if (
    CALENDAR_SCHEDULE_NOUN.test(intent)
    && !/(创建|新建|建立|添加|修改|改成|改到|改在|更新|调整|推迟|提前)/.test(intent)
  ) return false
  return true
}

/**
 * Raise a baseline R0/R1 task when the intent is a state-changing service
 * operation that has a template assertion. `stop` is intentionally absent:
 * there is no negative `service_active` assertion kind, so it stays baseline
 * (and the tool-level approval still fails closed).
 */
export function planTaskRisk(intent: string, baseline: RiskLevel): RiskPlan {
  if (baseline === 'R2' || baseline === 'R3') {
    return { risk: baseline, reasons: [], assertions: [] }
  }
  const unit = managedUnitFor(intent)
  if (unit !== null) {
    const assertions = prepareAssertions([
      { kind: 'unit_restarted', unit },
      { kind: 'service_active', unit },
    ])
    return {
      risk: 'R3',
      reasons: [`svc-start:${unit}`],
      assertions,
    }
  }

  const archive = isMailArchiveIntent(intent)
  const draft = isMailDraftIntent(intent)
  const send = isMailSendIntent(intent)
  const im = isImSendIntent(intent)
  const calendar = isCalendarWriteIntent(intent)
  const file = writtenFileFor(intent)
  if (archive || draft || send || im || calendar || file !== null) {
    // Templates stack: a combined "archive the mail and write a report to
    // /abs/path.txt" intent must keep both proofs, not silently drop one.
    const reasons = [
      ...(send ? ['mail-send'] : []),
      ...(im ? ['im-send'] : []),
      ...(draft ? ['mail-draft'] : []),
      ...(archive ? ['mail-archive'] : []),
      ...(calendar ? ['calendar-write'] : []),
      ...(file === null ? [] : [`file-write:${file}`]),
    ]
    const raw: unknown[] = [
      ...(send ? [{ kind: 'mail_sent' }] : []),
      ...(im ? [{ kind: 'im_sent', minCount: 1 }] : []),
      ...(draft ? [{ kind: 'mail_drafted' }] : []),
      ...(archive ? [{ kind: 'mail_archived' }] : []),
      ...(calendar ? [{ kind: 'calendar_event', minCount: 1, windowDays: 7 }] : []),
      ...(file === null ? [] : [{ kind: 'file_exists', path: file }]),
    ]
    return { risk: send || im ? 'R3' : 'R2', reasons, assertions: prepareAssertions(raw) }
  }
  return { risk: baseline, reasons: [], assertions: [] }
}

const RISK_ORDER: Record<RiskLevel, number> = { R0: 0, R1: 1, R2: 2, R3: 3 }

/**
 * Plan against **both** the owner's words and the model's rewritten intent and
 * keep the stronger plan (17 §7.1, 2026-12-11 实测).
 *
 * The model rewrites the request into a tidy intent; a path, a recipient or a
 * unit that only appears in the owner's sentence used to be lost, so
 * 「写到 /etc/foo.conf」became an R1 task with no `file_exists` and executed
 * without an approval card. Reading the same rules over the raw text makes the
 * escalation independent of the rewrite. Escalation still only goes *up*: the
 * model's baseline is the floor, and only templates with a derivable assertion
 * can raise it.
 */
export function planTaskRiskForTexts(
  intent: string,
  sourceText: string | null | undefined,
  baseline: RiskLevel,
): RiskPlan {
  const primary = planTaskRisk(intent, baseline)
  const source = sourceText === null || sourceText === undefined ? '' : sourceText.trim()
  if (source === '' || source === intent.trim()) return primary
  const secondary = planTaskRisk(source, baseline)
  const risk = RISK_ORDER[secondary.risk] > RISK_ORDER[primary.risk] ? secondary.risk : primary.risk
  const reasons: string[] = []
  for (const reason of [...primary.reasons, ...secondary.reasons]) {
    if (!reasons.includes(reason)) reasons.push(reason)
  }
  const assertions: PreparedAssertion[] = []
  const seen = new Set<string>()
  for (const assertion of [...primary.assertions, ...secondary.assertions]) {
    if (assertions.length >= MAX_ASSERTIONS) break
    const key = `${assertion.kind}:${JSON.stringify(assertion.spec)}`
    if (seen.has(key)) continue
    seen.add(key)
    assertions.push(assertion)
  }
  return { risk, reasons, assertions }
}
