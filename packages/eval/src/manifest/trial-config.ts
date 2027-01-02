import type { ToolProfile } from '@mico/coding-agent'
import type { EvalArm, EvalScenario } from '../contracts'

interface TrialDefaults {
  readonly trialTimeoutMs?: number
  readonly defaultMaxSteps?: number
  readonly denyNetwork?: boolean
  readonly sandboxFailClosed?: boolean
}

/** Resolve the same settings for a trial and for the disclosure written before execution. */
function resolveTrialConfig(arm: EvalArm, defaults: TrialDefaults, scenario?: EvalScenario) {
  const codeMode = arm.codeMode ?? scenario?.codeMode
  const subagents = arm.subagents ?? scenario?.subagents
  const toolProfile: ToolProfile =
    codeMode !== undefined || subagents !== undefined ? 'full' : (arm.toolProfile ?? 'standard')
  const timeout = defaults.trialTimeoutMs
  return {
    codeMode,
    subagents,
    toolProfile,
    cacheRetention: arm.cacheRetention ?? 'short',
    faultRules: arm.faultRules ?? scenario?.faultRules,
    discoverGuidance: arm.discoverGuidance ?? scenario?.discoverGuidance ?? false,
    discoverSkills: arm.discoverSkills ?? scenario?.discoverSkills ?? false,
    approval: arm.approval ?? scenario?.approval ?? 'auto-approve',
    sandbox: arm.sandbox ?? scenario?.sandbox ?? 'none',
    denyNetwork: arm.denyNetwork ?? defaults.denyNetwork ?? false,
    sandboxFailClosed: arm.sandboxFailClosed ?? defaults.sandboxFailClosed ?? false,
    maxSteps: arm.maxSteps ?? defaults.defaultMaxSteps,
    stepStallTimeoutMs:
      arm.stepStallTimeoutMs ??
      (timeout === undefined
        ? undefined
        : Math.min(45_000, Math.max(15_000, Math.floor(timeout * 0.45))))
  } as const
}

export { resolveTrialConfig, type TrialDefaults }
