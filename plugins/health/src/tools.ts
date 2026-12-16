/**
 * 健康工具（S-L）：`health_log`（R1 本地写）/ `health_summary`（R0 只读）。
 *
 * 只写服务器本地库；不连设备、不查医院接口，也不做诊断。
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHealthStore, defaultHealthDbPath, type HealthStore } from './store.js'
import {
  HealthError,
  addHealthRecord,
  formatRecordValue,
  formatRecordedAt,
  healthKindLabel,
  renderSummary,
  summarizeHealth,
  validateLogArgs,
  validateSummaryArgs,
} from './query.js'

export const name = 'dsh-wfxm-health'

/** Host services this plugin consumes. */
export const inject = ['tools']

/** Risk baseline and owning port per tool, consumed by the startup self-check. */
export const HEALTH_TOOL_RISK = {
  health_log: 'R1',
  health_summary: 'R0',
} as const

export const HEALTH_TOOL_PORT = 'Health'

export interface ContextLike {
  tools?: { register(tool: unknown): void }
  logger?: { info?(message: string): void; warn?(message: string): void }
}

export interface HealthToolsDeps {
  /** Tests pin the store; production opens `DSH_WFXM_DB` lazily. */
  store?: () => HealthStore
  /** Tests pin "now"; production uses the wall clock. */
  now?: () => Date
}

const LOG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    recordId: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    value: { type: 'string', required: true },
    recordedAt: { type: 'string', required: true },
  },
} as const

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    from: { type: 'string', required: true },
    to: { type: 'string', required: true },
    days: { type: 'number', required: true },
    waterTotal: { type: 'number', required: true },
    waterCount: { type: 'number', required: true },
    weightLatest: { type: 'string', required: true },
    weightChange: { type: 'string', required: true },
    bloodPressureLatest: { type: 'string', required: true },
    sleepAverage: { type: 'number', required: true },
    sleepCount: { type: 'number', required: true },
    exerciseTotal: { type: 'number', required: true },
    exerciseCount: { type: 'number', required: true },
    records: { type: 'number', required: true },
  },
} as const

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function registerHealthTools(ctx: ContextLike, deps: HealthToolsDeps = {}): void {
  const registry = ctx.tools
  if (registry === undefined) {
    throw new Error('health: ctx.tools is missing; mount the plugin in a scope that owns the tools registry')
  }

  // Slice CF (P2-2): schema + risk + port are mandatory on every tool.
  const register = (tool: ToolDefinition): void => {
    if (tool.name === '' || tool.description === undefined || tool.description === ''
      || tool.parameters === undefined) {
      throw new Error(`health: tool ${tool.name || '(unnamed)'} has no schema`)
    }
    if ((HEALTH_TOOL_RISK as Record<string, string | undefined>)[tool.name] === undefined) {
      throw new Error(`health: tool ${tool.name} has no risk baseline`)
    }
    if ((HEALTH_TOOL_PORT as string) === '') throw new Error(`health: tool ${tool.name} has no port`)
    registry.register(tool)
  }
  const now = deps.now ?? (() => new Date())

  let store: HealthStore | null = null
  const storeOf = deps.store ?? (() => {
    if (store === null) {
      try {
        store = createHealthStore(defaultHealthDbPath())
      } catch (error) {
        throw new HealthError('health-store', `本地健康库不可用：${messageOf(error)}`)
      }
    }
    return store
  })

  register(defineTool({
    name: 'health_log',
    description: 'Record one health entry in the server-side log (local SQLite, no device or hospital API). Kinds: water (cups), weight (kg), blood_pressure (systolic + diastolic), sleep (hours), exercise (minutes). Not a diagnosis.',
    parameters: {
      kind: { type: 'string', required: true, enum: ['water', 'weight', 'blood_pressure', 'sleep', 'exercise'], description: 'Record kind.' },
      value: { type: 'number', required: true, description: 'Cups / kg / systolic / hours / minutes depending on kind.' },
      diastolic: { type: 'number', description: 'Diastolic pressure, required only for blood_pressure and must be lower than value.' },
      note: { type: 'string', description: 'Optional note, up to 500 characters.' },
      recordedAt: { type: 'string', description: 'ISO8601 time with offset, e.g. 2026-12-16T08:00:00+08:00; defaults to now.' },
    },
    output: {
      schema: LOG_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `已记录${healthKindLabel(value.kind)}：${value.value}（${value.recordedAt}），record_id=${value.recordId}`,
      }],
    },
    async execute(args) {
      const request = validateLogArgs(args as Record<string, unknown>, now())
      const created = addHealthRecord(request, { store: storeOf() })
      return {
        recordId: created.recordId,
        kind: created.kind,
        value: formatRecordValue(created),
        recordedAt: formatRecordedAt(created.recordedMs),
      }
    },
  }))

  register(defineTool({
    name: 'health_summary',
    description: 'Summarise health records over the last N days (Asia/Shanghai, includes today). Read-only: returns water/sleep/exercise totals, latest weight with change, and latest blood pressure; never writes anything.',
    parameters: {
      days: { type: 'number', description: 'Window length in days, 1..31, default 7.' },
    },
    output: {
      schema: SUMMARY_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSummary(value) }],
    },
    async execute(args) {
      const request = validateSummaryArgs(args as Record<string, unknown>)
      const result = summarizeHealth(request, { store: storeOf(), now })
      return {
        from: result.from,
        to: result.to,
        days: result.days,
        waterTotal: result.waterTotal,
        waterCount: result.waterCount,
        weightLatest: result.weightLatest,
        weightChange: result.weightChange,
        bloodPressureLatest: result.bloodPressureLatest,
        sleepAverage: result.sleepAverage,
        sleepCount: result.sleepCount,
        exerciseTotal: result.exerciseTotal,
        exerciseCount: result.exerciseCount,
        records: result.records,
      }
    },
  }))
}

export function apply(ctx: ContextLike): void {
  registerHealthTools(ctx)
  ctx.logger?.info?.('[health] local health tools registered (health_log, health_summary)')
}
