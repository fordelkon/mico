import type { TelemetryContext, ToolBatchRequest, ToolExecution } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  ResearchForkFallbackReason,
  ResearchMode,
  ResearchOutputFormat
} from '@mico/protocol/schemas'
import type { ToolRegistry } from '../../tools/registry'
import type { ToolProgramOptions } from '../../tools/code-mode/tool-program'

const MAX_TASKS_PER_TURN = 6
const MAX_MODEL_STEPS = 5
const MAX_TOOL_CALLS = 8
const MAX_INPUT_TOKENS = 32_000
const DEFAULT_FORK_INPUT_TOKENS = 128_000
const MAX_REPORT_CHARS = 8_192
const TASK_TIMEOUT_MS = 120_000
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3
const WORKER_EXTRA_TOOL_HISTORY_BYTES = 8_192

interface RequiredMemoryPremise {
  readonly key: string
  readonly label: string
}

/**
 * Warm parent turn prefix snapshot for LangChain-style Forked Subagents.
 * Preserves Token-0 tool definitions and the settled parent message array byte-for-byte
 * so forked read-only workers inherit the parent's provider KV cache on Step 1.
 */
interface ResearchForkContext {
  /** Exact projected parent message array (System + Ring-1 + history) up to before the active DelegateResearch call. */
  messages: readonly ChatProviderMessage[]
  /** Exact Token-0 tool definitions sent by the parent turn (reused verbatim so KV-cache prefix stays byte-identical). */
  tools?: readonly ChatProviderTool[]
  /** Parent sessionId for provider prompt-cache routing affinity. */
  sessionId?: string
  /** Inherited prompt-cache retention policy. */
  cacheRetention?: CacheRetention
  /** Effective input token ceiling for the forked worker (parent prefix can exceed isolated 32k cap). */
  inputBudgetTokens?: number
  /** True when parent's prompt cache has already gone cold (causes graceful fallback to isolated mode). */
  idleTtlExpired?: boolean
}

interface ResearchRoleDefinition {
  readonly id: string
  readonly name: string
  readonly instructions: string
  readonly defaultMode?: ResearchMode
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

interface ResolvedResearchProvider {
  readonly provider: ChatProvider
  readonly providerId?: string
  readonly modelId?: string
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

type DelegateResearchToolOptions = {
  limits?: {
    maxTasks: number
    maxSteps: number
    timeoutMs: number
    allowFork: boolean
    instructions?: string
  }
  /** Prompt cache retention inherited from the parent turn; defaults to `'short'`. */
  cacheRetention?: CacheRetention
  /** Supplies a snapshot of the active parent turn's warm KV-cache prefix for `mode: 'fork'`. */
  getForkContext?: () => ResearchForkContext | undefined
  /** Optional parent telemetry context propagated into subagent model loops via child spans. */
  telemetry?: TelemetryContext
  /** Optional named research roles selectable per call (`role`) or per task (`taskRoles`). */
  roles?: readonly ResearchRoleDefinition[]
  /** Optional role-aware provider router for heterogeneous model/effort dispatch. */
  resolveProvider?: (roleId?: string) => ResolvedResearchProvider | undefined
  /** Parent model key used to detect heterogeneous worker models and safely downgrade `fork` to `isolated`. */
  parentModelKey?: string
  /** Optional cumulative worker token ceiling across all tasks in a single parent turn. */
  maxTotalWorkerTokens?: number
  /** Consecutive identical worker failures before circuit-breaking subsequent tasks/calls (default 3). */
  maxConsecutiveFailures?: number
  /** Optional initial taint snapshot inherited from parent turn into the worker's RunToolProgram. */
  getInitialTaint?: ToolProgramOptions['getInitialTaint']
  /** Optional taint propagation callback notifying parent when a research worker reads workspace files. */
  onTaintObserved?: ToolProgramOptions['onTaintObserved']
}

interface ForkContextResolution {
  readonly forkContext?: ResearchForkContext
  readonly fallbackReason?: ResearchForkFallbackReason
}

interface WorkerReadRegistry {
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

interface WorkerReadTaintHooks {
  readonly getInitialTaint?: ToolProgramOptions['getInitialTaint']
  readonly onTaintObserved?: ToolProgramOptions['onTaintObserved']
}

interface InvestigateConfig {
  readonly provider: ChatProvider
  readonly baseReads: ToolRegistry
  readonly task: string
  readonly signal: AbortSignal
  readonly sharedPrefixKey: string
  readonly cacheRetention: CacheRetention
  readonly steps: number
  readonly thinkingEffort: ThinkingSelection
  readonly outputFormat: ResearchOutputFormat
  readonly projectInstructions?: string
  readonly forkContext?: ResearchForkContext
  readonly requirePremiseVerdicts: boolean
  readonly requiredMemoryPremises: readonly RequiredMemoryPremise[]
  readonly telemetry?: TelemetryContext
  readonly getInitialTaint?: ToolProgramOptions['getInitialTaint']
  readonly onTaintObserved?: ToolProgramOptions['onTaintObserved']
  readonly onUsage: (usage: ProviderUsage | undefined) => void
  readonly getMidRunStopReason: (step: number) => string | null
}

interface InvestigateOutcome {
  readonly report: string
  readonly unverifiedPremises: readonly string[]
}

export {
  DEFAULT_FORK_INPUT_TOKENS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  MAX_INPUT_TOKENS,
  MAX_MODEL_STEPS,
  MAX_REPORT_CHARS,
  MAX_TASKS_PER_TURN,
  MAX_TOOL_CALLS,
  TASK_TIMEOUT_MS,
  WORKER_EXTRA_TOOL_HISTORY_BYTES,
  type DelegateResearchToolOptions,
  type ForkContextResolution,
  type InvestigateConfig,
  type InvestigateOutcome,
  type RequiredMemoryPremise,
  type ResearchForkContext,
  type ResearchRoleDefinition,
  type ResolvedResearchProvider,
  type WorkerReadRegistry,
  type WorkerReadTaintHooks
}
