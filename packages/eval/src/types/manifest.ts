import type {
  ActiveBashSandbox,
  CodeModeLoadout,
  LocalBashSandboxMode,
  PromptPreset,
  SubagentWiringOptions,
  ToolProfile
} from '@mico/agent-runtime'
import type { EvalCostPricing } from './core'

type EtcsovgLayerName =
  'execution' | 'tool' | 'context' | 'scheduling' | 'observability' | 'verification' | 'governance'

/**
 * Host environment noise fingerprint captured alongside an evaluation run
 * to make infrastructure variance, git state, and actual OS sandbox enforcement auditable.
 */
interface EvalHostEnvironmentFingerprint {
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly cpuCount: number
  readonly totalMemoryBytes: number
  readonly freeMemoryBytes: number
  readonly loadAverage1m: number | null
  readonly gitSha: string | null
  readonly gitDirty: boolean | null
  readonly activeAutoSandbox: ActiveBashSandbox
  readonly capturedAt: string
}

type EtcsovgExecutionLayer = {
  readonly protocolLabel: string
  readonly modelId: string
  readonly thinkingEffort: string
  readonly hasDynamicExtensionFactory: boolean
  readonly dynamicExtensionFactoryName: string | null
  readonly dynamicExtensionFactorySha256: string | null
  readonly extensionNames: readonly string[]
}

type EtcsovgSubagentDisclosure = {
  readonly enabled: boolean
  readonly profilesSha256?: string
  readonly foregroundOnly?: boolean
  readonly managedDelegation?: boolean
  readonly coordination?: boolean
  readonly turnLimits?: SubagentWiringOptions['turnLimits']
  readonly maxDelegationDepth: number | null
  readonly maxActiveWorkers: number | null
  readonly allowFork: boolean | null
}

type EtcsovgToolLayer = {
  readonly toolProfile: ToolProfile
  readonly faultRulesSha256?: string
  readonly codeMode: CodeModeLoadout | null
  readonly subagents: EtcsovgSubagentDisclosure | null
  readonly extensionNames: readonly string[]
}

type EtcsovgAutoCompactionDisclosure = {
  readonly enabled: boolean
  readonly budgetTokens: number | null
  readonly contextWindow: number | null
  readonly reserveTokens: number | null
  readonly keepRecentTokens: number | null
  readonly midTurn: boolean | null
  readonly maxSummaryChars: number | null
}

type EtcsovgContextLayer = {
  readonly promptPreset: PromptPreset
  readonly cacheRetention: 'none' | 'short' | 'long'
  readonly enableObservations: boolean | null
  readonly applicationInputBudgetTokens: number | false | null
  readonly autoCompaction: EtcsovgAutoCompactionDisclosure | null
  readonly discoverGuidance: boolean
  readonly discoverSkills: boolean
  readonly appendSystemPromptSha256: string | null
  readonly appendSystemPromptLength: number
  readonly extensionNames: readonly string[]
}

type EtcsovgSchedulingLayer = {
  readonly maxSteps: number | null
  /** Older manifests omit these limits. Standalone disclosures can lack suite defaults. */
  readonly trialTimeoutMs?: number | null
  readonly stepStallTimeoutMs?: number | null
  readonly extensionHookTimeoutMs: number | null
  readonly schedule: string
  readonly extensionNames: readonly string[]
}

type EtcsovgObservabilityLayer = {
  readonly telemetryCollector: 'agent-core-span-collector'
  readonly trajectoryRecording: boolean
  readonly extensionNames: readonly string[]
}

type EtcsovgVerificationLayer = {
  readonly extensionNames: readonly string[]
  readonly hasVerificationGate: boolean
  readonly hasSpecCritic: boolean
}

type EtcsovgApprovalPolicyDisclosure = {
  readonly mode: 'auto-approve' | 'deny-all' | 'custom'
  readonly policyName: string | null
  readonly policySha256: string | null
}

type EtcsovgGovernanceLayer = {
  readonly approval: EtcsovgApprovalPolicyDisclosure
  readonly requestedSandbox: LocalBashSandboxMode
  readonly resolvedSandbox: ActiveBashSandbox
  readonly denyNetwork: boolean
  readonly sandboxFailClosed?: boolean
  readonly extensionNames: readonly string[]
}

/** Deterministic 7-layer ETCSOVG disclosure for one evaluation arm. */
interface EtcsovgArmDisclosure {
  readonly armId: string
  readonly label: string
  readonly execution: EtcsovgExecutionLayer
  readonly tool: EtcsovgToolLayer
  readonly context: EtcsovgContextLayer
  readonly scheduling: EtcsovgSchedulingLayer
  readonly observability: EtcsovgObservabilityLayer
  readonly verification: EtcsovgVerificationLayer
  readonly governance: EtcsovgGovernanceLayer
  /** Only scenario-specific layers differing from the displayed configuration. */
  readonly scenarioOverrides?: Readonly<
    Record<string, Partial<Pick<EtcsovgArmDisclosure, 'tool' | 'context' | 'governance'>>>
  >
  readonly layerHashes: Readonly<Record<EtcsovgLayerName, string>>
  readonly configHash: string
}

/** Paired evaluation disclosure manifest with ETCSOVG layer diffs and confounding checks. */
interface EvalDisclosureManifest {
  /** Digests cover the task, fixtures, held-out tests and grading policy without publishing them. */
  readonly scenarioDigests?: Readonly<Record<string, string>>
  readonly schemaVersion: 1
  readonly protocolLabel: string
  readonly modelId: string
  readonly pricing: EvalCostPricing | null
  readonly schedule: string
  readonly suiteClass: string
  readonly hostFingerprint: EvalHostEnvironmentFingerprint
  readonly armA: EtcsovgArmDisclosure
  readonly armB: EtcsovgArmDisclosure
  readonly layerDiff: Readonly<Record<EtcsovgLayerName, boolean>>
  readonly changedLayers: readonly EtcsovgLayerName[]
  readonly changedSettings?: readonly string[]
  readonly modelChanged: boolean
  readonly harnessChanged: boolean
  readonly singleVariableIsolated: boolean
  readonly confoundingRisks: readonly string[]
  readonly manifestHash: string
}

export type {
  EtcsovgApprovalPolicyDisclosure,
  EtcsovgArmDisclosure,
  EtcsovgAutoCompactionDisclosure,
  EtcsovgContextLayer,
  EtcsovgExecutionLayer,
  EtcsovgGovernanceLayer,
  EtcsovgLayerName,
  EtcsovgObservabilityLayer,
  EtcsovgSchedulingLayer,
  EtcsovgSubagentDisclosure,
  EtcsovgToolLayer,
  EtcsovgVerificationLayer,
  EvalDisclosureManifest,
  EvalHostEnvironmentFingerprint
}
