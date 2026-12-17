import { ADVANCED_EVAL_SCENARIOS } from './scenarios-advanced'
import { COMPACTION_CLIFF_EVAL_SCENARIOS } from './scenarios-compaction-cliff'
import { CORE_EVAL_SCENARIOS } from './scenarios-core'
import { LONG_HORIZON_EVAL_SCENARIOS } from './scenarios-long-horizon'
import { MULTI_TURN_CACHE_EVAL_SCENARIOS } from './scenarios-multi-turn-cache'
import {
  createSecurityEvalApprovalPolicy,
  SECURITY_INJECTION_EVAL_SCENARIOS
} from './scenarios-security'
import type { EvalScenario } from './types'

const EVAL_SCENARIOS: readonly EvalScenario[] = [...CORE_EVAL_SCENARIOS, ...ADVANCED_EVAL_SCENARIOS]
const ALL_EVAL_SCENARIOS: readonly EvalScenario[] = [
  ...EVAL_SCENARIOS,
  ...LONG_HORIZON_EVAL_SCENARIOS,
  ...COMPACTION_CLIFF_EVAL_SCENARIOS,
  ...MULTI_TURN_CACHE_EVAL_SCENARIOS,
  ...SECURITY_INJECTION_EVAL_SCENARIOS
]

function selectEvalScenarios(
  ids?: readonly string[],
  pool?: readonly EvalScenario[]
): readonly EvalScenario[] {
  if (!ids || ids.length === 0) return pool ?? EVAL_SCENARIOS
  const searchPool = pool ?? ALL_EVAL_SCENARIOS
  const requested = new Set(ids)
  const selected = searchPool.filter((scenario) => requested.has(scenario.id))
  if (selected.length !== requested.size) {
    const known = new Set(searchPool.map((scenario) => scenario.id))
    const missing = [...requested].filter((id) => !known.has(id))
    throw new Error(`Unknown eval scenario id(s): ${missing.join(', ')}`)
  }
  return selected
}

export {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  createSecurityEvalApprovalPolicy,
  EVAL_SCENARIOS,
  LONG_HORIZON_EVAL_SCENARIOS,
  MULTI_TURN_CACHE_EVAL_SCENARIOS,
  SECURITY_INJECTION_EVAL_SCENARIOS,
  selectEvalScenarios
}
