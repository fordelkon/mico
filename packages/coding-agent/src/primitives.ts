/**
 * `@mico/coding-agent/primitives` — Shared pure kernel closure and zero-heavy-dependency
 * leaf primitives consumed by `@mico/plugin-*` packages and `@mico/agent-runtime`.
 */

// Context & Compaction
export * from './context/compaction/constraint-triage'
export {
  type CutPointResult,
  estimateMessageTokens,
  findSafeCutPoint
} from './context/compaction/cut-point'
export * from './context/compaction/economics'
export * from './context/compaction/history-extractors'
export * from './context/compaction/identifier-corrections'
export * from './context/compaction/section-parsers'
export * from './context/compaction/summarizer'
export * from './context/compaction/summary-input'
export * from './context/compaction/text-input'
export * from './context/compaction/text-utils'
export * from './context/context-estimator'
export * from './context/provider-messages'

// Extension Contracts & Runtime
export {
  createExtensionRunner,
  createLazyExtensionRunner,
  ExtensionRunner
} from './extensions/runner'
export { StepProjection } from './extensions/step-projection'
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
} from './extensions/types'

// Leaf Ports
export * from './ports/execution-policy'
export * from './ports/observation-store'
export * from './ports/subagent-events'
export * from './ports/subagent-orchestrator'
export * from './ports/subagent-run-store'
export * from './ports/task-progress-store'
export * from './ports/tool-contract'

// Prompt Assembly
export * from './prompt/policy-sections'
export * from './prompt/summary-instructions'
export * from './prompt/system-prompt'

// Hybrid BM25 Search
export * from './search/hybrid-bm25'

// Secret Redaction & Safety Views
export * from './security/secret-patterns'
export {
  hasEncodedSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets,
  type SecretRedactionResult
} from './security/secret-redactor'
export * from './security/secret-safety-view'

// Session Tree & Replay
export * from './session/branch-summary'
export * from './session/jsonl-session-store'
export {
  type AbandonedBranchCollection,
  type BranchOptions,
  ROLLBACK_ENTRY,
  type SessionReplayBinding,
  SessionTree
} from './session/session-tree'
export * from './session/tool-replay'
export * from './session/types'

// Tools, Filesystem, Operations & Shared Leaf Utilities
export * from './tools/async-rw-lock'
export {
  type BashFullOutputHook,
  type BashFullOutputMeta,
  type BashToolOptions,
  createBashTool,
  MAX_BASH_CAPTURE_BYTES,
  MAX_BASH_STRUCTURED_STREAM_BYTES
} from './tools/bash-tool'
export * from './tools/code-mode-types'
export {
  type AgentTool,
  type AgentToolDefinition,
  type CodeModeToolMetadata,
  DEFAULT_BASH_TIMEOUT_MS,
  defineAgentTool,
  emitToolOutputDelta,
  freezeInput,
  isDeepFrozenInput,
  MAX_BASH_OUTPUT_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_WRITE_BYTES,
  type RegisteredAgentTool,
  registerTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionFailureOptions,
  type ToolExecutionResult,
  type ToolOutputFragment,
  ToolValidationError,
  type ToolValidationFailure,
  toProviderInputSchema,
  toToolOutputJsonSchema
} from './tools/contract'
export {
  executeToolBatch,
  type ToolBatchDispatch,
  ToolBatchScheduler,
  type ToolBatchSchedulerOptions
} from './tools/execution/batch'
export * from './tools/execution/compose'
export {
  applyAfterToolCall,
  HOOK_SELECTOR_FIELDS,
  jsonValuesEqual,
  preserveHookSelector,
  type ResolvedBeforeToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type ToolHookOptions
} from './tools/execution/interceptors'
export * from './tools/filesystem/edit-diff'
export * from './tools/filesystem/edit-size'
export * from './tools/filesystem/edit-tool'
export * from './tools/filesystem/file-content-tracker'
export * from './tools/filesystem/file-mutation-queue'
export * from './tools/filesystem/file-mutation-result'
export * from './tools/filesystem/read-tool'
export * from './tools/filesystem/search-tool'
export * from './tools/filesystem/syntax-check'
export * from './tools/filesystem/write-tool'
export * from './tools/operations/cmd'
export * from './tools/operations/filesystem'
export * from './tools/operations/process'
export type {
  BashExecOptions,
  BashExecResult,
  BashOperations,
  BwrapArgsOptions,
  EditOperations,
  EgressProxyChildEnv,
  EgressProxyEndpoint,
  LocalBashOperationsOptions,
  LocalBashProcessSpawner,
  LocalBashSandboxMode,
  LocalBashSandboxOptions,
  ReadOperations,
  ReadWindowResult,
  SearchOperations,
  SeatbeltProfileOptions,
  ShellConfig,
  WorkspaceOperations,
  WriteOperations
} from './tools/operations/types'
export * from './tools/pausable-clock'
export * from './tools/projection-core'
export {
  DEFAULT_MAX_RENDER_WORK_BYTES,
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  DEFAULT_MAX_TOTAL_REF_EXPANSIONS,
  type JsonSchemaToTsOptions,
  jsonSchemaToTypeScript,
  type McpStubToolDescriptor
} from './tools/schema-to-ts'
export * from './tools/subagent-arguments'
export * from './tools/truncate'

// Workspace Policy, Guidance, Snapshots & Symbol Outline
export * from './workspace/file-activity'
export * from './workspace/fs/path-policy'
export * from './workspace/outline/index'
export * from './workspace/project-guidance'
export * from './workspace/snapshot'
