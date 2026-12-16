/**
 * 生活项目与食材清单工具（S-T）。
 *
 * `life_project_create` / `life_project_list`：项目 = 本地步骤清单，**不建可执行任务**、
 * 不碰仓库；`pantry_add` / `pantry_list` / `pantry_consume`：本地食材库存，不做菜、
 * 不自动采购、不接购物或比价平台。五个工具都不请求审批（无外部副作用）。
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHomeStore, defaultHomeDbPath, type HomeStore } from './store.js'
import {
  HomeError,
  addPantryItem,
  consumePantry,
  createProject,
  listPantry,
  listProjects,
  renderPantry,
  renderPantryAdded,
  renderPantryConsumed,
  renderProjectCreated,
  renderProjects,
  validateAddPantryArgs,
  validateConsumeArgs,
  validateCreateProjectArgs,
  validateListPantryArgs,
} from './query.js'

export const name = 'dsh-wfxm-home'

/** Host services this plugin consumes. */
export const inject = ['tools']

/** Risk baseline and owning port per tool, consumed by the startup self-check. */
export const HOME_TOOL_RISK = {
  life_project_create: 'R1',
  life_project_list: 'R0',
  pantry_add: 'R1',
  pantry_list: 'R0',
  pantry_consume: 'R1',
} as const

export const HOME_TOOL_PORT = 'Home'

export interface ContextLike {
  tools?: { register(tool: unknown): void }
  logger?: { info?(message: string): void; warn?(message: string): void }
}

export interface HomeToolsDeps {
  /** Tests pin the store; production opens `DSH_WFXM_DB` lazily. */
  store?: () => HomeStore
  /** Tests pin "now"; production uses the wall clock. */
  now?: () => Date
}

const NULLABLE_STRING = { oneOf: [{ type: 'string' }, { type: 'null' }] } as const
const NULLABLE_NUMBER = { oneOf: [{ type: 'number' }, { type: 'null' }] } as const

const STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    position: { type: 'number', required: true },
    text: { type: 'string', required: true },
  },
} as const

const PROJECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    projectId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    steps: { type: 'array', required: true, items: STEP_SCHEMA },
  },
} as const

const PROJECT_CREATED_SCHEMA = PROJECT_SCHEMA

const PROJECTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    projects: { type: 'array', required: true, items: PROJECT_SCHEMA },
  },
} as const

const PANTRY_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    quantity: { type: 'number', required: true },
    unit: { type: 'string', required: true },
    expiresOn: { ...NULLABLE_STRING, required: true },
  },
} as const

const PANTRY_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    quantity: { type: 'number', required: true },
    unit: { type: 'string', required: true },
    expiresOn: { ...NULLABLE_STRING, required: true },
    daysLeft: { ...NULLABLE_NUMBER, required: true },
    expired: { type: 'boolean', required: true },
  },
} as const

const PANTRY_LIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    today: { type: 'string', required: true },
    items: { type: 'array', required: true, items: PANTRY_VIEW_SCHEMA },
  },
} as const

const PANTRY_CONSUMED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    quantity: { type: 'number', required: true },
    removed: { type: 'boolean', required: true },
  },
} as const

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function registerHomeTools(ctx: ContextLike, deps: HomeToolsDeps = {}): void {
  const registry = ctx.tools
  if (registry === undefined) {
    throw new Error('home: ctx.tools is missing; mount the plugin in a scope that owns the tools registry')
  }

  // Slice CF (P2-2): schema + risk + port are mandatory on every tool.
  const register = (tool: ToolDefinition): void => {
    if (tool.name === '' || tool.description === undefined || tool.description === ''
      || tool.parameters === undefined) {
      throw new Error(`home: tool ${tool.name || '(unnamed)'} has no schema`)
    }
    if ((HOME_TOOL_RISK as Record<string, string | undefined>)[tool.name] === undefined) {
      throw new Error(`home: tool ${tool.name} has no risk baseline`)
    }
    if ((HOME_TOOL_PORT as string) === '') throw new Error(`home: tool ${tool.name} has no port`)
    registry.register(tool)
  }
  const now = deps.now ?? (() => new Date())

  let store: HomeStore | null = null
  const storeOf = deps.store ?? (() => {
    if (store === null) {
      try {
        store = createHomeStore(defaultHomeDbPath())
      } catch (error) {
        throw new HomeError('home-store', `本地生活库不可用：${messageOf(error)}`)
      }
    }
    return store
  })

  register(defineTool({
    name: 'life_project_create',
    description: 'Create one life project in the server-side SQLite store: a named local checklist of 1..20 steps. This is a local checklist, does not create executable tasks, does not touch any repository and nothing is sent anywhere.',
    parameters: {
      name: { type: 'string', required: true, description: 'Project name such as 搬家, up to 60 characters.' },
      steps: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Ordered steps, 1..20 items, each 1..120 characters.',
      },
    },
    output: {
      schema: PROJECT_CREATED_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderProjectCreated({
          projectId: value.projectId,
          name: value.name,
          steps: value.steps.map((step) => ({ position: step.position, text: step.text })),
        }),
      }],
    },
    async execute(args) {
      const request = validateCreateProjectArgs(args as Record<string, unknown>)
      const created = createProject(request, { store: storeOf() })
      // 步骤按写入顺序回显：position 从 0 递增，与库里的主键一致。
      return {
        projectId: created.projectId,
        name: created.name,
        steps: request.steps.map((text, position) => ({ position, text })),
      }
    },
  }))

  register(defineTool({
    name: 'life_project_list',
    description: 'List local life projects with their ordered steps (local SQLite). Read-only: never writes anything, never creates tasks; these are checklists, not executable work.',
    parameters: {},
    output: {
      schema: PROJECTS_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderProjects(value.projects.map((project) => ({
          projectId: project.projectId,
          name: project.name,
          steps: project.steps.map((step) => ({ position: step.position, text: step.text })),
        }))),
      }],
    },
    async execute() {
      const projects = listProjects({ store: storeOf() })
      return {
        projects: projects.map((project) => ({
          projectId: project.projectId,
          name: project.name,
          steps: project.steps.map((step) => ({ position: step.position, text: step.text })),
        })),
      }
    },
  }))

  register(defineTool({
    name: 'pantry_add',
    description: 'Record one pantry item in the server-side inventory (local SQLite): name, quantity, unit and an optional expiry date. Only records what is already at home; no shopping, ordering, payment or price lookup happens.',
    parameters: {
      name: { type: 'string', required: true, description: 'Item name such as 牛奶, up to 60 characters.' },
      quantity: { type: 'number', required: true, description: 'Amount greater than 0 and at most 1000000.' },
      unit: { type: 'string', description: 'Unit such as 盒 / 个 / 袋, up to 16 characters; default 份.' },
      expiresOn: { type: 'string', description: 'Expiry date YYYY-MM-DD (Asia/Shanghai); omitted when unknown.' },
    },
    output: {
      schema: PANTRY_ITEM_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderPantryAdded({
          name: value.name,
          quantity: value.quantity,
          unit: value.unit,
          expiresOn: value.expiresOn,
        }),
      }],
    },
    async execute(args) {
      const request = validateAddPantryArgs(args as Record<string, unknown>)
      const created = addPantryItem(request, { store: storeOf() })
      return {
        itemId: created.itemId,
        name: created.name,
        quantity: created.quantity,
        unit: created.unit,
        expiresOn: created.expiresOn,
      }
    },
  }))

  register(defineTool({
    name: 'pantry_list',
    description: 'List pantry items from the local SQLite inventory with days left until expiry (Asia/Shanghai natural days, may be negative, null when no expiry date). Read-only: returns checklist data only; it does not cook, plan meals, buy or order anything, so any suggestion has to be written by the model from this data.',
    parameters: {
      expiringDays: {
        type: 'integer',
        description: 'Keep only items expiring within N days from today (1..365), already expired included; omitted lists everything.',
      },
    },
    output: {
      schema: PANTRY_LIST_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderPantry({ today: value.today, items: value.items.map((item) => ({
          itemId: item.itemId,
          name: item.name,
          quantity: item.quantity,
          unit: item.unit,
          expiresOn: item.expiresOn,
          daysLeft: item.daysLeft,
          expired: item.expired,
        })) }),
      }],
    },
    async execute(args) {
      const request = validateListPantryArgs(args as Record<string, unknown>)
      return listPantry(request, { store: storeOf(), now })
    },
  }))

  register(defineTool({
    name: 'pantry_consume',
    description: 'Take part of one pantry item out of the local SQLite inventory, matched by name (case-insensitive, must be unique). The row is deleted when nothing is left. No other side effect: nothing is bought, sent or cooked.',
    parameters: {
      name: { type: 'string', required: true, description: 'Item name such as 牛奶, matched case-insensitively.' },
      quantity: { type: 'number', description: 'Amount to take out, greater than 0; default 1.' },
    },
    output: {
      schema: PANTRY_CONSUMED_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderPantryConsumed(value.name, value.quantity, value.removed),
      }],
    },
    async execute(args) {
      const request = validateConsumeArgs(args as Record<string, unknown>)
      const result = consumePantry(request, { store: storeOf() })
      return {
        itemId: result.item.itemId,
        name: result.item.name,
        quantity: result.item.quantity,
        removed: result.removed,
      }
    },
  }))
}

export function apply(ctx: ContextLike): void {
  registerHomeTools(ctx)
  ctx.logger?.info?.('[home] local home tools registered (life_project_create, life_project_list, pantry_add, pantry_list, pantry_consume)')
}
