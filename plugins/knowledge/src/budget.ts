/**
 * docs/25 D-3: one budget for every prompt injection (facts / file snippets /
 * retrieval). Defaults follow the owner decision in docs/25 §7.1:
 *   - fact cards:  ≤ 8 rows / 1200 chars
 *   - file snippet: ≤ 3 segments / 80 lines each
 *   - retrieval injection: ≤ 20% of the model window (12000 chars fallback)
 *
 * The budget is a cap, not a reservation: callers still respect their own
 * `maxChars` when it is smaller.
 */

export interface ContextBudget {
  /** Max live fact cards injected in one turn. */
  factCount: number
  /** Max characters for the whole fact block. */
  factsChars: number
  /** Max file snippets injected in one turn. */
  fileSegments: number
  /** Max lines per file snippet. */
  fileLines: number
  /** Max characters for retrieval/search injection. */
  injectChars: number
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  factCount: 8,
  factsChars: 1_200,
  fileSegments: 3,
  fileLines: 80,
  injectChars: 12_000,
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw ?? '')
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

/** Env overrides; an invalid or out-of-range value keeps the default. */
export function readContextBudget(env: NodeJS.ProcessEnv = process.env): ContextBudget {
  return {
    factCount: boundedInt(env.DSH_WFXM_CONTEXT_FACTS, DEFAULT_CONTEXT_BUDGET.factCount, 1, 50),
    factsChars: boundedInt(env.DSH_WFXM_CONTEXT_FACTS_CHARS, DEFAULT_CONTEXT_BUDGET.factsChars, 100, 50_000),
    fileSegments: boundedInt(env.DSH_WFXM_CONTEXT_FILE_SEGMENTS, DEFAULT_CONTEXT_BUDGET.fileSegments, 1, 20),
    fileLines: boundedInt(env.DSH_WFXM_CONTEXT_FILE_LINES, DEFAULT_CONTEXT_BUDGET.fileLines, 1, 2_000),
    injectChars: boundedInt(env.DSH_WFXM_CONTEXT_INJECT_CHARS, DEFAULT_CONTEXT_BUDGET.injectChars, 200, 200_000),
  }
}
