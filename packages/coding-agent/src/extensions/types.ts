import type { AgentStep, ToolErrorKind } from '@mico/agent-core'
import type {
  ChatProviderMessage,
  JsonObject,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'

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
type ToolCallHandler = (
  event: ToolCallHookEvent
) => Promise<ToolCallHookResult | void> | ToolCallHookResult | void
type ToolResultHandler = (
  event: ToolResultHookEvent
) => Promise<ToolResultHookPatch | void> | ToolResultHookPatch | void

type ExtensionAPI = {
  onBeforeTurn(handler: BeforeTurnHandler): void
  onAfterTurn(handler: AfterTurnHandler): void
  onBeforeModelStep(handler: BeforeModelStepHandler): void
  onAfterModelStep(handler: AfterModelStepHandler): void
  onToolCall(handler: ToolCallHandler): void
  onToolResult(handler: ToolResultHandler): void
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
  type AfterModelStepHandler,
  type AfterModelStepHookEvent,
  type AfterModelStepHookResult,
  type AfterTurnHandler,
  type AfterTurnHookEvent,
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
  type ToolCallDecision,
  type ToolCallHandler,
  type ToolCallHookEvent,
  type ToolCallHookResult,
  type ToolResultHandler,
  type ToolResultHookEvent,
  type ToolResultHookPatch,
  type ToolResultOutcome
}
