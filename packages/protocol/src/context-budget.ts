const DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48_000
const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384

/**
 * Estimated input space after reserving output. An unknown window has no model limit.
 * Pi's fixed reserve would consume a small window, so cap the default at a quarter.
 * See docs/architecture/evaluation-and-verification.md for the small-window compaction probe.
 */
function resolveModelInputLimit(
  contextWindow?: number,
  reserveTokens?: number
): number | undefined {
  if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    return undefined
  }
  const reserve =
    reserveTokens !== undefined && Number.isFinite(reserveTokens) && reserveTokens >= 0
      ? reserveTokens
      : Math.min(DEFAULT_COMPACTION_RESERVE_TOKENS, Math.ceil(contextWindow / 4))
  return Math.max(1, contextWindow - reserve)
}

export {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  resolveModelInputLimit
}
