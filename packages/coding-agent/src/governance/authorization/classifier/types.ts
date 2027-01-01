import type { TelemetryContext, TextGeneration, ToolCall } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { SandboxMode, SandboxNetworkPolicy } from '@mico/protocol'
import * as z from 'zod'

import type { ToolOperation } from '../../../ports/tool-contract'
import type { WorkspacePath } from '../../../workspace/fs/path-policy'
import type {
  ClassifyPermissionFn,
  PermissionClassificationRequest,
  PermissionClassificationVerdict,
  ToolPermissionOptions
} from '../types'
import type {
  AutoClassifierCircuitBreaker,
  AutoClassifierCircuitBreakerOptions
} from './circuit-breaker'

const ClassifierCommandSchema = z.string().min(1)

type CachedClassifierVerdict = Exclude<PermissionClassificationVerdict, { decision: 'escalate' }>

type ClassifierVerdictCache = Map<string, CachedClassifierVerdict>

type ClassifierGateInput = {
  readonly call: ToolCall
  readonly cwd: string
  readonly signal: AbortSignal
  readonly operation: ToolOperation
  readonly target: WorkspacePath | undefined
  readonly options: ToolPermissionOptions
  readonly baseReason: string
  readonly argsSha256?: string
  readonly requestKey: string
  readonly classifierDenialCache: Map<string, string> | undefined
  readonly classifierVerdictCache?: ClassifierVerdictCache
  readonly alreadyUserDeniedThisTurn: boolean
  readonly hookAskReason?: string
}

type RetainedIntentEntry = {
  readonly seq: number
  readonly kind: 'user_message' | 'goal_spec' | 'explicit_restriction'
  readonly content: string
  readonly createdAt: number
}

/**
 * Stripped prior tool-call payload for the output-blind classifier.
 * Intentionally excludes assistant prose and raw tool outputs.
 */
type ClassifierToolHistoryEntry = {
  readonly toolName: string
  readonly summary: string
  readonly decision?: string
}

type AutoClassifierPolicyRules = {
  readonly environment?: readonly string[]
  readonly allow?: readonly string[]
  readonly softDeny?: readonly string[]
  readonly hardDeny?: readonly string[]
}

type AutoClassifierSandboxContext = {
  readonly inWorktree: boolean
  readonly denyNetwork: boolean
  readonly sandboxActive: boolean
  readonly sandboxMode?: SandboxMode
  readonly networkPolicy?: SandboxNetworkPolicy
  readonly allowlistDomains?: readonly string[]
}

type AutoClassifierContext = {
  readonly retainedIntents: readonly RetainedIntentEntry[]
  readonly intentsTruncated?: boolean
  readonly rootEvidence?: readonly RetainedIntentEntry[]
  readonly strippedToolHistory?: readonly ClassifierToolHistoryEntry[]
  readonly sandboxContext?: AutoClassifierSandboxContext
  readonly policyRules?: AutoClassifierPolicyRules
  readonly permissionSummary?: string
}

const AutoClassifierStage2JudgmentSchema = z.strictObject({
  outcome: z.enum(['allow', 'deny', 'escalate']),
  risk_level: z.enum(['low', 'medium', 'high', 'critical']),
  user_authorization: z.enum(['unknown', 'low', 'medium', 'high']),
  rationale: z.string().trim().min(1)
})
type AutoClassifierStage2Judgment = z.infer<typeof AutoClassifierStage2JudgmentSchema>

type ClassifierPromptRequest = Pick<
  PermissionClassificationRequest,
  | 'toolName'
  | 'cwd'
  | 'operation'
  | 'input'
  | 'reason'
  | 'targetPath'
  | 'protectionTier'
  | 'isProtected'
  | 'isSensitiveCredential'
  | 'intent'
  | 'activeSandbox'
  | 'sandboxPosture'
  | 'approvalMode'
  | 'mcp'
>

type AutoPermissionClassifierOptions = {
  readonly provider?: ChatProvider
  readonly resolveProvider?: () => ChatProvider | undefined
  readonly stage1Provider?: ChatProvider
  readonly resolveStage1Provider?: () => ChatProvider | undefined
  readonly policyRules?: AutoClassifierPolicyRules
  readonly textGeneration?: TextGeneration
  readonly getContext: () => AutoClassifierContext | Promise<AutoClassifierContext>
  readonly breaker?: AutoClassifierCircuitBreaker
  readonly circuitBreaker?: AutoClassifierCircuitBreakerOptions
  readonly timeoutMs?: number
  readonly stage2ThinkingEffort?: ThinkingSelection
  readonly cacheRetention?: CacheRetention
  readonly sessionId?: string
  readonly telemetry?: TelemetryContext
  readonly getTelemetry?: () => TelemetryContext | undefined
  readonly onUsage?: (usage: ProviderUsage, stage: 'stage1' | 'stage2') => void
}

type AutoPermissionClassifier = {
  readonly classifyPermission: ClassifyPermissionFn
  readonly breaker: AutoClassifierCircuitBreaker
  readonly dispose: () => void
}

export {
  type AutoClassifierContext,
  type AutoClassifierPolicyRules,
  type AutoClassifierSandboxContext,
  type AutoClassifierStage2Judgment,
  AutoClassifierStage2JudgmentSchema,
  type AutoPermissionClassifier,
  type AutoPermissionClassifierOptions,
  type CachedClassifierVerdict,
  ClassifierCommandSchema,
  type ClassifierGateInput,
  type ClassifierPromptRequest,
  type ClassifierToolHistoryEntry,
  type ClassifierVerdictCache,
  type RetainedIntentEntry
}
