/**
 * docs/25 C-5: image budget estimation.
 *
 * dsh's `image-offload` performs the actual eviction; this module makes the
 * budget observable and testable so a multi-image turn cannot silently blow the
 * context. It does not move bytes by itself.
 */

export interface ImageSize {
  width: number
  height: number
}

export interface ImageBudgetResult {
  /** Estimated tokens for every image, in input order (oldest first). */
  perImage: number[]
  totalTokens: number
  overBudget: boolean
  /** How many oldest images must be evicted to get back under budget. */
  evictCount: number
  advice: string | null
}

/** Default per-turn image budget (a large image is ~1.3k tokens by this rule). */
export const DEFAULT_IMAGE_BUDGET_TOKENS = 4_000

/**
 * Anthropic-style estimate: ~750 pixels per token. Invalid sizes contribute 0
 * so a broken attachment never crashes the reporting path.
 */
export function estimateImageTokens(size: ImageSize): number {
  const { width, height } = size
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0
  return Math.ceil((width * height) / 750)
}

/**
 * Total budget and how many oldest images would need eviction. Images are
 * ordered oldest-first, so eviction always drops from the front.
 */
export function imageBudget(
  images: readonly ImageSize[],
  budgetTokens = DEFAULT_IMAGE_BUDGET_TOKENS,
): ImageBudgetResult {
  const perImage = images.map(estimateImageTokens)
  const totalTokens = perImage.reduce((sum, tokens) => sum + tokens, 0)
  let remaining = totalTokens
  let evictCount = 0
  while (remaining > budgetTokens && evictCount < perImage.length) {
    remaining -= perImage[evictCount]
    evictCount += 1
  }
  const overBudget = totalTokens > budgetTokens
  return {
    perImage,
    totalTokens,
    overBudget,
    evictCount,
    advice: overBudget
      ? `evict the ${evictCount} oldest image(s) and keep a file_ref locator instead of the bytes`
      : null,
  }
}
