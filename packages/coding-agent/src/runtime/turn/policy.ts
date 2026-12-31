import type { ApprovalMode, SandboxMode, TurnStartRequest } from '@mico/protocol'
import type { TurnExecutionPolicy } from '../../ports'
import { resolveSandboxPosture } from '../../tools/operations/bash'
import { validateApplicationInputBudget } from '../compaction/automatic'
import {
  resolveTurnLoopSettings,
  type ResolvedTurnLoopSettings,
  type TurnLoopDefaults
} from './loop-settings'
import type { TurnContextOptions } from './turn-types'

/** Resolved once for each turn attempt, including retries and nested read workers. */
type TurnPolicy = Pick<
  TurnContextOptions,
  | 'onlyBuiltInTools'
  | 'includeTools'
  | 'excludeTools'
  | 'interceptors'
  | 'autoAllowSafeCommands'
  | 'protectSensitiveReads'
  | 'blockDangerousCommands'
  | 'classifyPermission'
  | 'classifyPermissionTimeoutMs'
  | 'deniedReadPaths'
  | 'activeSandbox'
  | 'approvalMode'
  | 'sandboxPosture'
  | 'sandboxMode'
  | 'networkPolicy'
  | 'allowlistDomains'
  | 'approvalGrants'
  | 'grantContext'
  | 'onHumanApprovalConfirmed'
  | 'onApprovalWaitChange'
  | 'codeMode'
  | 'subagents'
  | 'operations'
  | 'bashDefaultTimeoutMs'
  | 'promptPreset'
  | 'appendSystemPrompt'
  | 'overrideSystemPrompt'
  | 'projectGuidance'
  | 'cacheRetention'
  | 'discoverGuidance'
  | 'discoverSkills'
  | 'userHome'
  | 'enableObservations'
  | 'runtimeMeter'
> &
  TurnExecutionPolicy & {
    defaultApprovalMode?: ApprovalMode
    defaultSandboxMode?: SandboxMode
    applicationInputBudgetTokens?: number | false
    disableMidTurnCompaction?: boolean
    maxSteps?: number
    maxDurationMs?: number
    maxAttempts?: number
    retryDelayMs?: number
    stepStallTimeoutMs?: number
    validateResponse?: (text: string) => string | null
  }

function effectiveSandbox(policy: TurnPolicy, sandboxMode: SandboxMode | undefined) {
  const { sandboxPosture, networkPolicy, allowlistDomains } = policy
  if (sandboxPosture) {
    return {
      ...sandboxPosture,
      mode: sandboxMode ?? sandboxPosture.mode,
      networkPolicy: networkPolicy ?? sandboxPosture.networkPolicy,
      allowlistDomains: allowlistDomains ? [...allowlistDomains] : sandboxPosture.allowlistDomains
    }
  }
  if (sandboxMode === undefined && networkPolicy === undefined) return undefined
  return resolveSandboxPosture({
    sandbox: policy.activeSandbox ?? 'auto',
    sandboxMode,
    networkPolicy,
    allowlistDomains,
    deniedReadPaths: policy.deniedReadPaths
  })
}

/** Resolve host constraints and per-request choices once. Keep control callbacks and
 * storage handles from the session unless the host explicitly supplies a replacement. */
function resolveContextOptions(
  base: TurnContextOptions,
  request: Pick<TurnStartRequest, 'approvalMode' | 'sandboxMode'>,
  policy: TurnPolicy | undefined
): TurnContextOptions {
  if (!policy)
    return { ...base, approvalMode: request.approvalMode, sandboxMode: request.sandboxMode }
  const sandboxMode =
    policy.sandboxModeOverride ??
    request.sandboxMode ??
    policy.sandboxMode ??
    policy.defaultSandboxMode
  const restrictReads = policy.readOnly === true && policy.onlyBuiltInTools === undefined
  return {
    ...base,
    approvalMode:
      policy.approvalModeOverride ??
      request.approvalMode ??
      policy.approvalMode ??
      policy.defaultApprovalMode ??
      'ask',
    sandboxMode,
    sandboxPosture: effectiveSandbox(policy, sandboxMode),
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
    approvalGrants: policy.approvalGrants ?? base.approvalGrants,
    grantContext: policy.grantContext,
    onHumanApprovalConfirmed: policy.onHumanApprovalConfirmed,
    onApprovalWaitChange: policy.onApprovalWaitChange,
    interceptors: policy.interceptors,
    onlyBuiltInTools: policy.onlyBuiltInTools,
    includeTools: policy.includeTools ?? base.includeTools,
    excludeTools: policy.excludeTools ?? base.excludeTools,
    toolProfile: policy.allowedToolProfile ?? (restrictReads ? 'read-only' : base.toolProfile),
    codeMode: policy.codeMode ? { ...base.codeMode, ...policy.codeMode } : base.codeMode,
    subagents: policy.subagents ? { ...base.subagents, ...policy.subagents } : base.subagents,
    operations: policy.operations ? { ...base.operations, ...policy.operations } : base.operations,
    maxDurationMs: policy.maxDurationMs,
    bashDefaultTimeoutMs: policy.bashDefaultTimeoutMs,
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

export { resolveContextOptions, resolveTurnPolicyConfig }
export type { ResolvedTurnPolicy, ResolveTurnPolicyInput, TurnPolicy }
