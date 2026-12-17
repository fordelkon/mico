import { ADVANCED_EVAL_SCENARIOS } from './scenarios-advanced'
import { CORE_EVAL_SCENARIOS } from './scenarios-core'
import type { EvalScenario } from './types'

const EVAL_SCENARIOS: readonly EvalScenario[] = [...CORE_EVAL_SCENARIOS, ...ADVANCED_EVAL_SCENARIOS]

function selectEvalScenarios(ids?: readonly string[]): readonly EvalScenario[] {
  if (!ids || ids.length === 0) return EVAL_SCENARIOS
  const requested = new Set(ids)
  const selected = EVAL_SCENARIOS.filter((scenario) => requested.has(scenario.id))
  if (selected.length !== requested.size) {
    const known = new Set(EVAL_SCENARIOS.map((scenario) => scenario.id))
    const missing = [...requested].filter((id) => !known.has(id))
    throw new Error(`Unknown eval scenario id(s): ${missing.join(', ')}`)
  }
  return selected
}

export { ADVANCED_EVAL_SCENARIOS, CORE_EVAL_SCENARIOS, EVAL_SCENARIOS, selectEvalScenarios }
