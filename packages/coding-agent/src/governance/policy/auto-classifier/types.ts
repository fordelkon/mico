import type { TelemetryContext, TextGeneration } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { SandboxMode, SandboxNetworkPolicy } from '@mico/protocol'
import * as z from 'zod'

import type { ClassifyPermissionFn, PermissionClassificationRequest } from '../types'
import type {
  AutoClassifierCircuitBreaker,
  AutoClassifierCircuitBreakerOptions
} from './circuit-breaker'

const DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS = 15_000

const RetainedIntentKindSchema = z.enum(['user_message', 'goal_spec', 'explicit_restriction'])
type RetainedIntentKind = z.infer<typeof RetainedIntentKindSchema>

type RetainedIntentEntry = {
  readonly seq: number
  readonly kind: RetainedIntentKind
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

const AutoClassifierRiskLevelSchema = z.enum(['low', 'medium', 'high', 'critical'])
type AutoClassifierRiskLevel = z.infer<typeof AutoClassifierRiskLevelSchema>

const AutoClassifierUserAuthSchema = z.enum(['unknown', 'low', 'medium', 'high'])
type AutoClassifierUserAuth = z.infer<typeof AutoClassifierUserAuthSchema>

const AutoClassifierStage2OutcomeSchema = z.enum(['allow', 'deny', 'escalate'])
type AutoClassifierStage2Outcome = z.infer<typeof AutoClassifierStage2OutcomeSchema>

const AutoClassifierStage2JudgmentSchema = z.strictObject({
  outcome: AutoClassifierStage2OutcomeSchema,
  risk_level: AutoClassifierRiskLevelSchema,
  user_authorization: AutoClassifierUserAuthSchema,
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
  type AutoClassifierRiskLevel,
  AutoClassifierRiskLevelSchema,
  type AutoClassifierSandboxContext,
  type AutoClassifierStage2Judgment,
  AutoClassifierStage2JudgmentSchema,
  type AutoClassifierStage2Outcome,
  AutoClassifierStage2OutcomeSchema,
  type AutoClassifierUserAuth,
  AutoClassifierUserAuthSchema,
  type AutoPermissionClassifier,
  type AutoPermissionClassifierOptions,
  type ClassifierPromptRequest,
  type ClassifierToolHistoryEntry,
  DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS,
  type RetainedIntentEntry,
  type RetainedIntentKind,
  RetainedIntentKindSchema
}
