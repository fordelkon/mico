import type { CodeModeExecutionEvent, TurnStartRequest } from '@mico/protocol'
import type { TurnExecutionPolicy } from '../../ports/tool-contract'
import { validateApplicationInputBudget } from '../errors'
import type {
  TurnContextOptions,
  TurnGovernancePolicyOptions,
  TurnPromptContextOptions,
  TurnToolPolicyOptions
} from '../step/types'
import { resolveEffectiveSandboxPosture } from '../tools/sandbox-posture'

interface TurnLoopPolicy {
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  validateResponse?: (text: string) => string | null
  disableMidTurnCompaction?: boolean
  maxDurationMs?: number
  disableCompaction?: boolean
}

type TurnLoopDefaults = Readonly<Omit<TurnLoopPolicy, 'maxDurationMs' | 'disableCompaction'>>

interface ResolvedTurnLoopSettings {
  readonly maxSteps: number | undefined
  readonly maxDurationMs: number | undefined
  readonly maxAttempts: number | undefined
  readonly retryDelayMs: number | undefined
  readonly stepStallTimeoutMs: number | undefined
  readonly validateResponse: ((text: string) => string | null) | undefined
  readonly disableMidTurnCompaction: boolean
}

function resolveTurnLoopSettings(
  defaults: TurnLoopDefaults,
  policy: TurnLoopPolicy | undefined,
  overrides: Pick<TurnLoopDefaults, 'validateResponse'> | undefined
): ResolvedTurnLoopSettings {
  const maxSteps =
    policy?.maxSteps !== undefined
      ? Math.min(defaults.maxSteps ?? policy.maxSteps, policy.maxSteps)
      : defaults.maxSteps
  const maxDurationMs =
    policy?.maxDurationMs && policy.maxDurationMs > 0 ? policy.maxDurationMs : undefined
  return {
    maxSteps,
    maxDurationMs,
    maxAttempts: policy?.maxAttempts ?? defaults.maxAttempts,
    retryDelayMs: policy?.retryDelayMs ?? defaults.retryDelayMs,
    stepStallTimeoutMs: policy?.stepStallTimeoutMs ?? defaults.stepStallTimeoutMs,
    validateResponse:
      overrides?.validateResponse ?? policy?.validateResponse ?? defaults.validateResponse,
    disableMidTurnCompaction: Boolean(
      defaults.disableMidTurnCompaction ||
        policy?.disableMidTurnCompaction ||
        policy?.disableCompaction
    )
  }
}

/** Resolved once for each turn attempt, including retries and nested read workers. */
type TurnPolicy = TurnPromptContextOptions &
  TurnToolPolicyOptions &
  TurnGovernancePolicyOptions &
  TurnExecutionPolicy &
  TurnLoopPolicy & {
    onlyBuiltInTools?: TurnContextOptions['onlyBuiltInTools']
    applicationInputBudgetTokens?: TurnContextOptions['applicationInputBudgetTokens']
  }

function composeCodeModeEventHandlers(
  baseHandler: ((event: CodeModeExecutionEvent) => void) | undefined,
  policyHandler: ((event: CodeModeExecutionEvent) => void) | undefined
): ((event: CodeModeExecutionEvent) => void) | undefined {
  if (!baseHandler) return policyHandler
  if (!policyHandler || policyHandler === baseHandler) return baseHandler
  return (event) => {
    try {
      baseHandler(event)
    } catch {
      // Best-effort Code Mode telemetry observer.
    }
    try {
      policyHandler(event)
    } catch {
      // Best-effort Code Mode telemetry observer.
    }
  }
}

/** Resolve host constraints and per-request choices once. Keep control callbacks and
 * storage handles from the session unless the host explicitly supplies a replacement. */
function resolveContextOptions(
  base: TurnContextOptions,
  request: Pick<TurnStartRequest, 'approvalMode' | 'sandboxMode'>,
  policy: TurnPolicy | undefined
): TurnContextOptions {
  if (!policy) {
    return { ...base, approvalMode: request.approvalMode, sandboxMode: request.sandboxMode }
  }
  const sandboxMode = policy.sandboxModeOverride ?? request.sandboxMode ?? policy.sandboxMode
  const restrictReads = policy.readOnly === true && policy.onlyBuiltInTools === undefined
  const sandboxPosture = resolveEffectiveSandboxPosture({
    sandboxPosture: policy.sandboxPosture,
    activeSandbox: policy.activeSandbox,
    sandboxMode,
    networkPolicy: policy.networkPolicy,
    allowlistDomains: policy.allowlistDomains,
    deniedReadPaths: policy.deniedReadPaths
  })

  return {
    ...base,
    // Policy-governed authorization, sandbox, and runtime limits
    approvalMode:
      policy.approvalModeOverride ?? request.approvalMode ?? policy.approvalMode ?? 'ask',
    sandboxMode,
    sandboxPosture,
    activeSandbox: policy.activeSandbox,
    networkPolicy: policy.networkPolicy,
    allowlistDomains: policy.allowlistDomains,
    deniedReadPaths: policy.deniedReadPaths,
    protectSensitiveReads: policy.protectSensitiveReads,
    blockDangerousCommands: policy.blockDangerousCommands,
    autoAllowSafeCommands: policy.autoAllowSafeCommands,
    classifyPermission:
      policy.allowAutoApprovalClassifier === false ? undefined : policy.classifyPermission,
    classifyPermissionTimeoutMs: policy.classifyPermissionTimeoutMs,
    grantContext: policy.grantContext,
    onHumanApprovalConfirmed: policy.onHumanApprovalConfirmed,
    onApprovalWaitChange: policy.onApprovalWaitChange,
    interceptors: policy.interceptors,
    onlyBuiltInTools: policy.onlyBuiltInTools,
    toolProfile: restrictReads ? 'read-only' : base.toolProfile,
    maxDurationMs: policy.maxDurationMs,
    bashDefaultTimeoutMs: policy.bashDefaultTimeoutMs,
    // Nested capability sections
    codeMode: policy.codeMode
      ? {
          ...base.codeMode,
          ...policy.codeMode,
          onCodeModeEvent: composeCodeModeEventHandlers(
            base.codeMode?.onCodeModeEvent,
            policy.codeMode.onCodeModeEvent
          )
        }
      : base.codeMode,
    subagents: policy.subagents ? { ...base.subagents, ...policy.subagents } : base.subagents,
    operations: policy.operations ? { ...base.operations, ...policy.operations } : base.operations,
    // Session/host defaults overridden only when policy specifies a value
    approvalGrants: policy.approvalGrants ?? base.approvalGrants,
    includeTools: policy.includeTools ?? base.includeTools,
    excludeTools: policy.excludeTools ?? base.excludeTools,
    promptPreset: policy.promptPreset ?? base.promptPreset,
    appendSystemPrompt: policy.appendSystemPrompt ?? base.appendSystemPrompt,
    overrideSystemPrompt: policy.overrideSystemPrompt ?? base.overrideSystemPrompt,
    projectGuidance: policy.projectGuidance ?? base.projectGuidance,
    cacheRetention: policy.cacheRetention ?? base.cacheRetention,
    discoverGuidance: policy.discoverGuidance ?? base.discoverGuidance,
    discoverSkills: policy.discoverSkills ?? base.discoverSkills,
    userHome: policy.userHome ?? base.userHome,
    enableObservations: policy.enableObservations ?? base.enableObservations,
    runtimeMeter: policy.runtimeMeter ?? base.runtimeMeter
  }
}

interface ResolvedTurnPolicy {
  readonly contextOptions: TurnContextOptions
  readonly inputBudget: number | false
  readonly loop: ResolvedTurnLoopSettings
  readonly disableCompaction: boolean
}

interface ResolveTurnPolicyInput {
  readonly baseOptions: TurnContextOptions
  readonly request: Pick<TurnStartRequest, 'approvalMode' | 'sandboxMode'>
  readonly policy?: TurnPolicy
  readonly applicationInputBudgetTokens: number | false
  readonly availableModelBudgetTokens?: number
  readonly loopDefaults: TurnLoopDefaults
  readonly validateResponseOverride?: (text: string) => string | null
}

function resolveEffectiveBudget(
  applicationInputBudgetTokens: number | false,
  availableModelBudgetTokens: number | undefined,
  policyBudget: number | false | undefined
): number | false {
  if (policyBudget === undefined) return applicationInputBudgetTokens
  const validated = validateApplicationInputBudget(policyBudget)
  if (validated === false) return false
  if (applicationInputBudgetTokens === false) {
    return availableModelBudgetTokens === undefined
      ? validated
      : Math.min(validated, availableModelBudgetTokens)
  }
  return Math.min(applicationInputBudgetTokens, validated)
}

/** Resolve policy-governed context options, input budget, loop settings, and compaction gate once. */
function resolveTurnPolicyConfig({
  baseOptions,
  request,
  policy,
  applicationInputBudgetTokens,
  availableModelBudgetTokens,
  loopDefaults,
  validateResponseOverride
}: ResolveTurnPolicyInput): ResolvedTurnPolicy {
  const inputBudget = resolveEffectiveBudget(
    applicationInputBudgetTokens,
    availableModelBudgetTokens,
    policy?.applicationInputBudgetTokens
  )
  const contextOptions = resolveContextOptions(baseOptions, request, policy)
  contextOptions.applicationInputBudgetTokens = inputBudget
  const loop = resolveTurnLoopSettings(
    loopDefaults,
    policy,
    validateResponseOverride ? { validateResponse: validateResponseOverride } : undefined
  )
  return {
    contextOptions,
    inputBudget,
    loop,
    disableCompaction: policy?.disableCompaction === true
  }
}

export { resolveTurnLoopSettings, resolveTurnPolicyConfig }
export type { ResolvedTurnPolicy, TurnLoopDefaults, TurnPolicy }
