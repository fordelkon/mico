import type { TelemetryContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  ApprovalMode,
  CodeModeExecutionEvent,
  CodeModeLoadout,
  ContextMeasurement,
  SandboxMode
} from '@mico/protocol'
import type { Extension, ExtensionErrorEvent } from '../extensions/types'
import type { PromptPreset } from '../prompt/system-prompt'
import type { RegisteredAgentTool } from '../tools/core/contract'
import type { WorkspaceOperations } from '../tools/operations/types'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../governance/authorization/types'
import type { TurnMemory } from '../memory/reference'
import type { McpToolSource } from '../ports/mcp'
import type { SubagentWiringOptions, ToolProfile } from '../runtime/tools/workspace-tools'

type AgentSessionApprovalPolicy =
  | 'auto-approve'
  | 'deny-all'
  | ((request: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalOutcome>)

interface AgentSessionAutoCompactionOptions {
  enabled: boolean
  budgetTokens?: number
  contextWindow?: number
  reserveTokens?: number
  keepRecentTokens?: number
  midTurn?: boolean
  maxSummaryChars?: number
}

interface ToolOptions {
  profile?: ToolProfile
  customTools?: readonly RegisteredAgentTool[]
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  codeMode?: CodeModeLoadout
  onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  mcp?: McpToolSource
}

interface ContextOptions {
  promptPreset?: PromptPreset
  projectGuidance?: string
  appendSystemPrompt?: string
  systemPrompt?: string
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  memories?: TurnMemory
  cacheRetention?: CacheRetention
  runtimeMeter?: boolean
  applicationInputBudgetTokens?: number | false
  autoCompaction?: AgentSessionAutoCompactionOptions
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
}

interface SessionPolicy {
  /** Approval requests are declined unless the caller provides a handler or opts in. */
  approval?: AgentSessionApprovalPolicy
  approvalMode?: ApprovalMode
  sandboxMode?: SandboxMode
}

interface SessionLimits {
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  /** Active execution time, excluding approval waits. */
  maxDurationMs?: number
}

/** Configuration for one headless session. Only a provider and workspace selection are required. */
interface SessionOptions {
  provider: ChatProvider
  cwd: string | null
  projectId?: string | null
  sessionId?: string
  modelId?: string
  thinkingEffort?: ThinkingSelection
  tools?: ToolOptions
  policy?: SessionPolicy
  context?: ContextOptions
  /** Open a JSONL tree or seed in-memory history with a copy of trusted messages. */
  storage?: { sessionFile: string } | { messages: readonly ChatProviderMessage[] }
  limits?: SessionLimits
  subagents?: SubagentWiringOptions
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  telemetry?: TelemetryContext
  validateResponse?: (text: string) => string | null
}

export type { AgentSessionApprovalPolicy, AgentSessionAutoCompactionOptions, SessionOptions }
