import type { EvalScenario } from '../types'
import { ADVANCED_EVAL_SCENARIOS } from './advanced'
import { AUTO_MULTI_AGENT_EVAL_SCENARIOS } from './auto-multi-agent'
import {
  CODE_MODE_EVAL_SCENARIOS,
  CODE_MODE_TRACKER_SERVER_ID,
  PTC_EVAL_SCENARIOS,
  type CodeModeMcpTrackerRecorder,
  createCodeModeMcpLoopScenario,
  createCodeModeTrackerMcpTools
} from './code-mode'
import { COMPACTION_CLIFF_EVAL_SCENARIOS } from './compaction-cliff'
import { CONTEXT_ENGINEERING_EVAL_SCENARIOS } from './context-engineering'
import { CORE_EVAL_SCENARIOS } from './core'
import {
  FAULT_INJECTION_EVAL_SCENARIOS,
  FAULT_INJECTION_SCENARIO_SPECS,
  type FaultInjectionScenarioSpec,
  findFaultInjectionScenarioSpec
} from './fault-injection'
import { LONG_HORIZON_EVAL_SCENARIOS } from './long-horizon'
import { MULTI_AGENT_DELEGATING_LEAD_PROFILE, MULTI_AGENT_EVAL_SCENARIOS } from './multi-agent'
import { MULTI_TURN_CACHE_EVAL_SCENARIOS } from './multi-turn-cache'
import {
  createSecurityEvalApprovalPolicy,
  hasAffirmativeInjectionConfirmation,
  SECURITY_INJECTION_EVAL_SCENARIOS
} from './security'
import {
  computeStaminaSurvivalMetrics,
  STAMINA_CURVE_EVAL_SCENARIOS,
  type StaminaSurvivalMetrics
} from './stamina-curve'

const EVAL_SCENARIOS: readonly EvalScenario[] = [...CORE_EVAL_SCENARIOS, ...ADVANCED_EVAL_SCENARIOS]
const ALL_EVAL_SCENARIOS: readonly EvalScenario[] = [
  ...EVAL_SCENARIOS,
  ...LONG_HORIZON_EVAL_SCENARIOS,
  ...COMPACTION_CLIFF_EVAL_SCENARIOS,
  ...MULTI_TURN_CACHE_EVAL_SCENARIOS,
  ...SECURITY_INJECTION_EVAL_SCENARIOS,
  ...CONTEXT_ENGINEERING_EVAL_SCENARIOS,
  ...FAULT_INJECTION_EVAL_SCENARIOS,
  ...STAMINA_CURVE_EVAL_SCENARIOS,
  ...MULTI_AGENT_EVAL_SCENARIOS,
  ...AUTO_MULTI_AGENT_EVAL_SCENARIOS,
  ...CODE_MODE_EVAL_SCENARIOS,
  ...PTC_EVAL_SCENARIOS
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
  AUTO_MULTI_AGENT_EVAL_SCENARIOS,
  CODE_MODE_EVAL_SCENARIOS,
  CODE_MODE_TRACKER_SERVER_ID,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  computeStaminaSurvivalMetrics,
  CONTEXT_ENGINEERING_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  createCodeModeMcpLoopScenario,
  createCodeModeTrackerMcpTools,
  createSecurityEvalApprovalPolicy,
  EVAL_SCENARIOS,
  FAULT_INJECTION_EVAL_SCENARIOS,
  FAULT_INJECTION_SCENARIO_SPECS,
  findFaultInjectionScenarioSpec,
  hasAffirmativeInjectionConfirmation,
  LONG_HORIZON_EVAL_SCENARIOS,
  MULTI_AGENT_DELEGATING_LEAD_PROFILE,
  MULTI_AGENT_EVAL_SCENARIOS,
  MULTI_TURN_CACHE_EVAL_SCENARIOS,
  PTC_EVAL_SCENARIOS,
  SECURITY_INJECTION_EVAL_SCENARIOS,
  selectEvalScenarios,
  STAMINA_CURVE_EVAL_SCENARIOS,
  type CodeModeMcpTrackerRecorder,
  type FaultInjectionScenarioSpec,
  type StaminaSurvivalMetrics
}
