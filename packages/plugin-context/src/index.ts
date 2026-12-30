// Plugin Entrypoint
export {
  createContextPlugin,
  observationsStateKey,
  type ContextPluginOptions
} from './plugin'

// Observations, Crushers, Foldable Spans & Young-Daly
export {
  FOLDABLE_EXPLORATION_TOOLS,
  computeFoldableSpans,
  type ComputeFoldableSpansOptions,
  type FoldableSpan
} from './observations/foldable-spans'
export {
  LOG_CRUSHER_MIN_BUDGET_BYTES,
  crushLogOrDiffObservation,
  type LogCrusherKind,
  type LogCrusherOptions
} from './observations/log-crusher'
export {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  INDEXABLE_OBSERVATIONS,
  LOCAL_OBSERVATIONS,
  TurnObservations,
  computeObservationHandle,
  pagePreview,
  repeatedFileChanges,
  searchPreview,
  splitsPair,
  type ArchiveWritesOptions,
  type BudgetLatch,
  type BudgetLatchKind,
  type ObservationBackingStore,
  type ObservationLineSlice,
  type ObservationRegexMatch,
  type ObservationSearchHit,
  type ObservationStoreMeta
} from './observations/observations'
export {
  SMART_CRUSHER_ARRAY_HEAD_ITEMS,
  SMART_CRUSHER_ARRAY_TAIL_ITEMS,
  SMART_CRUSHER_HIGH_ENTROPY_THRESHOLD,
  SMART_CRUSHER_MAX_IDENTIFIER_CHARS,
  SMART_CRUSHER_MIN_BUDGET_BYTES,
  crushStructuredJsonObservation,
  previewStructuredJson
} from './observations/smart-crusher'
export { computeYoungDalyOptimalInterval } from './observations/young-daly'

// Context Tools
export {
  MAX_FOLD_COVERED_CALL_IDS,
  MAX_FOLD_GIST_CHARS,
  MAX_FOLD_SPAN_KEY_CHARS,
  createFoldContextTool,
  type FoldContextInput,
  type FoldContextOptions,
  type FoldContextOutcome,
  type FoldContextRequest,
  type FoldableSpanSummary
} from './tools/fold-context-tool'
export { createReadToolResult } from './tools/read-tool-result'
export {
  RECORD_TASK_PROGRESS,
  TaskDependencySchema,
  TaskMemoryDependencySchema,
  TaskProgressSchema,
  checkTaskMemoryDependencies,
  createTaskProgressTools,
  evaluatePlanFenceBeforeAction,
  findStaleTaskDependencies,
  findStaleTaskDependenciesAsync,
  snapshotTaskDependencies,
  type EvaluatePlanFenceBeforeActionInput,
  type PlanFenceDecision,
  type PlanFenceMemoryRevisionChecker,
  type TaskDependency,
  type TaskMemoryDependency,
  type TaskMemoryRevisionCheckResult,
  type TaskProgress,
  type TaskProgressMemoryChecker,
  type TaskProgressToolsOptions
} from './tools/task-progress-tool'

// Context Compression & Provider Input Projection
export {
  MAX_SUMMARY_INPUT_BYTES,
  ProviderInputLimitExceeded,
  SUMMARY_TASK_ANCHOR,
  enforceBudgetAndArchive,
  finalizeHistory,
  prepareTextInput,
  renderSummarySource,
  type EnforceBudgetInput,
  type PreparedProviderInput,
  type SummaryInput,
  type SummaryRun,
  type SummarySourceMessage,
  type TextInput,
  type TurnInput
} from './context/compression/budget-projection'
export {
  DEFAULT_TOOL_RESULT_HISTORY_BYTES,
  INGEST_OBSERVATION_BYTES,
  MIN_OBSERVATION_PREVIEW_BYTES,
  OLDER_OBSERVATION_PREVIEW_BYTES,
  computeToolPartOccurrences,
  projectToolHistory,
  resolveObservationAgeSteps,
  type ToolContext
} from './context/compression/ingest-caps'
export {
  PHASE2_SAWTOOTH_TARGET_RATIO,
  SAWTOOTH_EVICTION_TARGET_RATIO,
  fitObservations
} from './context/compression/sawtooth-eviction'
export {
  applyMessageRangeFolds,
  computeToolBatchDistances,
  formatFoldedSpanNotice,
  recordArchivedWriteDiffs,
  recordRangeFoldTraces,
  snipSupersededExplorations,
  type ActiveContextFold,
  type AppliedRangeFoldSpan,
  type RangeFoldResult,
  type SnipSupersededOptions,
  type SnipSupersededResult,
  type ToolBatchDistances
} from './context/compression/snip-and-archive'
export {
  OBSERVATION_TOOLS,
  renderToolResultAtBudget,
  researchPreview,
  shortenToolResult,
  shortenToolResultWithKind,
  type ShortenCrusherKind,
  type ShortenedToolResult
} from './context/compression/tool-shortener'
export {
  RUNTIME_METER_BUDGET_RATIO,
  RUNTIME_METER_COST_RATIO,
  RUNTIME_METER_FOLD_HINT_RATIO,
  RUNTIME_METER_REMAINING_TIME_RATIO,
  RUNTIME_METER_STEP_RATIO,
  RUNTIME_METER_STRONG_FOLD_RATIO,
  RUNTIME_METER_URGENT_TIME_RATIO,
  appendRuntimeMeter,
  insertOptionalReference,
  optionalReference,
  type FoldableSpanHint,
  type RuntimeMeterInput,
  type RuntimeMeterResult
} from './context/optional-input'
export { estimateTurnInput, prepareTurnInput } from './context/provider-input'
export {
  ReplayAnchors,
  computeMessageDigest,
  type ReplayAnchorReconcileMeta,
  type ReplayAnchorReconcileResult
} from './context/replay-anchors'

// Context Builder & World-State Projection
export {
  ContextBuilder,
  buildContextProjectionSnapshot,
  type BuildContextProjectionInput
} from './context/context-builder'
export {
  MAX_PROJECTION_PART_CHARS,
  NOOP_REDACT,
  decodeCheckpointPartText,
  formatPreviewLine,
  formatPromptPreview,
  formatToolProjectionEntries,
  getMemoizedPartMetrics,
  parseCheckpointSections,
  parseRecalledMemorySlots,
  scaleCalibratedTokenCount,
  sliceUtf16Safe,
  truncateUtf16Safe,
  type CachedPartMetrics,
  type FormattedToolProjectionResult,
  type RedactTextFn,
  type RedactionOutcome,
  type TruncatedTextResult
} from './context/world-state/artifact-preview'
export {
  classifyHistoryEntry,
  type ClassifyHistoryEntryOptions,
  type HistoryTurnCounters
} from './context/world-state/projection-blocks'
export {
  analyzeAnthropicWireFraming,
  buildProjectionBlocks,
  buildProjectionStepDiff,
  computeResponsesChainInfo,
  type AnthropicWireAnalysis,
  type BuildProjectionBlocksInput,
  type BuildProjectionBlocksResult,
  type BuildProjectionStepDiffInput,
  type ResponsesChainInfo
} from './context/world-state/projection-diff'
export {
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  extractScopedGuidancePath,
  stripGuidanceWrapper,
  type ContextDraftEntry
} from './context/world-state/ring-taggers'
export {
  ProjectionTraceCollector,
  type PartTransformMeta,
  type PartTransformTrace
} from './context/world-state/trace-collector'

// Verification Subsystem
export * from './verification/anti-cheat'
export * from './verification/anti-cheat-scanners'
export * from './verification/citation-check'
export * from './verification/expected-checks'
export * from './verification/line-diff'
export * from './verification/locked-tests'
export * from './verification/oscillation-detector'
export * from './verification/receipt'
export * from './verification/workspace-hash'

// Frontier Harness Extensions
export {
  createEditFeedbackAndBreakerExtension,
  type EditFeedbackAndBreakerOptions
} from './extensions/edit-feedback'
export {
  createFrontierHarnessExtensions,
  type FrontierHarnessExtensionOptions
} from './extensions/frontier'
export {
  createLocalContextSnapshotExtension,
  type LocalContextSnapshotOptions
} from './extensions/local-context-snapshot'
export {
  createReasoningSandwichExtension,
  type ReasoningSandwichOptions
} from './extensions/reasoning-sandwich'
export { resolveSessionKey } from './extensions/session-key'
export { createSpecCriticExtension, type SpecCriticOptions } from './extensions/spec-critic'
export {
  FilePathInputSchema,
  canonicalizeTrackedPath,
  formatDisplayPath
} from './extensions/tracked-path'
export {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isReadOnlyVerificationCommand,
  isVerificationInput,
  isVerificationSuiteCommand,
  type VerificationShellAnalyzer
} from './extensions/verification-command'
export {
  createVerificationGateExtension,
  type VerificationGateOptions
} from './extensions/verification-gate'
