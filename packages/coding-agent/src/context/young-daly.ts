/**
 * Young-Daly optimal verification interval:
 *   k* = 0.5 * (sqrt(c_v^2 + 4 * c_v / beta) - c_v)
 * where `verificationCost` (c_v) is the relative verification cost in steps and
 * `beta = -ln(1 - perStepFailureRate)` is derived from the per-step failure rate epsilon
 * (`arXiv:2610.02488`). Returns null for invalid parameters.
 */
function computeYoungDalyOptimalInterval(
  verificationCost: number,
  perStepFailureRate: number
): number | null {
  if (
    !Number.isFinite(verificationCost) ||
    !Number.isFinite(perStepFailureRate) ||
    verificationCost <= 0 ||
    perStepFailureRate <= 0 ||
    perStepFailureRate >= 1
  ) {
    return null
  }
  const beta = -Math.log(1 - perStepFailureRate)
  if (!Number.isFinite(beta) || beta <= 0) return null
  const optimal =
    0.5 *
    (Math.sqrt(verificationCost * verificationCost + (4 * verificationCost) / beta) -
      verificationCost)
  return Number.isFinite(optimal) && optimal > 0 ? optimal : null
}

export { computeYoungDalyOptimalInterval }
