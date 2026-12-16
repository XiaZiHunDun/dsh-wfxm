/**
 * 前台饮水端口（Slice S-V）。
 *
 * 前台（orchestrator）只声明端口结构 `HealthPort`，本包给出实现，两个包
 * 不互相 import：这里只负责把「几杯 + 发生时刻」写成一条 `water` 记录，
 * 校验口径与 `health_log` 工具一致（1..30 杯、时间必须带时区偏移）。
 */

import { HealthError, MAX_WATER_CUPS, UNIT_BY_KIND, isOffsetDateTime } from './query.js'
import type { HealthStore } from './store.js'

/** 与 orchestrator 的 `HealthWaterView` 结构一致。 */
export interface HealthWaterView {
  recordId: string
  cups: number
  occurredAt: string
}

/** 与 orchestrator 的 `HealthPort` 结构一致。 */
export interface HealthWaterPort {
  logWater(input: { cups: number; occurredAt: string }): HealthWaterView
}

export function createHealthWaterPort(store: HealthStore): HealthWaterPort {
  return {
    logWater(input) {
      if (!Number.isInteger(input.cups) || input.cups < 1 || input.cups > MAX_WATER_CUPS) {
        throw new HealthError('protocol', `cups 必须是 1..${MAX_WATER_CUPS} 的整数`)
      }
      if (typeof input.occurredAt !== 'string' || !isOffsetDateTime(input.occurredAt)) {
        throw new HealthError(
          'protocol',
          'occurredAt 必须是带时区偏移的 ISO8601 时间（例如 2026-12-16T08:00:00+08:00）',
        )
      }
      const record = store.addRecord({
        kind: 'water',
        value: input.cups,
        unit: UNIT_BY_KIND.water,
        note: '',
        recordedAt: input.occurredAt,
      })
      return { recordId: record.recordId, cups: record.value, occurredAt: record.recordedAt }
    },
  }
}
