/**
 * Node → Python 的只读邮件查询（J1）。
 *
 * 只做三件事：把请求写成 JSON 从 stdin 交给脚本、收 stdout 的 JSON、
 * 把失败归类成可读错误。密码只存在于这次 stdin 中。
 */

import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MailAccount } from './config.js'

export type MailErrorCode = 'config' | 'auth' | 'network' | 'timeout' | 'protocol' | 'parse' | 'unavailable' | 'approval'

export class MailError extends Error {
  readonly code: MailErrorCode

  constructor(code: MailErrorCode, message: string) {
    super(message)
    this.name = 'MailError'
    this.code = code
  }
}

export interface MailSearchRequest {
  /** 服务端 TEXT 搜索；含非 ASCII 时改为本地过滤最近 200 封。 */
  query?: string
  from?: string
  subject?: string
  /** ISO 日期 `YYYY-MM-DD`。 */
  since?: string
  before?: string
  limit?: number
  /** S-AL: 只看未读（IMAP `UNSEEN`）。 */
  unread?: boolean
  /** S-AL: 只看星标/重要（IMAP `FLAGGED`）。 */
  flagged?: boolean
}

export interface MailMessageSummary {
  uid: number
  date: string
  from: string
  to: string
  subject: string
  sizeBytes: number
  seen: boolean
  /** S-AL: IMAP `\Flagged`。 */
  flagged: boolean
}

export interface MailSearchResult {
  mailbox: string
  total: number
  /** 实际扫描的头部数量（本地过滤时可能大于返回条数）。 */
  scanned: number
  localFilter: boolean
  messages: MailMessageSummary[]
}

export interface MailReadRequest {
  uid: number
  /** 正文最多返回多少字符（默认 4000，上限 20000）。 */
  maxChars?: number
}

export interface MailAttachmentInfo {
  name: string
  sizeBytes: number
}

export interface MailReadResult {
  uid: number
  date: string
  from: string
  to: string
  subject: string
  text: string
  truncated: boolean
  attachments: MailAttachmentInfo[]
}

/**
 * Slice S-Z（docs/34 §四 `frontdesk.query-tier`）：单跳只读查询用的「搜索 + 读前 N 封」。
 *
 * 单跳查询没有第二次登录的机会，所以不给「先 search 再 read」两个动作，
 * 由 Python 侧一次 IMAP 登录里完成搜索与取正文。
 */
export interface MailLookupRequest {
  /** 关键词；含非 ASCII 时由 Python 侧本地过滤最近 200 封的头部。可选：给旗标时可不填。 */
  query?: string
  /** ISO 日期 `YYYY-MM-DD`。 */
  since?: string
  /** 最多读几封（1..3，默认 3）。 */
  limit?: number
  /** 每封正文最多返回多少字符（默认 1200，上限 2000）。 */
  maxChars?: number
  /** S-AL: 只看未读（IMAP `UNSEEN`）。 */
  unread?: boolean
  /** S-AL: 只看星标/重要（IMAP `FLAGGED`）。 */
  flagged?: boolean
}

export interface MailLookupItem {
  uid: number
  date: string
  from: string
  subject: string
  /** 已清洗正文（去控制字符、压缩空行），≤ maxChars。 */
  text: string
  truncated: boolean
  attachments: MailAttachmentInfo[]
}

export interface MailLookupResult {
  query: string
  /** 命中总数（可能大于 `items.length`）。 */
  total: number
  /** 实际扫描的头部数量（本地过滤时包含未命中的）。 */
  scanned: number
  /** 读正文失败而跳过的封数。 */
  skipped: number
  items: MailLookupItem[]
}

export interface MailAttachmentRequest {
  uid: number
  /** 附件序号（0 基，默认 0）；与 `name` 二选一。 */
  index?: number
  /** 附件文件名，大小写不敏感精确匹配。 */
  name?: string
  /** 落盘目录，必须是绝对路径。 */
  saveDir: string
  /** 单个附件大小上限（默认 10 MiB，上限 25 MiB）。 */
  maxBytes?: number
}

export interface MailAttachmentResult {
  uid: number
  /** 实际落盘的文件名（撞名时会带 `-1` 后缀）。 */
  name: string
  path: string
  sizeBytes: number
}

export interface MailArchiveRequest {
  /** 要移动的邮件 uid；调用方已冻结目标集合。 */
  uids: number[]
  /** 目标归档夹。 */
  folder: string
}

export interface MailArchiveResult {
  folder: string
  moved: number
  uids: number[]
}

export interface MailFolderCountRequest {
  /** 目标夹；省略时由 Python 侧按 `role` 回落默认并尝试发现。 */
  folder?: string
  /** 断言用途：决定默认夹与候选名（sent/drafted/archive）。 */
  role?: 'archive' | 'sent' | 'drafted'
}

export interface MailFolderCountResult {
  folder: string
  /** 该夹的消息数（SELECT 的 EXISTS）。 */
  count: number
}

export interface MailDraftRequest {
  to: string
  subject: string
  body: string
  /** 目标草稿夹；省略时由 Python 侧发现或创建。 */
  folder?: string
}

export interface MailDraftResult {
  folder: string
  to: string
  subject: string
  messageId: string
}

export interface MailSendRequest {
  to: string
  subject: string
  body: string
  /** 抄送人（1..3 个地址）；省略即不抄送。 */
  cc?: string[]
  /** 原邮件 Message-ID：设置 In-Reply-To / References，保持同一线程。 */
  inReplyTo?: string
  /** 已发送副本夹；省略时由 Python 侧发现。 */
  folder?: string
}

export interface MailSendResult {
  to: string
  subject: string
  messageId: string
  sentFolder: string
  /** 已发送副本是否写入成功；发送成功但副本失败时为 false。 */
  appended: boolean
  /** 副本失败原因；没有问题时为空串。 */
  warning: string
  /** 实际抄送名单；没有抄送时为空数组。 */
  cc: string[]
  /** 回复线程的原 Message-ID；不是回复时为空串。 */
  inReplyTo: string
}

export interface QueryMailOptions {
  account: MailAccount
  /** 默认 `python3`（可用 `DSH_WFXM_PYTHON` 覆盖）。 */
  python?: string
  scriptPath?: string
  timeoutMs?: number
  signal?: AbortSignal
}

const DEFAULT_SCRIPT = fileURLToPath(new URL('../scripts/mail-query.py', import.meta.url))

function errorCode(value: unknown): MailErrorCode {
  if (value === 'config' || value === 'auth' || value === 'network'
    || value === 'timeout' || value === 'protocol' || value === 'parse') {
    return value
  }
  return 'protocol'
}

function runScript(
  payload: unknown,
  options: QueryMailOptions,
): Promise<Record<string, unknown>> {
  const python = options.python ?? process.env.DSH_WFXM_PYTHON ?? 'python3'
  const scriptPath = options.scriptPath ?? DEFAULT_SCRIPT
  const timeoutMs = options.timeoutMs ?? 20_000

  return new Promise((resolve, reject) => {
    const child = spawn(python, [scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: options.signal,
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(() => reject(new MailError('timeout', `邮件查询超时（>${timeoutMs}ms）`)))
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code
      finish(() => reject(new MailError(
        'unavailable',
        code === 'ENOENT' ? `找不到 Python 解释器：${python}` : `无法启动邮件查询：${error.message}`,
      )))
    })
    child.on('close', (code) => {
      const text = stdout.trim()
      if (text === '') {
        finish(() => reject(new MailError(
          'parse',
          `邮件查询没有输出（退出码 ${code ?? 'null'}）${stderr.trim() === '' ? '' : `：${stderr.trim()}`}`,
        )))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        finish(() => reject(new MailError('parse', `邮件查询输出不是 JSON：${text.slice(0, 200)}`)))
        return
      }
      if (parsed === null || typeof parsed !== 'object') {
        finish(() => reject(new MailError('parse', '邮件查询输出不是对象')))
        return
      }
      const record = parsed as Record<string, unknown>
      if (record.ok === false) {
        const message = typeof record.message === 'string' ? record.message : '邮件查询失败'
        finish(() => reject(new MailError(errorCode(record.code), message)))
        return
      }
      finish(() => resolve(record))
    })

    child.stdin.end(JSON.stringify(payload))
  })
}

export async function queryMail(
  request: MailSearchRequest | MailLookupRequest | MailReadRequest | MailArchiveRequest | MailFolderCountRequest | MailDraftRequest | MailSendRequest | MailAttachmentRequest,
  options: QueryMailOptions & { action: 'search' | 'lookup' | 'read' | 'archive' | 'count' | 'draft' | 'send' | 'attachment' },
): Promise<Record<string, unknown>> {
  return runScript({ action: options.action, account: options.account, request }, options)
}

/** 单封规整：缺字段按安全默认值，一封坏数据不废掉整次查询。 */
function normalizeLookupItem(raw: unknown): MailLookupItem {
  const record = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    uid: Number(record.uid ?? 0),
    date: String(record.date ?? ''),
    from: String(record.from ?? ''),
    subject: String(record.subject ?? ''),
    text: String(record.text ?? ''),
    truncated: record.truncated === true,
    attachments: Array.isArray(record.attachments)
      ? record.attachments as MailAttachmentInfo[]
      : [],
  }
}

/** Slice S-Z：一次登录里搜索 + 读前 N 封；只读，不发、不删、不标已读。 */
export async function lookupMail(
  request: MailLookupRequest,
  options: QueryMailOptions,
): Promise<MailLookupResult> {
  const result = await queryMail(request, { ...options, action: 'lookup' })
  return {
    query: String(result.query ?? request.query ?? ''),
    total: Number(result.total ?? 0),
    scanned: Number(result.scanned ?? 0),
    skipped: Number(result.skipped ?? 0),
    items: Array.isArray(result.items) ? result.items.map(normalizeLookupItem) : [],
  }
}

export async function searchMail(
  request: MailSearchRequest,
  options: QueryMailOptions,
): Promise<MailSearchResult> {
  const result = await queryMail(request, { ...options, action: 'search' })
  return {
    mailbox: String(result.mailbox ?? 'INBOX'),
    total: Number(result.total ?? 0),
    scanned: Number(result.scanned ?? 0),
    localFilter: result.localFilter === true,
    messages: Array.isArray(result.messages) ? result.messages as MailMessageSummary[] : [],
  }
}

export async function archiveMail(
  request: MailArchiveRequest,
  options: QueryMailOptions,
): Promise<MailArchiveResult> {
  const result = await queryMail(request, { ...options, action: 'archive' })
  return {
    folder: String(result.folder ?? request.folder),
    moved: Number(result.moved ?? 0),
    uids: Array.isArray(result.uids) ? result.uids as number[] : [],
  }
}

export async function countMailFolder(
  request: MailFolderCountRequest,
  options: QueryMailOptions,
): Promise<MailFolderCountResult> {
  const result = await queryMail(request, { ...options, action: 'count' })
  return {
    folder: String(result.folder ?? request.folder ?? ''),
    count: Number(result.count ?? 0),
  }
}

export async function draftMail(
  request: MailDraftRequest,
  options: QueryMailOptions,
): Promise<MailDraftResult> {
  const result = await queryMail(request, { ...options, action: 'draft' })
  return {
    folder: String(result.folder ?? request.folder ?? ''),
    to: String(result.to ?? request.to),
    subject: String(result.subject ?? request.subject),
    messageId: String(result.messageId ?? ''),
  }
}

export async function sendMail(
  request: MailSendRequest,
  options: QueryMailOptions,
): Promise<MailSendResult> {
  const result = await queryMail(request, { ...options, action: 'send' })
  return {
    to: String(result.to ?? request.to),
    subject: String(result.subject ?? request.subject),
    messageId: String(result.messageId ?? ''),
    sentFolder: String(result.sentFolder ?? request.folder ?? ''),
    appended: result.appended === true,
    warning: typeof result.warning === 'string' ? result.warning : '',
    cc: Array.isArray(result.cc) ? (result.cc as string[]) : request.cc ?? [],
    inReplyTo: String(result.inReplyTo ?? request.inReplyTo ?? ''),
  }
}

export async function readMail(
  request: MailReadRequest,
  options: QueryMailOptions,
): Promise<MailReadResult> {
  const result = await queryMail(request, { ...options, action: 'read' })
  return {
    uid: Number(result.uid ?? request.uid),
    date: String(result.date ?? ''),
    from: String(result.from ?? ''),
    to: String(result.to ?? ''),
    subject: String(result.subject ?? ''),
    text: String(result.text ?? ''),
    truncated: result.truncated === true,
    attachments: Array.isArray(result.attachments)
      ? result.attachments as MailAttachmentInfo[]
      : [],
  }
}

/** 下载一个附件到 `saveDir`；只读邮箱 + 本地落盘，不发送、不移动、不删除。 */
export async function downloadMailAttachment(
  request: MailAttachmentRequest,
  options: QueryMailOptions,
): Promise<MailAttachmentResult> {
  const result = await queryMail(request, { ...options, action: 'attachment' })
  const path = typeof result.path === 'string' ? result.path.trim() : ''
  if (path === '') throw new MailError('parse', '邮件附件下载没有返回落盘路径')
  const sizeBytes = Number(result.sizeBytes)
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0) {
    throw new MailError('parse', `邮件附件大小无效：${String(result.sizeBytes)}`)
  }
  const name = typeof result.name === 'string' && result.name.trim() !== ''
    ? result.name.trim()
    : basename(path)
  return { uid: Number(result.uid ?? request.uid), name, path, sizeBytes }
}
