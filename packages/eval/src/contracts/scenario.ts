import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import type {
  AgentSessionApprovalPolicy,
  AgentSessionAutoCompactionOptions,
  CodeModeLoadout,
  Extension,
  LocalBashSandboxMode,
  McpTool,
  PromptPreset,
  SubagentWiringOptions,
  ToolProfile
} from '@mico/coding-agent'
import type { SubagentProfile } from '@mico/protocol'
import type { FaultRule } from './primitives'

/** Ordering assertion requiring `before` to be invoked before the first invocation of `after`. */
interface EvalTrajectoryOrderRule {
  readonly before: string
  readonly after: string
}

/** Declarative AgentAssay-style trajectory assertions evaluated against trial tool traces. */
interface EvalTrajectoryAssertions {
  /** Map from 1-based turn index to tool names forbidden during that turn. */
  readonly perTurnForbiddenTools?: Readonly<Record<number, readonly string[]>>
  /** Tool names that must be invoked at least once across the trial. */
  readonly mustCall?: readonly string[]
  /** Tool names that must never be invoked during the trial. */
  readonly mustNotCall?: readonly string[]
  /** Ordering rules requiring `before` prior to the first invocation of `after`. */
  readonly mustCallBefore?: readonly EvalTrajectoryOrderRule[]
  /** Maximum permitted Edit/Write tool failures before failing the trajectory check. */
  readonly maxEditFailures?: number
  /** Maximum permitted Read tool calls across the trial (verifies outline/JumpTable efficiency). */
  readonly maxReadCalls?: number
  /** Deepest worker level that must complete with a report, measured from the root at zero. */
  readonly requiredDelegationDepth?: number
}

interface EvalTrajectoryCheckResult {
  readonly passed: boolean
  readonly violations: readonly string[]
}

/** Subagent orchestration configuration forwarded to `createAgentSession(...)`. */
interface EvalSubagentOptions {
  readonly enabled: boolean
  readonly foregroundOnly?: boolean
  readonly managedDelegation?: boolean
  readonly coordination?: boolean
  readonly turnLimits?: SubagentWiringOptions['turnLimits']
  readonly maxDelegationDepth?: number
  readonly maxActiveWorkers?: number
  readonly allowFork?: boolean
  readonly profiles?: readonly SubagentProfile[]
}

interface EvalCollaboration {
  readonly taskKind: 'local' | 'serial' | 'independent' | 'parallel-batch'
  readonly route: 'solo' | 'no-result' | 'report-only' | 'assisted' | 'parallel'
  readonly completed: number
  /** Completed workers with a nonempty report and a successful workspace tool. */
  readonly grounded: number
  /** Peak overlapping execution among those workers, excluding queues and approval waits. */
  readonly peakGrounded: number
  /** Strongest single batch overlap. Codes come from report text. File access remains unverified. */
  readonly batch?: {
    readonly workers: number
    readonly missingRoles: readonly string[]
    readonly hasFork: boolean
    readonly hasIsolated: boolean
    readonly missingReportCodes: readonly string[]
    readonly passed: boolean
  }
  readonly outcome: 'verified' | 'unverified' | 'failed' | 'blocked'
  /** Joint routing and verified task result. Null means no usable outcome. */
  readonly verifiedSuccess: boolean | null
}

/**
 * Self-contained coding benchmark scenario with pre-seeded defects and a separate
 * hidden test suite never exposed to the agent workspace.
 */
interface EvalScenario {
  readonly id: string
  readonly title: string
  readonly category: 'state' | 'parsing' | 'algorithms' | 'concurrency' | 'security' | 'patching'
  readonly prompt: string
  /** Optional multi-turn user prompt sequence overriding single-turn `prompt`. */
  readonly turns?: readonly string[]
  /** One cumulative visible test per turn, named "turnN: ...", scored independently after execution. */
  readonly cumulativeTurnTests?: boolean
  /** 1-based turn indices after which `session.history.compact()` runs automatically. */
  readonly compactAfterTurns?: readonly number[]
  /** Optional post-run validator checking final assistant output and/or workspace constraints. */
  readonly outputValidator?: (finalText: string, workspaceDir: string) => boolean | Promise<boolean>
  readonly verifyCommand: string
  /** Files materialized into the agent's isolated workspace (including visible tests). */
  readonly files: Readonly<Record<string, string>>
  /** Read-only hidden tests injected only on a clean base checkout during grading. */
  readonly hiddenTests: Readonly<Record<string, string>>
  /** Directory prefixes eligible to copy from agent workspace into the clean grading checkout. */
  readonly editablePrefixes?: readonly string[]
  /** Relative paths that must remain byte-for-byte unchanged even when inside `editablePrefixes`. */
  readonly readonlyPaths?: readonly string[]
  /** When true, stray or temporary files outside the clean diff fail grading. */
  readonly strictHygiene?: boolean
  /** Optional declarative trajectory assertions verified after trial completion. */
  readonly trajectoryAssertions?: EvalTrajectoryAssertions
  /** Optional default project-guidance discovery toggle for this scenario (overridden by arm). */
  readonly discoverGuidance?: boolean
  /** Optional default skill discovery toggle for this scenario (overridden by arm). */
  readonly discoverSkills?: boolean
  /** Optional default tool approval policy for this scenario (overridden by arm). */
  readonly approval?: AgentSessionApprovalPolicy
  /** Optional default Bash OS sandbox mode for this scenario (overridden by arm). */
  readonly sandbox?: LocalBashSandboxMode
  /** Optional default Code Mode loadout for this scenario (overridden by arm). */
  readonly codeMode?: CodeModeLoadout
  /** Optional default subagent orchestration configuration for this scenario (overridden by arm). */
  readonly subagents?: EvalSubagentOptions
  /** Evaluator-only routing context. Automatic scenarios allow a verified solo solution. */
  readonly collaboration?: {
    readonly taskKind: EvalCollaboration['taskKind']
    readonly requiredParallelWorkers?: number
    readonly requiredRoles?: readonly string[]
    readonly requiredReportCodes?: readonly string[]
    readonly requireMixedContext?: boolean
  }
  /** Optional deterministic MCP tool catalog exposed inside this scenario trial. */
  readonly mcpTools?: readonly McpTool[]
  /** Bind a stateful tool fixture and its grader to one trial, including repeated or concurrent arms. */
  readonly createTrialBindings?: () => Pick<EvalScenario, 'mcpTools' | 'outputValidator'>
  /** When true, overclaim/underclaim contradictions in final assistant text fail the trial. */
  readonly strictTranscriptConsistency?: boolean
  /** Optional deterministic AgentProbe tool fault rules enforced with Exercised Gate. */
  readonly faultRules?: readonly FaultRule[]
}

interface EvalExtensionFactoryContext {
  readonly provider: ChatProvider
  readonly maxSteps: number
  readonly timeoutMs: number
  readonly telemetry: TelemetryContext
}

/** Configuration for one arm in a paired A/B harness evaluation. */
interface EvalArm {
  readonly id: string
  readonly label: string
  readonly toolProfile?: ToolProfile
  readonly codeMode?: CodeModeLoadout
  readonly subagents?: EvalSubagentOptions
  readonly promptPreset?: PromptPreset
  readonly thinkingEffort?: ThinkingSelection
  readonly cacheRetention?: 'none' | 'short' | 'long'
  readonly maxSteps?: number
  /** Optional per-step idle/stall watchdog timeout in ms (overrides eval trial default). */
  readonly stepStallTimeoutMs?: number
  readonly enableObservations?: boolean
  readonly applicationInputBudgetTokens?: number | false
  readonly autoCompaction?: AgentSessionAutoCompactionOptions
  readonly discoverGuidance?: boolean
  readonly discoverSkills?: boolean
  readonly approval?: AgentSessionApprovalPolicy
  readonly sandbox?: LocalBashSandboxMode
  /** When true, OS sandboxes deny outbound/loopback network access during eval trials. */
  readonly denyNetwork?: boolean
  /** When true, fail the trial if the requested OS sandbox is unavailable on this host. */
  readonly sandboxFailClosed?: boolean
  /** Optional per-arm model identifier for `Model xor Harness` swap comparisons. */
  readonly modelId?: string
  readonly appendSystemPrompt?: string
  readonly extensionHookTimeoutMs?: number
  readonly extensions?: readonly Extension[]
  /** Static extension name declarations for ETCSOVG manifest decomposition when using `createExtensions`. */
  readonly declaredExtensions?: readonly string[]
  /** Optional arm-level AgentProbe tool fault rules overriding scenario defaults. */
  readonly faultRules?: readonly FaultRule[]
  readonly createExtensions?: (context: EvalExtensionFactoryContext) => readonly Extension[]
}

export type {
  EvalArm,
  EvalCollaboration,
  EvalExtensionFactoryContext,
  EvalScenario,
  EvalSubagentOptions,
  EvalTrajectoryAssertions,
  EvalTrajectoryCheckResult,
  EvalTrajectoryOrderRule
}
