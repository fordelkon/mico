import {
  DEFAULT_AGENT_SETTINGS,
  MAX_SUBAGENT_STEPS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
  type ThinkingSelection
} from '@mico/protocol'
import type { AgentSettings, PromptPresetSetting } from '@shared/ipc/schemas/agent-settings'

import type { SegmentedOption } from '../settings-controls'

type ResearchSettings = AgentSettings['research']
type ExecutionLimitKey = 'maxSteps' | 'maxTools' | 'maxMinutes'
type ResearchLimitKey = 'tasks' | 'steps' | 'timeout' | 'workerTokens' | 'consecutiveFailures'

interface LimitSpec<K extends string> {
  key: K
  label: string
  tooltip: string
  min: number
  max: number
  step: number
  coarseStep?: number
  emptyStartValue?: number
  unit: string
}

const DEFAULT_AGENTS: AgentSettings = DEFAULT_AGENT_SETTINGS

const EXECUTION_LIMITS: readonly LimitSpec<ExecutionLimitKey>[] = [
  {
    key: 'maxSteps',
    label: 'Model steps per turn',
    tooltip: 'Stop before the next model request. Up to 500 steps.',
    min: 1,
    max: 500,
    step: 10,
    coarseStep: 50,
    emptyStartValue: 20,
    unit: 'steps'
  },
  {
    key: 'maxTools',
    label: 'Tool calls per turn',
    tooltip: 'Block further calls after this many attempts, including nested reads. Up to 1,000.',
    min: 1,
    max: 1000,
    step: 25,
    coarseStep: 100,
    emptyStartValue: 50,
    unit: 'calls'
  },
  {
    key: 'maxMinutes',
    label: 'Minutes per turn',
    tooltip: 'Finish the current model step and its tools before stopping. Up to 1,440 minutes.',
    min: 1,
    max: 1440,
    step: 5,
    coarseStep: 30,
    emptyStartValue: 15,
    unit: 'min'
  }
]

const RESEARCH_LIMITS: readonly LimitSpec<ResearchLimitKey>[] = [
  {
    key: 'workerTokens',
    label: 'Research token budget',
    tooltip:
      'Stop starting more research after this many reported tokens per turn. Zero uses the runtime default.',
    min: 0,
    max: 2000000,
    step: 1000,
    unit: 'tokens'
  },
  {
    key: 'consecutiveFailures',
    label: 'Consecutive research failures',
    tooltip: 'Stop research after this many consecutive failures. Zero uses the runtime default.',
    min: 0,
    max: 6,
    step: 1,
    unit: 'failures'
  },
  {
    key: 'tasks',
    label: 'Workers per turn',
    tooltip: 'Limit starts and resumes across all delegations in a turn, including nested workers.',
    min: 1,
    max: 6,
    step: 1,
    unit: 'workers'
  },
  {
    key: 'steps',
    label: 'Steps per worker',
    tooltip: 'Role limits can be lower. A final report may use one extra step without tools.',
    min: 2,
    max: MAX_SUBAGENT_STEPS,
    step: 1,
    unit: 'steps'
  },
  {
    key: 'timeout',
    label: 'Seconds per worker',
    tooltip: 'Limit active time per assignment. Waiting for approval pauses the timer.',
    min: 5,
    max: MAX_SUBAGENT_TIMEOUT_SECONDS,
    step: 5,
    coarseStep: 60,
    unit: 'sec'
  }
]

const PROMPT_PRESET_OPTIONS: readonly SegmentedOption<PromptPresetSetting>[] = [
  { value: 'standard', label: 'Standard' },
  { value: 'frontier', label: 'Frontier' },
  { value: 'minimal', label: 'Minimal' }
]

const EFFORT_OPTIONS: readonly { value: ThinkingSelection; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' }
]

const REVIEWER_EFFORT_OPTIONS: readonly SegmentedOption<ThinkingSelection>[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' }
]

const MAX_INSTRUCTIONS_LENGTH = 2000
const MAX_APPEND_PROMPT_LENGTH = 4000
const MAX_PROFILES = 20
const PROFILES_VISIBLE_CAP = 8

function countAdvancedHarnessCustomizations(value: AgentSettings): number {
  const def = DEFAULT_AGENTS
  const gate = value.harness.verificationGate
  const defGate = def.harness.verificationGate
  const rs = value.harness.reasoningSandwich
  const defRs = def.harness.reasoningSandwich
  const sc = value.harness.specCritic
  const defSc = def.harness.specCritic

  let count = 0
  if (rs.enabled !== defRs.enabled) count += 1
  if (rs.planningEffort !== defRs.planningEffort) count += 1
  if (rs.planningSteps !== defRs.planningSteps) count += 1
  if (rs.escalationEffort !== defRs.escalationEffort) count += 1
  if (rs.implementationEffort !== defRs.implementationEffort) count += 1
  if (rs.verificationEffort !== defRs.verificationEffort) count += 1
  if (rs.escalateAfterVerifyFailures !== defRs.escalateAfterVerifyFailures) count += 1
  if (rs.allowBudgetMode !== defRs.allowBudgetMode) count += 1
  if (gate.detectAntiCheat !== defGate.detectAntiCheat) count += 1
  if (gate.maxAntiCheatBlocks !== defGate.maxAntiCheatBlocks) count += 1
  if (gate.verifyCitations !== defGate.verifyCitations) count += 1
  if (gate.requireSpecAudit !== defGate.requireSpecAudit) count += 1
  if (gate.maxUnverifiedNudges !== defGate.maxUnverifiedNudges) count += 1
  if (gate.stallRepeatThreshold !== defGate.stallRepeatThreshold) count += 1
  if (gate.detectOscillation !== defGate.detectOscillation) count += 1
  if (gate.readDriftThreshold !== defGate.readDriftThreshold) count += 1
  if (sc.enabled !== defSc.enabled) count += 1
  if (sc.model !== defSc.model) count += 1
  if (sc.thinkingEffort !== defSc.thinkingEffort) count += 1
  if (sc.preferDiff !== defSc.preferDiff) count += 1
  if (sc.criticTimeoutSeconds !== defSc.criticTimeoutSeconds) count += 1
  if (value.promptPreset !== def.promptPreset) count += 1
  if (value.appendSystemPrompt !== def.appendSystemPrompt) count += 1
  if (value.excludeTools.length > 0) count += 1
  return count
}

export {
  countAdvancedHarnessCustomizations,
  DEFAULT_AGENTS,
  EFFORT_OPTIONS,
  EXECUTION_LIMITS,
  type ExecutionLimitKey,
  type LimitSpec,
  MAX_APPEND_PROMPT_LENGTH,
  MAX_INSTRUCTIONS_LENGTH,
  MAX_PROFILES,
  PROFILES_VISIBLE_CAP,
  PROMPT_PRESET_OPTIONS,
  RESEARCH_LIMITS,
  REVIEWER_EFFORT_OPTIONS,
  type ResearchLimitKey,
  type ResearchSettings
}
