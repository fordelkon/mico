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
} from './conversation/provider-messages'
export {
  parseToolTracePayload,
  toStoredToolTrace,
  toToolTracePart,
  type StoredToolTrace
} from './conversation/tool-trace-presentation'
export { createSkillSnapshot, skillCatalog, skillSettingsCatalog } from './skills/snapshot'
export { createWorkspaceTools, type WorkspaceToolOptions } from './tools/workspace-tools'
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
  createMinimalHarness,
  createTestHarness,
  createWorkspaceHarness,
  type HarnessApprovalPolicy,
  type HarnessAutoCompactionOptions,
  type HarnessCompactOptions,
  type HarnessCompactionResult,
  type HarnessPromptOptions,
  type HarnessTurnResult,
  type MinimalHarness,
  type MinimalHarnessOptions,
  type TestHarness,
  type TestHarnessOptions,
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

// Dynamic system prompt assembly
export {
  buildSystemPrompt,
  buildSystemPromptSections,
  diffPromptSections,
  type BuildSystemPromptOptions,
  type PromptPreset,
  type ToolPromptInfo
} from './prompt/system-prompt'

// Safe compaction cut points & file tracking
export {
  extractFileOperations,
  findSafeCutPoint,
  formatFileOperationsSection,
  isValidCutPoint,
  parseFileOperationsSection,
  shouldTriggerCompaction,
  stripFileOperationsSection,
  type CutPointResult,
  type SerializedFileOperations,
  type ShouldTriggerCompactionInput
} from './context/cut-point'

// Tool SDK, profiles, operations, diff, truncation & mutation serialization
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
export { createToolSet, type ToolProfile, type ToolSetOptions } from './tools/profiles'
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
export type { ToolHooks } from './tools/hooks'
export { createReadTool, type ReadToolOptions } from './tools/read-tool'
export { createWriteTool, type WriteToolOptions } from './tools/write-tool'
export { createEditTool, type EditToolOptions } from './tools/edit-tool'
export { createBashTool, type BashToolOptions } from './tools/bash-tool'
export { createGlobTool, createGrepTool, type SearchToolOptions } from './tools/search-tool'
export { withFileMutationQueue } from './tools/file-mutation-queue'
export {
  truncateHead,
  truncateHeadTail,
  truncateLine,
  truncateTail,
  type TruncateLimits,
  type TruncationResult
} from './tools/truncate'
export {
  findEditMatches,
  generateWindowedDiff,
  type EditMatchResult,
  type EditSpan,
  type WindowedDiffResult
} from './tools/edit-diff'
export {
  createLocalBashOperations,
  defaultEditOperations,
  defaultReadOperations,
  defaultSearchOperations,
  defaultWriteOperations,
  type BashExecOptions,
  type BashExecResult,
  type BashOperations,
  type EditOperations,
  type ReadOperations,
  type ReadWindowResult,
  type SearchOperations,
  type WorkspaceOperations,
  type WriteOperations
} from './tools/operations'
