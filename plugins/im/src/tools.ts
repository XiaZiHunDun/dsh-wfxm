/**
 * Model-facing IM tool (S-AW): `im_send` — one plain-text Feishu message, R3.
 *
 * The recipient must be an explicit address (`chat_id` / `open_id`): this
 * deployment has no chat-directory scope, so「团队」「同行人」cannot be resolved
 * to a conversation. Missing or ambiguous addressing fails closed with a
 * readable error instead of guessing a target.
 *
 * S-AX: every successful send appends one row to the local ledger so the task's
 * `im_sent` assertion has a read-only proof (see `ledger.ts`).
 */

import { randomUUID } from 'node:crypto'

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FeishuClientLike } from '@dsh-wfxm/feishu'
import {
  MAX_IM_TEXT,
  ImError,
  createImClient,
  readImCredentials,
  sendImMessage,
  type ImCredentialsResult,
  type ImReceiveIdType,
  type ImSendRequest,
  type ImSendResult,
} from './send.js'
import { recordImSend, type ImSendLedgerEntry } from './ledger.js'

export const name = 'dsh-wfxm-im'

/** Host services this plugin consumes. */
export const inject = ['tools']

/** Risk baseline per tool, consumed by the startup self-check. */
export const IM_TOOL_RISK = {
  im_send: 'R3',
} as const

export const IM_TOOL_PORT = 'IM'

interface ApprovalServiceLike {
  request(req: {
    agent: unknown
    toolName: string
    callId: string
    reason: string
    signal?: AbortSignal
  }): Promise<string>
}

interface ExecutionContextLike {
  agent?: unknown
  callId: string
  signal?: AbortSignal
}

export interface ContextLike {
  tools?: { register(tool: unknown): void }
  get?(name: string): unknown
  logger?: { info?(message: string): void; warn?(message: string): void }
}

export interface ImSendArgs {
  readonly receiveId: string
  readonly receiveIdType: ImReceiveIdType
  readonly text: string
  readonly uuid: string
}

export interface ImToolsDeps {
  /** Tests pin credentials; production reads the host env / `~/.dsh`. */
  credentials?: () => ImCredentialsResult
  /** Tests pin the client; production derives it from the credentials. */
  client?: () => Promise<FeishuClientLike>
  /** Tests pin the transport call; production uses the SDK message API. */
  send?: (request: ImSendRequest, options: { client: FeishuClientLike }) => Promise<ImSendResult>
  /** Tests pin the approval service; production reads `ctx.get('approval')`. */
  approval?: () => ApprovalServiceLike | undefined
  /** Tests pin the idempotency key; production uses `crypto.randomUUID()`. */
  uuid?: () => string
  /** Tests pin the task id; production reads `DSH_WFXM_TASK_ID` from the env. */
  taskId?: () => string | undefined
  /** Tests pin the ledger sink; production appends to the local JSONL ledger. */
  record?: (entry: ImSendLedgerEntry) => void
}

/** `chat_id` starts with `oc_`, `open_id` with `ou_`; anything else is refused. */
const ID_RE = /^[A-Za-z0-9_]{3,80}$/
const UUID_RE = /^[A-Za-z0-9-]{1,50}$/
const NUL_RE = /\u0000/

function parseAddress(value: unknown, kind: ImReceiveIdType): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ImError('protocol', `${kind} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const prefix = kind === 'chat_id' ? 'oc_' : 'ou_'
  if (!ID_RE.test(trimmed) || !trimmed.startsWith(prefix)) {
    throw new ImError(
      'protocol',
      `${kind} 格式不对：应以 ${prefix} 开头的会话/用户 id，例如 ${prefix}…；`
      + '只知道「团队」这类名称时，用 [[NEED_INPUT]] 问 owner 要具体地址',
    )
  }
  return trimmed
}

/**
 * Exactly one address is required. 「团队」「同行人」这类名称不在这里猜：
 * 机器人没有群列表权限，猜一个 id 只会把消息发错人。
 */
export function validateSendArgs(
  args: Record<string, unknown>,
  options?: { uuid?: () => string },
): ImSendArgs {
  const chatId = parseAddress(args.chat_id, 'chat_id')
  const openId = parseAddress(args.open_id, 'open_id')
  if (chatId !== undefined && openId !== undefined) {
    throw new ImError('protocol', 'chat_id 与 open_id 只能给一个')
  }
  if (chatId === undefined && openId === undefined) {
    throw new ImError(
      'protocol',
      '缺少目标会话：请给 chat_id（群/会话，oc_ 开头）或 open_id（个人，ou_ 开头）；'
      + '只知道「团队」「同行人」这类名称时，用 [[NEED_INPUT]] 问 owner 要具体地址',
    )
  }

  if (typeof args.text !== 'string') throw new ImError('protocol', 'text 必须是字符串')
  const text = args.text.trim()
  if (text === '') throw new ImError('protocol', 'text 不能为空')
  if (NUL_RE.test(text)) throw new ImError('protocol', 'text 不能包含空字符')
  if (text.length > MAX_IM_TEXT) {
    throw new ImError('protocol', `text 最多 ${MAX_IM_TEXT} 字，当前 ${text.length} 字`)
  }

  let uuid: string
  if (args.uuid !== undefined && args.uuid !== null) {
    if (typeof args.uuid !== 'string' || !UUID_RE.test(args.uuid)) {
      throw new ImError('protocol', 'uuid 必须是 1..50 位字母/数字/连字符')
    }
    uuid = args.uuid
  } else {
    uuid = (options?.uuid ?? randomUUID)()
  }

  return chatId !== undefined
    ? { receiveId: chatId, receiveIdType: 'chat_id', text, uuid }
    : { receiveId: openId as string, receiveIdType: 'open_id', text, uuid }
}

const SEND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    receiveId: { type: 'string', required: true },
    receiveIdType: { type: 'string', required: true },
    messageId: { type: 'string', required: true },
    uuid: { type: 'string', required: true },
  },
} as const

function preview(text: string, limit: number): string {
  return text.replace(/\s+/g, ' ').slice(0, limit)
}

function renderSend(result: { receiveId: string; receiveIdType: string; messageId: string }): string {
  const target = result.receiveIdType === 'chat_id' ? '会话' : '个人'
  return `已发送消息到${target} ${result.receiveId}（message_id=${result.messageId}）`
}

export function registerImTools(ctx: ContextLike, deps: ImToolsDeps = {}): void {
  const registry = ctx.tools
  if (registry === undefined) {
    throw new Error('im: ctx.tools is missing; mount the plugin in a scope that owns the tools registry')
  }

  const register = (tool: ToolDefinition): void => {
    if (tool.name === '' || tool.description === undefined || tool.description === ''
      || tool.parameters === undefined) {
      throw new Error(`im: tool ${tool.name || '(unnamed)'} has no schema`)
    }
    if ((IM_TOOL_RISK as Record<string, string | undefined>)[tool.name] === undefined) {
      throw new Error(`im: tool ${tool.name} has no risk baseline`)
    }
    if ((IM_TOOL_PORT as string) === '') throw new Error(`im: tool ${tool.name} has no port`)
    registry.register(tool)
  }

  const credentialsOf = deps.credentials ?? (() => readImCredentials())
  const doSend = deps.send ?? (async (request, options) => sendImMessage(request, options))
  const approverOf = deps.approval ?? (() => ctx.get?.('approval') as ApprovalServiceLike | undefined)
  const taskIdOf = deps.taskId ?? (() => process.env.DSH_WFXM_TASK_ID)
  const recordSend = deps.record ?? ((entry: ImSendLedgerEntry) => recordImSend(entry))

  /**
   * S-AX: the ledger row is the evidence `im_sent` counts. A write failure is
   * logged and swallowed — the message is already out, and the only cost is a
   * task whose completion is refused (fail-closed), never a false "sent".
   */
  const ledger = (result: ImSendResult): void => {
    const taskId = (taskIdOf() ?? '').trim()
    if (taskId === '') return
    try {
      recordSend({
        taskId,
        receiveId: result.receiveId,
        receiveIdType: result.receiveIdType,
        messageId: result.messageId,
        uuid: result.uuid,
        sentAt: new Date().toISOString(),
      })
    } catch (error) {
      ctx.logger?.warn?.(
        `[im] send ledger write failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // One SDK client per registration (it caches the tenant token); a failure is
  // not cached so a fixed credential works on the next call.
  let pending: Promise<FeishuClientLike> | null = null
  const clientOf = deps.client ?? (async (): Promise<FeishuClientLike> => {
    if (pending === null) {
      const result = credentialsOf()
      if (!result.ok) throw new ImError('config', result.message)
      pending = createImClient(result.credentials).catch((error: unknown) => {
        pending = null
        throw error
      })
    }
    return pending
  })

  register(defineTool({
    name: 'im_send',
    description: 'Send one plain-text Feishu message to an explicit target (R3). Requires explicit user approval on every call; the approval reason echoes the target and the text preview. Provide exactly one of chat_id (oc_…, a group/conversation) or open_id (ou_…, a direct message) — names like "团队" cannot be resolved here, ask the owner instead. The text must come verbatim from the task instruction. No attachments, cards or @-mentions.',
    parameters: {
      chat_id: {
        type: 'string',
        description: 'Target conversation id (oc_…). Mutually exclusive with open_id.',
      },
      open_id: {
        type: 'string',
        description: 'Target user open id (ou_…) for a direct message. Mutually exclusive with chat_id.',
      },
      text: {
        type: 'string',
        required: true,
        description: `Plain-text message, up to ${MAX_IM_TEXT} characters; newlines are kept.`,
      },
      uuid: {
        type: 'string',
        description: 'Optional idempotency key (1..50 letters/digits/hyphen); a random one is generated when omitted.',
      },
    },
    output: {
      schema: SEND_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSend(value) }],
    },
    async execute(args, exec) {
      const request = validateSendArgs(args as Record<string, unknown>, {
        ...deps.uuid === undefined ? {} : { uuid: deps.uuid },
      })
      const client = await clientOf()
      await requireApproval(
        exec,
        approverOf(),
        `im_send: 收件人=${request.receiveIdType}:${request.receiveId}；正文=${preview(request.text, 120)}`,
      )
      const result = await doSend(request, { client })
      ledger(result)
      return result
    },
  }))
}

/** R3: no approval service, no routable agent or any outcome but `allowed-once` = no send. */
async function requireApproval(
  exec: unknown,
  approver: ApprovalServiceLike | undefined,
  reason: string,
): Promise<void> {
  if (approver === undefined) {
    throw new ImError('approval', 'im_send 需要审批，但审批服务未挂载；未发送')
  }
  const call = exec as ExecutionContextLike | undefined
  if (call?.agent === undefined) {
    throw new ImError('approval', 'im_send 需要审批，但当前没有可路由审批的会话；未发送')
  }
  const outcome = await approver.request({
    agent: call.agent,
    toolName: 'im_send',
    callId: call.callId,
    reason,
    ...call.signal === undefined ? {} : { signal: call.signal },
  })
  if (outcome !== 'allowed-once') {
    throw new ImError('approval', `im_send 未获批准（${outcome}）；未发送`)
  }
}

export function apply(ctx: ContextLike): void {
  registerImTools(ctx)
  ctx.logger?.info?.('[im] Feishu IM tool registered (im_send)')
}
