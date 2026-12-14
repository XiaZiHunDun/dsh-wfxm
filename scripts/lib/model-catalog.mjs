/**
 * Provider/model choices for the interactive wizard (docs/31 §4.4).
 *
 * dsh already owns the wire endpoints: a role is `provider` + `model` (+ an
 * optional `baseUrl` for gateways it does not know). So the wizard must not ask
 * users to spell raw provider ids or invent base URLs. This catalog carries the
 * labels, key refs and curated model names the menus render; anything missing
 * can still be typed by hand.
 *
 * Keep the model lists short and stable. They are suggestions, not a whitelist:
 * `openai`, `anthropic` and `deepseek-*` ids move faster than this file.
 */

export const MODEL_PROVIDERS = [
  {
    id: 'deepseek-official',
    label: 'DeepSeek 官方',
    apiKeyRef: 'DEEPSEEK_API_KEY',
    keyHint: 'platform.deepseek.com → API keys',
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', label: 'deepseek-flash（快，默认）' },
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro（强）' },
      { id: 'deepseek-chat', label: 'deepseek-chat' },
      { id: 'deepseek-reasoner', label: 'deepseek-reasoner（推理）' },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    apiKeyRef: 'OPENAI_API_KEY',
    keyHint: 'platform.openai.com → API keys',
    defaultModel: 'gpt-4.1',
    models: [
      { id: 'gpt-4.1', label: 'gpt-4.1（默认）' },
      { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini（快/便宜）' },
      { id: 'o3', label: 'o3（推理）' },
      { id: 'o4-mini', label: 'o4-mini' },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    apiKeyRef: 'ANTHROPIC_API_KEY',
    keyHint: 'console.anthropic.com → API keys',
    defaultModel: 'claude-sonnet-4-5',
    models: [
      { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5（默认）' },
      { id: 'claude-opus-4-5', label: 'claude-opus-4-5（强）' },
      { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5（快）' },
    ],
  },
]

/** Image providers the media plugin knows how to speak to. */
export const MEDIA_PROVIDERS = [
  {
    id: 'minimax',
    label: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com',
    keyHint: 'platform.minimaxi.com → API 密钥',
    imageModels: ['image-01', 'image-01-live'],
    understandModels: ['MiniMax-M3', 'MiniMax-VL-01'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    keyHint: 'platform.openai.com → API keys',
    imageModels: ['gpt-image-1', 'gpt-image-1-mini', 'dall-e-3'],
    understandModels: ['gpt-4.1-mini', 'gpt-4o-mini'],
  },
  {
    id: 'google',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    keyHint: 'aistudio.google.com → API keys',
    imageModels: ['gemini-2.5-flash-image', 'imagen-4.0-generate-001'],
    understandModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'openai-compatible',
    label: '自定义 OpenAI 兼容网关',
    baseUrl: '',
    keyHint: '按你的网关文档',
    imageModels: ['gpt-image-1', 'dall-e-3'],
    understandModels: ['gpt-4.1-mini', 'gpt-4o-mini'],
  },
]

const CUSTOM = '__custom__'

export function findModelProvider(id) {
  return MODEL_PROVIDERS.find((provider) => provider.id === id) ?? null
}

export function findMediaProvider(id) {
  return MEDIA_PROVIDERS.find((provider) => provider.id === id) ?? null
}

/** `openrouter` → `OPENROUTER_API_KEY`; known ids keep their documented ref. */
export function keyRefFor(providerId) {
  const known = findModelProvider(providerId)
  if (known) return known.apiKeyRef
  const normalized = String(providerId).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  return normalized.endsWith('_API_KEY') ? normalized : `${normalized}_API_KEY`
}

/**
 * Numbered provider menu. A detected provider outside the short list is shown
 * first so re-runs default to the current configuration instead of resetting it.
 */
export function providerMenuOptions(currentId = '') {
  const options = MODEL_PROVIDERS.map((provider) => ({
    value: provider.id,
    label: `${provider.label}（${provider.id}）`,
    hint: provider.keyHint,
  }))
  if (currentId && !findModelProvider(currentId)) {
    options.unshift({ value: currentId, label: `当前配置（${currentId}）`, hint: '上次选择' })
  }
  options.push({ value: CUSTOM, label: '其他 / 自定义 provider', hint: '手动输入 provider id' })
  return options
}

export function modelMenuOptions(providerId) {
  const provider = findModelProvider(providerId)
  const models = provider?.models ?? []
  return [
    ...models.map((model) => ({ value: model.id, label: model.label })),
    { value: CUSTOM, label: '手动输入模型名', hint: '推荐列表没有时选这项' },
  ]
}

export function defaultModelFor(providerId) {
  return findModelProvider(providerId)?.defaultModel ?? ''
}

export function mediaProviderMenuOptions(currentId = '') {
  const options = MEDIA_PROVIDERS.map((provider) => ({
    value: provider.id,
    label: `${provider.label}（${provider.id}）`,
    hint: provider.baseUrl ? provider.baseUrl : '需要填写 baseUrl',
  }))
  if (currentId && !findMediaProvider(currentId)) {
    options.unshift({ value: currentId, label: `当前配置（${currentId}）`, hint: '上次选择' })
  }
  return options
}

export function mediaModelMenuOptions(providerId, kind) {
  const provider = findMediaProvider(providerId)
  const models = kind === 'image' ? provider?.imageModels ?? [] : provider?.understandModels ?? []
  return [
    ...models.map((model) => ({ value: model, label: model })),
    { value: CUSTOM, label: '手动输入模型名' },
  ]
}

/** Only a gateway dsh does not know needs a base URL. */
export function mediaNeedsBaseUrl(providerId) {
  return providerId === 'openai-compatible'
}

export { CUSTOM as CUSTOM_CHOICE }
