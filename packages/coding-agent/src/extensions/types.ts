import type { AgentStep, ToolErrorKind } from '@mico/agent-core'
import type {
  ChatProviderMessage,
  JsonObject,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'

import type { PromptSection } from '../context/prompt/system-prompt'
import type { RegisteredAgentTool } from '../tools/core/contract'

type ToolCallHookEvent = {
  sessionId?: string
  toolCallId: string
  toolName: string
  input: JsonObject
  cwd: string
  signal: AbortSignal
}

type ToolCallHookResult =
  | { action: 'allow' }
  | { action: 'ask'; reason?: string }
  | { action: 'block'; reason: string }
  | { action: 'modify'; input: JsonObject }

type ToolCallDecision =
  { action: 'block'; reason: string } | { action: 'allow'; input: JsonObject; askReason?: string }

type ToolResultHookEvent = {
  sessionId?: string
  toolCallId: string
  toolName: string
  input: JsonObject
  output: string
  details?: JsonValue
  isError: boolean
  errorKind?: ToolErrorKind
  cwd: string
  signal: AbortSignal
}

type ToolResultHookPatch = {
  output?: string
  details?: JsonValue
  isError?: boolean
}

type ToolResultOutcome = {
  output: string
  details?: JsonValue
  isError: boolean
}

type BeforeTurnHookEvent = {
  sessionId: string
  promptText: string
  cwd: string | null
  /** Monotonically incremented when the workspace or session baseline is reset or rewound. */
  workspaceGeneration?: number
}

type AfterTurnHookEvent = {
  sessionId: string
  assistantText: string
  steps: number
  aborted: boolean
  errorMessage?: string
}

type BeforeModelStepHookEvent = {
  sessionId?: string
  step: number
  messages: readonly ChatProviderMessage[]
  toolsAllowed: boolean
  /** Reports provider adaptive-thinking capability when known (false indicates budget-mode). */
  adaptiveThinking?: boolean
}

type BeforeModelStepHookResult = {
  messages?: ChatProviderMessage[]
  thinkingEffort?: ThinkingSelection
  thinkingEffortReason?: string
}

type BeforeModelStepOutcome = {
  messages: ChatProviderMessage[]
  thinkingEffort?: ThinkingSelection
  thinkingEffortSource?: string
  thinkingEffortReason?: string
}

type AfterModelStepHookEvent = {
  sessionId: string
  step: AgentStep
  history: readonly ChatProviderMessage[]
  usage?: ProviderUsage
  cwd: string | null
  signal?: AbortSignal
  maxSteps?: number
  remainingSteps?: number
  elapsedMs?: number
}

type AfterModelStepHookResult =
  { action: 'stop' } | { action: 'continue'; continuationPrompt?: string }

type TransformContextHookEvent = {
  sessionId?: string
  messages: readonly ChatProviderMessage[]
}

type BeforeCompactHookEvent = {
  sessionId: string
  messageCount: number
  estimatedTokens: number
}

type BeforeCompactHookResult = {
  cancel?: boolean
  customInstructions?: string
}

type BeforeCompactDecision = {
  cancel: boolean
  customInstructions?: string
}

type AfterCompactHookEvent = {
  sessionId: string
  summary: string
  readFiles: readonly string[]
  modifiedFiles: readonly string[]
}

type ExtensionErrorEvent = {
  extensionName: string
  hook: string
  error: Error
}

type BeforeTurnHandler = (event: BeforeTurnHookEvent) => Promise<void> | void
type AfterTurnHandler = (event: AfterTurnHookEvent) => Promise<void> | void
type BeforeModelStepHandler = (
  event: BeforeModelStepHookEvent
) => Promise<BeforeModelStepHookResult | void> | BeforeModelStepHookResult | void
type AfterModelStepHandler = (
  event: AfterModelStepHookEvent
) => Promise<AfterModelStepHookResult | void> | AfterModelStepHookResult | void
type TransformContextHandler = (
  event: TransformContextHookEvent
) => Promise<ChatProviderMessage[] | void> | ChatProviderMessage[] | void
type ToolCallHandler = (
  event: ToolCallHookEvent
) => Promise<ToolCallHookResult | void> | ToolCallHookResult | void
type ToolResultHandler = (
  event: ToolResultHookEvent
) => Promise<ToolResultHookPatch | void> | ToolResultHookPatch | void
type BeforeCompactHandler = (
  event: BeforeCompactHookEvent
) => Promise<BeforeCompactHookResult | void> | BeforeCompactHookResult | void
type AfterCompactHandler = (event: AfterCompactHookEvent) => Promise<void> | void

type ExtensionAPI = {
  registerTool(tool: RegisteredAgentTool): void
  registerPromptSection(section: PromptSection): void
  onBeforeTurn(handler: BeforeTurnHandler): void
  onAfterTurn(handler: AfterTurnHandler): void
  onBeforeModelStep(handler: BeforeModelStepHandler): void
  onAfterModelStep(handler: AfterModelStepHandler): void
  onTransformContext(handler: TransformContextHandler): void
  onToolCall(handler: ToolCallHandler): void
  onToolResult(handler: ToolResultHandler): void
  onBeforeCompact(handler: BeforeCompactHandler): void
  onAfterCompact(handler: AfterCompactHandler): void
}

type Extension = {
  name: string
  setup: (api: ExtensionAPI) => Promise<void> | void
}

type ExtensionRunnerOptions = {
  onError?: (event: ExtensionErrorEvent) => void
  hookTimeoutMs?: number
}

function defineExtension(extension: Extension): Extension {
  return extension
}

export {
  type AfterCompactHandler,
  type AfterCompactHookEvent,
  type AfterModelStepHandler,
  type AfterModelStepHookEvent,
  type AfterModelStepHookResult,
  type AfterTurnHandler,
  type AfterTurnHookEvent,
  type BeforeCompactDecision,
  type BeforeCompactHandler,
  type BeforeCompactHookEvent,
  type BeforeCompactHookResult,
  type BeforeModelStepHandler,
  type BeforeModelStepHookEvent,
  type BeforeModelStepHookResult,
  type BeforeModelStepOutcome,
  type BeforeTurnHandler,
  type BeforeTurnHookEvent,
  defineExtension,
  type Extension,
  type ExtensionAPI,
  type ExtensionErrorEvent,
  type ExtensionRunnerOptions,
  type PromptSection,
  type ToolCallDecision,
  type ToolCallHandler,
  type ToolCallHookEvent,
  type ToolCallHookResult,
  type ToolResultHandler,
  type ToolResultHookEvent,
  type ToolResultHookPatch,
  type ToolResultOutcome,
  type TransformContextHandler,
  type TransformContextHookEvent
}
