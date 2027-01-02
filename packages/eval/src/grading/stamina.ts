import type { StaminaSurvivalMetrics } from '../contracts'

/**
 * Computes multi-turn endurance metrics from per-turn regression test outcomes (`true` = pass,
 * `false` = regression/fail). Returns `survivedAllTurns: false` on an empty input array to avoid
 * vacuous passes.
 */
function computeStaminaSurvivalMetrics(
  turnTestResults: readonly boolean[]
): StaminaSurvivalMetrics {
  const totalTurns = turnTestResults.length
  let passedTurns = 0
  let turnsBeforeFirstRegression = totalTurns
  let sawFailure = false

  for (let index = 0; index < totalTurns; index += 1) {
    if (turnTestResults[index]) {
      passedTurns += 1
    } else if (!sawFailure) {
      sawFailure = true
      turnsBeforeFirstRegression = index
    }
  }

  return {
    totalTurns,
    passedTurns,
    turnsBeforeFirstRegression,
    survivedAllTurns: totalTurns > 0 && passedTurns === totalTurns
  }
}

export { computeStaminaSurvivalMetrics, type StaminaSurvivalMetrics }
