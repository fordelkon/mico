/**
 * Root `@mico/protocol` entrypoint — strictly ZERO runtime `zod` imports.
 * Safe for Electron preload, renderer, browser, and Node consumers.
 * Import runtime Zod schemas from `@mico/protocol/schemas`.
 */
export * from './config/agent-defaults'
export {
  ATTRIBUTED_PREFIXES,
  type AttributedMessageDescriptor,
  type AttributedMessageId,
  isAttributedOrSyntheticUserText,
  isMemoryUnavailableNotice,
  MEMORY_UNAVAILABLE_NOTICE,
  matchAttributedUserText,
  PROJECT_GUIDANCE_WRAPPER_PREFIX,
  stripGuidanceWrapper
} from './context/attributed-context'
export * from './context/budget'
export type {
  ContextMeasurement,
  ContextTokenBreakdown,
  ContextTokenBucket
} from './context/measurement'
export type {
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionAuxiliaryStep,
  ContextProjectionBlock,
  ContextProjectionBucket,
  ContextProjectionCacheStatus,
  ContextProjectionCheckpointSections,
  ContextProjectionCompactionDecision,
  ContextProjectionDecisionSource,
  ContextProjectionDecisionStatus,
  ContextProjectionDetailRequest,
  ContextProjectionDiffStatus,
  ContextProjectionFoldableSpan,
  ContextProjectionMemoryDriftCounts,
  ContextProjectionMemorySlotEntry,
  ContextProjectionMemorySlots,
  ContextProjectionOptionalDecision,
  ContextProjectionPart,
  ContextProjectionPipelineSummary,
  ContextProjectionPlanFence,
  ContextProjectionPromptSection,
  ContextProjectionReportedUsage,
  ContextProjectionRing,
  ContextProjectionSessionTaint,
  ContextProjectionSnapshot,
  ContextProjectionSourceKind,
  ContextProjectionStepDiff,
  ContextProjectionStepSummary,
  ContextProjectionTool,
  ContextProjectionTransformKind,
  ContextProjectionYoungDaly
} from './context/projection'
export {
  type ChatDocumentPart,
  type ChatMessage,
  type ChatUserMessage,
  CodeDocumentExtensions,
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes
} from './conversation/chat'
export * from './conversation/provider-stream'
export type {
  ExecutionProfileSnapshot,
  PersistedSession,
  SessionRecovery,
  SessionSummary
} from './conversation/session'
export {
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  matchesTurnSource,
  queuedTurnRequestId,
  type SteeringReceipt,
  type TurnFailure,
  type TurnFailureCode,
  type TurnStartRequest,
  type TurnSteerRequest,
  type TurnStreamChunk,
  type TurnStreamEvent,
  type TurnTerminalEvent
} from './conversation/turn'
export {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  MAX_MEMORY_CONTENT_BYTES,
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_PATH_CHARS,
  MAX_MEMORY_EVIDENCE_SYMBOL_CHARS,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_MEMORY_SEARCH_BYTES,
  MAX_MEMORY_SOURCE_QUOTE_CHARS,
  MAX_RECALLED_TOPICS,
  MAX_SLOT0_GUARDRAIL_BYTES,
  MEMORY_SCOPES,
  type MemoryCategory,
  type MemoryContext,
  type MemoryDriftState,
  type MemoryEnforcement,
  type MemoryEvidence,
  type MemoryForgetInput,
  type MemoryKnowledgeClass,
  type MemoryPolicy,
  type MemoryProvenance,
  type MemoryQueryOptions,
  type MemoryRecallSummary,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  type MemoryRevisionCheckResult,
  type MemoryRevisionDependency,
  type MemoryScope,
  type MemorySearchInput,
  type MemorySearchResult,
  type MemorySourceKind,
  type MemoryTaintLevel,
  type MemoryTaskPhase,
  type MemoryToolRememberInput,
  type MemoryVerificationState,
  resolveKnowledgeDefaults,
  resolveMemoryPolicy
} from './knowledge/memory'
export * from './knowledge/safety'
export {
  type ChatSkillInvocationPart,
  MAX_SKILL_DESCRIPTION_LENGTH,
  PROJECT_SKILL_ROOT_SPECS,
  SKILL_SOURCES,
  type SkillCatalog,
  type SkillCollision,
  type SkillDocument,
  type SkillLintWarning,
  type SkillSource,
  type SkillTrustFinding,
  type SkillTrustGrade
} from './knowledge/skills'
export {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  APPROVAL_MODES,
  type ApprovalGrant,
  type ApprovalGrantMatcherKind,
  type ApprovalGrantRequest,
  type ApprovalGrantScope,
  type ApprovalMode,
  attenuateApprovalMode,
  attenuateSandboxMode,
  COMMAND_INTENTS,
  type CommandIntent,
  OS_SANDBOX_BACKENDS,
  type OsSandboxBackend,
  PERMISSION_SESSION_RULE_SCOPES,
  type PermissionResponse,
  type PermissionSessionRule,
  SANDBOX_MODES,
  SANDBOX_NETWORK_POLICIES,
  type SandboxContainmentStatus,
  type SandboxMode,
  type SandboxNetworkPolicy,
  type SessionExecutionModes,
  type SuggestedApprovalGrant,
  type SuggestedSessionRule,
  TOOL_PERMISSION_STATES,
  type ToolPermissionClassifierVerdict,
  type ToolPermissionData,
  usesAutomaticReview
} from './permissions/permissions'
export {
  READ_TASK_GRAPH,
  type TaskGraphEvidenceVerifier,
  type TaskGraphNode,
  type TaskGraphNodeStatus,
  type TaskGraphNodeUpsert,
  type TaskGraphSnapshot,
  type TaskGraphUpdateInput,
  type TaskGraphUpdateResult,
  UPDATE_TASK_GRAPH
} from './planning/task-graph'
export * from './planning/task-graph-engine'
export {
  RECORD_TASK_PROGRESS,
  type TaskDependency,
  type TaskProgress
} from './planning/task-progress'
export * from './primitives/ipc-result'
export * from './primitives/json'
export {
  diffLineArrays,
  diffLineSlice,
  formatUnifiedHunk,
  type LineDiffOp,
  type LineDiffOpKind,
  type MyersDiffOptions,
  type TrimmedLineDiff,
  type UnifiedHunkStyle
} from './primitives/line-diff'
export * from './primitives/text'
export * from './reasoning/reasoning'
export * from './subagents/profiles'
export {
  ACTIVE_SUBAGENT_RUN_STATES,
  DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS,
  isActiveSubagentState,
  isSettledSubagentState,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  MAX_SUBAGENT_STEPS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
  MAX_VERIFY_COMMAND_CHARS,
  SUBAGENT_MESSAGE_KINDS,
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_RUN_STATES,
  SUBAGENT_SEND_INTENTS,
  SUBAGENT_SPILL_BYTES,
  SUBAGENT_STREAM_DELTA_KINDS,
  SUBAGENT_WORKTREE_STATES,
  type SubagentBudgetSnapshot,
  type SubagentContextMode,
  type SubagentDelegationCapability,
  type SubagentEventKind,
  type SubagentEventRecord,
  type SubagentForkFallbackReason,
  type SubagentIsolationMode,
  type SubagentMcpGate,
  type SubagentMergeMode,
  type SubagentMessageKind,
  type SubagentOutputFormat,
  type SubagentPremise,
  type SubagentRoleId,
  type SubagentRunRecord,
  type SubagentRunState,
  type SubagentStreamDeltaKind,
  type SubagentStreamEvent,
  type SubagentUsage,
  type SubagentWorktreeDiffStat,
  type SubagentWorktreeInfo,
  type SubagentWorktreeState
} from './subagents/records'
export * from './subagents/tools'
export {
  CODE_MODE_INNER_CALL_STATUSES,
  CODE_MODE_NAMESPACES,
  type CodeModeEpochPhase,
  type CodeModeExecutionEvent,
  type CodeModeInnerCallRecord,
  type CodeModeInnerCallStatus,
  type CodeModeLoadout,
  type CodeModeMetrics,
  type CodeModeNamespace,
  hasMutatedWorkspaceFlag,
  MAX_CODE_PROGRAM_CHARS,
  MAX_CODE_PROGRAM_RESULT_BYTES
} from './tools/code-mode'
export * from './tools/edit-arguments'
export type { ToolErrorKind } from './tools/error-kind'
export * from './tools/mcp'
export * from './tools/output'
export * from './tools/presentation'
export {
  type ChatToolTraceInput,
  type ChatToolTracePart,
  type ChatToolTracePresentation,
  getToolTracePresentation,
  getWriteOperation,
  type StoredToolTrace,
  TOOL_TRACE_PRESENTATION_MAX_BYTES,
  type ToolTraceEditEntry,
  type ToolTraceInput
} from './tools/trace'
