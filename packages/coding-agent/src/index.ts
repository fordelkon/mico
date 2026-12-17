export { CodingAgent, type CodingAgentOptions } from './conversation/coding-agent'
export { restoreInterruptedReply, type InterruptedDisplayEntry } from './conversation/display'
export { ModelSelectionError, type ModelSelection } from './conversation/model-selection'
export type { SessionTitleUpdate } from './conversation/title-generator'
export type {
  SessionStore,
  PendingTurnContext,
  ProviderUserMessage,
  TurnRunHandle
} from './conversation/session-store'
export {
  toProviderCheckpointContext,
  toProviderReplayContext
} from './context/provider-messages'
export {
  parseToolTracePayload,
  toStoredToolTrace,
  toToolTracePart,
  type StoredToolTrace
} from './conversation/tool-trace-presentation'
export { createSkillSnapshot, skillCatalog, skillSettingsCatalog } from './skills/snapshot'
export {
  createWorkspaceTools,
  type ToolProfile,
  type WorkspaceToolOptions
} from './tools/workspace-tools'
export type { McpTool, McpToolSource } from './tools/mcp-tools'
export {
  RECORD_TASK_PROGRESS,
  TaskProgressSchema,
  type TaskProgress
} from './tools/task-progress-tool'
export { ToolPermissionDeniedError, type ToolApprovalRequest } from './tools/permissions'
export {
  MAX_MEMORY_SEARCH_BYTES,
  MemoryForgetInputSchema,
  MemoryRememberInputSchema,
  MemorySearchInputSchema,
  type MemoryContext,
  type MemoryForgetInput,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  type MemoryScope,
  type MemorySearchInput,
  type MemorySearchResult
} from './memory/schema'

// Progressive mini harnesses
export {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createMinimalHarness,
  createReasoningSandwichExtension,
  createSpecCriticExtension,
  createTestHarness,
  createVerificationGateExtension,
  createWorkspaceHarness,
  findBrokenFileLineCitations,
  type EditFeedbackAndBreakerOptions,
  type FrontierHarnessExtensionOptions,
  type HarnessApprovalPolicy,
  type HarnessAutoCompactionOptions,
  type HarnessCompactOptions,
  type HarnessCompactionResult,
  type HarnessPromptOptions,
  type HarnessTurnResult,
  type LocalContextSnapshotOptions,
  type MinimalHarness,
  type MinimalHarnessOptions,
  type ReasoningSandwichOptions,
  type SpecCriticOptions,
  type TestHarness,
  type TestHarnessOptions,
  type VerificationGateOptions,
  type WorkspaceCheckpoint,
  type WorkspaceHarness,
  type WorkspaceHarnessOptions
} from './harness'

// Tree-structured sessions & stores
export {
  InMemorySessionStore,
  JsonlSessionStore,
  SessionTree,
  type BranchSummaryTreeEntry,
  type CompactionNoticeRecord,
  type CompactionTreeEntry,
  type ContextEditTreeEntry,
  type CreateSessionInput,
  type InMemorySessionStoreOptions,
  type JsonlSessionStoreOptions,
  type LabelTreeEntry,
  type MessageTreeEntry,
  type MetadataTreeEntry,
  type SessionReplayBinding,
  type SessionTreeEntry,
  type SessionTreeEntryBase,
  type SessionTreeHeader,
  type SessionTreeOptions
} from './session'

// Typed extension runtime
export {
  createExtensionRunner,
  defineExtension,
  ExtensionRunner,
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
} from './extensions'

// Dynamic system prompt assembly & attributed context framing
export {
  buildAttributedContextMessages,
  buildSystemPrompt,
  type AttributedContextInput,
  type BuildSystemPromptOptions,
  type PromptPreset,
  type ToolPromptInfo
} from './prompt/system-prompt'

// Tool SDK, registry interceptors & pluggable workspace operations
export {
  defineAgentTool,
  registerTool,
  ToolExecutionFailureError,
  ToolValidationError,
  type AgentTool,
  type AgentToolDefinition,
  type RegisteredAgentTool,
  type ToolExecutionContext,
  type ToolExecutionResult
} from './tools/contract'
export {
  ToolRegistry,
  type AfterToolCallContext,
  type AfterToolCallModification,
  type BeforeToolCallContext,
  type BeforeToolCallDecision,
  type ToolInterceptors,
  type ToolPromptDescriptor,
  type ToolRegistryOptions
} from './tools/registry'
export { classifyBashCommandIntent, isReadOnlyBashCommand } from './tools/bash-tool'
export { buildSeatbeltProfile, createLocalBashOperations } from './tools/operations'
export type {
  BashExecOptions,
  BashExecResult,
  BashOperations,
  LocalBashOperationsOptions,
  LocalBashSandboxMode,
  EditOperations,
  ReadOperations,
  ReadWindowResult,
  SearchOperations,
  WorkspaceOperations,
  WriteOperations
} from './tools/operations'

// Paired A/B harness evaluation suite
export {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  DEFAULT_REFERENCE_EVAL_PRICING,
  EVAL_SCENARIOS,
  LONG_HORIZON_EVAL_SCENARIOS,
  exactMcNemarTest,
  formatPairedEvalMarkdown,
  gradeScenarioWorkspace,
  hodgesLehmannMedian,
  isVerificationCommand,
  materializeScenarioWorkspace,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  runPairedEvalSuite,
  runSingleEvalTrial,
  selectEvalScenarios,
  verifyScenarioNegativeControl,
  wilsonInterval,
  type ArmAggregateSummary,
  type ConfidenceInterval,
  type EvalArm,
  type EvalCostPricing,
  type EvalExtensionFactoryContext,
  type EvalFailureCategory,
  type EvalGradingResult,
  type EvalScenario,
  type EvalTrialMetrics,
  type EvalTrialResult,
  type PairedContinuousStats,
  type PairedEvalReport,
  type PairedEvalRunOptions,
  type PairedSolveRateStats
} from './eval'
