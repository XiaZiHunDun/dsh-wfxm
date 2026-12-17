/**
 * Feishu IM send (S-AW, docs/34 §四 `im.send`).
 *
 * One job: deliver a plain-text message to an **explicitly addressed** target —
 * `chat_id` (oc_…) or `open_id` (ou_…). Names are never resolved here: the bot
 * has no `im:chat:readonly` scope, so it cannot list the chats it belongs to.
 * A sentence like「给团队发消息」therefore has to come back with a readable
 * error; the model then asks the owner for the address with `[[NEED_INPUT]]`.
 *
 * Credentials reuse the host seam (`DSH_WFXM_FEISHU_CONFIG` /
 * `DSH_WFXM_CREDENTIALS`, falling back to the `~/.dsh` dsh-im config and
 * credential store). Read-only resolution; nothing is logged or echoed.
 */

import {
  FEISHU_TEXT_SEGMENT_LIMIT,
  classifyFeishuError,
  createLarkClient,
  loadFeishuCredentials,
  type FeishuClientLike,
} from '@dsh-wfxm/feishu'

export type ImErrorCode = 'protocol' | 'config' | 'approval' | 'send'

export class ImError extends Error {
  constructor(readonly code: ImErrorCode, message: string) {
    super(message)
    this.name = 'ImError'
  }
}

export interface ImCredentials {
  readonly appId: string
  readonly appSecret: string
  readonly domain: string | null
}

export type ImCredentialsResult =
  | { readonly ok: true; readonly credentials: ImCredentials }
  | { readonly ok: false; readonly message: string }

/** Feishu's own text ceiling; longer text is rejected instead of split. */
export const MAX_IM_TEXT = FEISHU_TEXT_SEGMENT_LIMIT

export type ImReceiveIdType = 'chat_id' | 'open_id'

export interface ImSendRequest {
  readonly receiveId: string
  readonly receiveIdType: ImReceiveIdType
  readonly text: string
  /** Feishu dedup key: the same uuid within an hour is delivered once. */
  readonly uuid: string
}

export interface ImSendResult {
  readonly receiveId: string
  readonly receiveIdType: ImReceiveIdType
  readonly messageId: string
  readonly uuid: string
}

/**
 * Resolve the bot credentials. `DSH_WFXM_FEISHU_CONFIG` / `DSH_WFXM_CREDENTIALS`
 * are the production seam (serve.mjs exports them into the task child), the
 * dsh-im defaults apply on a developer machine.
 */
export function readImCredentials(options?: {
  env?: NodeJS.ProcessEnv
  configPath?: string
  credentialsPath?: string
}): ImCredentialsResult {
  const env = options?.env ?? process.env
  const configPath = options?.configPath ?? env.DSH_WFXM_FEISHU_CONFIG
  const credentialsPath = options?.credentialsPath ?? env.DSH_WFXM_CREDENTIALS
  try {
    const credentials = loadFeishuCredentials({
      ...configPath === undefined || configPath === '' ? {} : { configPath },
      ...credentialsPath === undefined || credentialsPath === '' ? {} : { credentialsPath },
    })
    return {
      ok: true,
      credentials: {
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain: credentials.domain,
      },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `未配置可用的飞书应用：${message}` }
  }
}

/** Thin seam so tests never import the SDK. */
export async function createImClient(credentials: ImCredentials): Promise<FeishuClientLike> {
  return createLarkClient(credentials)
}

/** Map any SDK/API failure onto one readable send error (never a silent no-op). */
function sendFailure(error: unknown): ImError {
  const classified = classifyFeishuError(error)
  return new ImError('send', `消息发送失败（${classified.code}）：${classified.detail}`)
}

/** Send one text message; a non-zero `{code, msg}` body fails like a throw. */
export async function sendImMessage(
  request: ImSendRequest,
  options: { readonly client: FeishuClientLike },
): Promise<ImSendResult> {
  let response: unknown
  try {
    response = await options.client.im.v1.message.create({
      params: { receive_id_type: request.receiveIdType },
      data: {
        receive_id: request.receiveId,
        msg_type: 'text',
        content: JSON.stringify({ text: request.text }),
        uuid: request.uuid,
      },
    })
  } catch (error) {
    throw sendFailure(error)
  }

  const body = response as { code?: unknown; msg?: unknown; data?: { message_id?: unknown } } | null
  if (body !== null && typeof body === 'object' && typeof body.code === 'number' && body.code !== 0) {
    throw sendFailure(body)
  }
  const messageId = body?.data?.message_id
  if (typeof messageId !== 'string' || messageId === '') {
    throw new ImError('send', '消息发送失败：飞书没有返回 message_id')
  }
  return {
    receiveId: request.receiveId,
    receiveIdType: request.receiveIdType,
    messageId,
    uuid: request.uuid,
  }
}
