/**
 * Picks how a decision turn is answered. Two interchangeable shapes behind one
 * interface so wiring (dev scripts, host assembly) never has to branch:
 *
 * - `sdk` (default): one resident `dsh --profile sdk` child, reused across
 *   turns. The profile mount is paid once, then each turn is just the model
 *   call (~1s instead of ~3.6s).
 * - `headless`: the slice-D path, one cold `dsh --profile headless` per turn.
 *   Kept as an escape hatch and for A/B measurement.
 */

import type { DecisionRunner } from './runner.js'
import { createDshDecisionRunner, type DshDecisionRunnerOptions } from './runner.js'
import { modelFailureOf, type ModelFailureKind } from './model-errors.js'
import {
  createDshSdkTurn,
  createSdkDecisionRunner,
  type DshSdkTurnOptions,
} from './sdk-runner.js'

export type DecisionRunnerKind = 'sdk' | 'headless'

/** A decision runner with an explicit lifecycle. */
export interface DecisionRunnerHandle extends DecisionRunner {
  /** Pay the boot cost now instead of on the first message. */
  warm(): Promise<void>
  /** Reap whatever the runner holds. Later turns reject (sdk) or no-op (headless). */
  close(): Promise<void>
}

export interface CreateDecisionRunnerOptions {
  kind?: DecisionRunnerKind | string | null
  timeoutMs?: number
  logger?: { warn?(message: string): void } | null
  /** Extra options for the resident runtime. */
  sdk?: DshSdkTurnOptions
  /** Extra options for the cold per-turn runtime. */
  headless?: DshDecisionRunnerOptions
}

export const DEFAULT_DECISION_RUNNER: DecisionRunnerKind = 'sdk'

export function createDecisionRunner(
  options: CreateDecisionRunnerOptions = {},
): DecisionRunnerHandle {
  const kind = options.kind ?? DEFAULT_DECISION_RUNNER
  if (kind !== 'sdk' && kind !== 'headless') {
    throw new Error(`unknown decision runner "${String(kind)}" (expected sdk or headless)`)
  }

  if (kind === 'headless') {
    const decide = createDshDecisionRunner({
      ...options.headless,
      ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    })
    return Object.assign(decide, {
      warm: async (): Promise<void> => undefined,
      close: async (): Promise<void> => undefined,
    })
  }

  return createSdkDecisionRunner({
    createTurn: () => createDshSdkTurn(options.sdk ?? {}),
    ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    ...options.logger === undefined ? {} : { logger: options.logger },
  })
}

export interface ModelFallbackOptions {
  logger?: { warn?(message: string): void } | null
  /** Failure kinds that trigger the fallback; defaults to quota only. */
  kinds?: readonly ModelFailureKind[]
  /** How long to skip the failed primary route before probing it again. */
  cooldownMs?: number
  /** Clock seam for tests; defaults to Date.now. */
  now?: () => number
}

/**
 * Front-desk quota degradation (docs/25 B-6): when the primary route fails
 * with a matching model failure, retry the same turn on the fallback route.
 * The fallback runtime starts lazily, so normal turns never pay for a second
 * warm child; `close()` still reaps both.
 *
 * The fallback uses its own persisted session suffix: a session created under
 * the failed route must not be resumed with a different provider/model, while
 * the decision prompt already carries the recent conversation history.
 */
export function createFallbackDecisionRunner(
  primary: DecisionRunnerHandle,
  fallback: DecisionRunnerHandle,
  options: ModelFallbackOptions = {},
): DecisionRunnerHandle {
  const kinds = new Set(options.kinds ?? ['model-quota'])
  const cooldownMs = options.cooldownMs ?? 60_000
  const now = options.now ?? Date.now
  let skipPrimaryUntil = 0
  const decide: DecisionRunner = async (prompt, sessionKey) => {
    const fallbackKey = sessionKey === undefined ? undefined : `${sessionKey}:fallback`
    if (now() < skipPrimaryUntil) return await fallback(prompt, fallbackKey)
    try {
      return await primary(prompt, sessionKey)
    } catch (error) {
      const failure = modelFailureOf(error)
      if (failure === null || !kinds.has(failure.kind)) throw error
      skipPrimaryUntil = now() + cooldownMs
      options.logger?.warn?.(`model-fallback: primary ${failure.kind}; retrying on fallback route`)
      return await fallback(prompt, fallbackKey)
    }
  }
  return Object.assign(decide, {
    warm: async (): Promise<void> => {
      await primary.warm()
    },
    close: async (): Promise<void> => {
      await Promise.allSettled([primary.close(), fallback.close()])
    },
  })
}
