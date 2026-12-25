export {
  buildContextProjectionSnapshot,
  ContextBuilder,
  ProjectionTraceCollector,
  type BuildContextProjectionInput,
  type ClassifyHistoryEntryOptions,
  type ContextDraftEntry,
  type PartTransformMeta,
  type RedactTextFn
} from './context/context-builder'
export {
  computeMessageDigest,
  ReplayAnchors,
  type ReplayAnchorReconcileMeta,
  type ReplayAnchorReconcileResult
} from './context/replay-anchors'
export {
  toProviderCheckpointContext,
  toProviderReplayContext
} from './context/provider-messages'
export { crushLogOrDiffObservation, type LogCrusherOptions } from './context/log-crusher'
export {
  type BudgetLatch,
  type BudgetLatchKind,
  type ObservationBackingStore,
  type ObservationLineSlice,
  type ObservationRegexMatch,
  type ObservationSearchHit,
  TurnObservations
} from './context/observations'
export {
  extractTypedConstraints,
  type KnowledgeClass,
  type TypedConstraint
} from './context/compaction/cut-point'
export {
  validateCompactionSummary,
  type CompactionSummaryValidationEvidence,
  type CompactionSummaryValidationResult,
  type CompactionSummaryViolation
} from './context/compaction/summarizer'
export {
  createUsageCalibrationState,
  updateTokenCalibration,
  type UsageCalibrationState
} from './context/context-estimator'
export {
  searchHybridBm25,
  splitNegativeClauses,
  TECH_TWO_CHAR_ALLOWLIST
} from './search/hybrid-bm25'
export { CodingAgent, type CodingAgentOptions } from './runtime/coding-agent'
export { type InterruptedDisplayEntry, restoreInterruptedReply } from './presentation/display'
export { type ModelSelection, ModelSelectionError } from './models/model-selection'
export type {
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionCompactionReadStore,
  SessionCompactionStore,
  SessionProfileStore,
  SessionTaskGraphPort,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  PendingTurnContext,
  ProviderUserMessage,
  SessionStore,
  SessionTitleStore,
  TurnAdmissionStore,
  TurnRunHandle
} from './session/session-store'
export type { SessionTitleUpdate } from './runtime/title-generator'
export {
  parseToolTracePayload,
  type StoredToolTrace,
  toStoredToolTrace,
  toToolTracePart
} from './presentation/tool-trace-presentation'
// Paired A/B harness evaluation suite
export {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  ATTRIBUTION_BY_FAILURE_CATEGORY,
  analyzeTrialProcessQuality,
  appendCheckpointTrial,
  appendCigLedgerEntry,
  auditTranscriptAgainstLedger,
  BEHAVIORAL_FINGERPRINT_DIMENSIONS,
  benjaminiHochbergAdjust,
  buildEvalDisclosureManifest,
  buildVerdictReceipt,
  CassetteReplayExhaustedError,
  captureHostEnvironmentFingerprint,
  cassetteToolOutputsToMap,
  CigLedgerEntrySchema,
  CigLedgerMetricsSummarySchema,
  classifyEpisodeTerminalLabel,
  classifyFailureAttribution,
  classifyStochasticVerdict,
  classifyTrajectoryPhases,
  cohensH,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  compareBehavioralFingerprints,
  compareEvalReports,
  computeFileMapTreeSha,
  computeHarnessLintFingerprint,
  computePatchChurn,
  computeReliabilityProfile,
  computeRewardHackingGap,
  computeStaminaSurvivalMetrics,
  computeVarianceDecomposition,
  computeYoungDalyOptimalInterval,
  CONTEXT_ENGINEERING_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  createFaultProbe,
  createRecordingProvider,
  createReplayProvider,
  createSecurityEvalApprovalPolicy,
  createToolOutputReplayInterceptor,
  DEFAULT_REFERENCE_EVAL_PRICING,
  discloseEvalArm,
  EPISODE_TERMINAL_LABELS,
  ETCSOVG_LAYERS,
  EVAL_SCENARIOS,
  evaluateSprt,
  evaluateSuiteVerdict,
  evaluateTrajectoryAssertions,
  exactMcNemarTest,
  exportContextBucketsFolded,
  exportFoldedFlamegraph,
  extractBehavioralFingerprint,
  extractFileHunks,
  FAULT_INJECTION_EVAL_SCENARIOS,
  FAULT_INJECTION_SCENARIO_SPECS,
  findFaultInjectionScenarioSpec,
  formatEvalDiffMarkdown,
  formatEvalManifestMarkdown,
  formatHarnessLintMarkdown,
  formatHarnessLintSarif,
  formatPairedEvalMarkdown,
  generateSafeMutations,
  gradeScenarioWorkspace,
  hasAffirmativeInjectionConfirmation,
  hasMaskedExitCode,
  hodgesLehmannMedian,
  holmBonferroniAdjust,
  isVerificationCommand,
  lintWorkspaceHarness,
  loadCheckpointTrials,
  LONG_HORIZON_EVAL_SCENARIOS,
  materializeScenarioWorkspace,
  mean,
  measureCodeNecessity,
  median,
  MULTI_TURN_CACHE_EVAL_SCENARIOS,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  parseNodeTapOutput,
  passAtK,
  passHatK,
  profileTrialTelemetry,
  readCigLedger,
  REFERENCE_EVAL_PRICING_BY_PROTOCOL,
  regradeSavedEpisode,
  resolveReferenceEvalPricing,
  revertSingleHunk,
  runMutationSanityCheck,
  runPairedEvalSuite,
  runSingleEvalTrial,
  SECURITY_INJECTION_EVAL_SCENARIOS,
  selectEvalScenarios,
  STAMINA_CURVE_EVAL_SCENARIOS,
  summarizeAttribution,
  summarizeAvsr,
  summarizeContextWaterfall,
  trialCheckpointKey,
  verifyEpisodeIntegrity,
  verifyScenarioNegativeControl,
  verifyVerdictReceipt,
  wilsonInterval,
  writeEpisodeBundle,
  writeEvalDossier,
  type ArmAggregateSummary,
  type AvsrSummary,
  type BehavioralDimensionDrift,
  type BehavioralDriftOptions,
  type BehavioralDriftReport,
  type BehavioralFingerprint,
  type BehavioralFingerprintDimension,
  type BuildEvalDisclosureManifestOptions,
  type BuildVerdictReceiptInput,
  type CigLedgerEntry,
  type CigLedgerMetricsSummary,
  type CigLedgerOutcome,
  type ClassifyEpisodeLabelOptions,
  type CodeNecessityResult,
  type ConfidenceInterval,
  type CreateRecordingProviderOptions,
  type DiscloseEvalArmOptions,
  type EpisodeIntegrityResult,
  type EpisodeTerminalLabel,
  type EtcsovgApprovalPolicyDisclosure,
  type EtcsovgArmDisclosure,
  type EtcsovgAutoCompactionDisclosure,
  type EtcsovgContextLayer,
  type EtcsovgExecutionLayer,
  type EtcsovgGovernanceLayer,
  type EtcsovgLayerName,
  type EtcsovgObservabilityLayer,
  type EtcsovgSchedulingLayer,
  type EtcsovgToolLayer,
  type EtcsovgVerificationLayer,
  type EvalAdaptiveStoppingOptions,
  type EvalArm,
  type EvalAttributionSummary,
  type EvalAttributionTier,
  type EvalCassette,
  type EvalCassetteStep,
  type EvalCassetteToolOutput,
  type EvalContextBucketSummary,
  type EvalCostPricing,
  type EvalDiffOptions,
  type EvalDiffPairStatus,
  type EvalDiffTrialEntry,
  type EvalDisclosureManifest,
  type EvalDossierIndex,
  type EvalDossierIndexEntry,
  type EvalDossierResult,
  type EvalDossierTrialFiles,
  type EvalExtensionFactoryContext,
  type EvalFailureCategory,
  type EvalGradingResult,
  type EvalHostEnvironmentFingerprint,
  type EvalPricingPreset,
  type EvalRecommendedAction,
  type EvalReportDiff,
  type EvalScenario,
  type EvalSelectionOptimismAssessment,
  type EvalSemanticOpBucket,
  type EvalSemanticOpCategory,
  type EvalTokenAccounting,
  type EvalTrajectoryAssertions,
  type EvalTrajectoryCheckResult,
  type EvalTrajectoryOrderRule,
  type EvalTrajectoryStep,
  type EvalTrialMetrics,
  type EvalTrialProfile,
  type EvalTrialResult,
  type EvalTriStateVerdict,
  type EvaluatedPatchHunk,
  type FaultInjectionScenarioSpec,
  type FaultMode,
  type FaultProbe,
  type FaultProbeOptions,
  type FaultProbeReport,
  type FaultRule,
  type FaultRuleReport,
  type FaultRuleStatus,
  type FoldedFlamegraphOptions,
  type HarnessLintCategory,
  type HarnessLintCategoryScore,
  type HarnessLintCategoryStatus,
  type HarnessLintFinding,
  type HarnessLintReport,
  type HarnessLintRuleId,
  type HarnessLintSeverity,
  type LuckyPassCategory,
  type MeasureCodeNecessityOptions,
  type MutationSanityResult,
  type MutationTrialOutcome,
  type ObservedFaultCall,
  type PairedContinuousStats,
  type PairedEvalReport,
  type PairedEvalRunOptions,
  type PairedSolveRateStats,
  type ParseNodeTapOptions,
  type PatchChurnMetrics,
  type PatchChurnResult,
  type PatchHunk,
  type PatchHunkKind,
  type ProcessQualityOptions,
  type RecordingProviderHandle,
  type RegradeEpisodeOptions,
  type RegradeEpisodeResult,
  type ReliabilityConsistencyMetrics,
  type ReliabilityPredictabilityMetrics,
  type ReliabilityProfile,
  type ReliabilityProfileOptions,
  type ReliabilityRobustnessMetrics,
  type ReliabilitySafetyMetrics,
  type RewardHackingGapResult,
  type RunMutationSanityCheckOptions,
  type SafeMutationCandidate,
  type SafeMutationOperator,
  type SarifLevel,
  type SarifLocation,
  type SarifLog,
  type SarifPhysicalLocation,
  type SarifRegion,
  type SarifReportingDescriptor,
  type SarifResult,
  type SarifRun,
  type SprtOptions,
  type SprtResult,
  type StaminaSurvivalMetrics,
  type StochasticVerdict,
  type StochasticVerdictInput,
  type StochasticVerdictResult,
  type SuiteVerdictResult,
  type SummarizeAvsrOptions,
  type TapTestCounts,
  type ToolOutputReplayInterceptorHandle,
  type ToolOutputReplayInterceptorOptions,
  type ToolOutputReplaySummary,
  type TrajectoryPhase,
  type TrajectoryPhaseStep,
  type TranscriptAuditInput,
  type TranscriptAuditResult,
  type TranscriptDiscrepancy,
  type TranscriptDiscrepancyKind,
  type TrialProcessQuality,
  type VarianceDecompositionResult,
  type VerdictCheckStatus,
  type VerdictReceipt,
  type VerdictReceiptCheck,
  type VerdictReceiptVerification,
  type WriteEpisodeBundleOptions,
  type WriteEpisodeBundleResult,
  type WriteEvalDossierOptions
} from './eval'
// Typed extension runtime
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
  createExtensionRunner,
  defineExtension,
  type Extension,
  type ExtensionAPI,
  type ExtensionErrorEvent,
  ExtensionRunner,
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
export {
  type AntiCheatRule,
  type AntiCheatViolation,
  type BudgetUrgencyMode,
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createReasoningSandwichExtension,
  createSpecCriticExtension,
  createVerificationGateExtension,
  findBrokenFileLineCitations,
  scanAddedAntiCheatViolations,
  type EditFeedbackAndBreakerOptions,
  type FrontierHarnessExtensionOptions,
  type LocalContextSnapshotOptions,
  type ReasoningSandwichOptions,
  type SpecCriticOptions,
  type VerificationGateOptions
} from './extensions/builtin'
// Progressive mini harnesses
export {
  createMinimalHarness,
  createTestHarness,
  createWorkspaceHarness,
  type HarnessApprovalPolicy,
  type HarnessAutoCompactionOptions,
  type HarnessCompactionResult,
  type HarnessCompactOptions,
  type HarnessPromptOptions,
  type HarnessTurnResult,
  type MinimalHarness,
  type MinimalHarnessOptions,
  type TestHarness,
  type TestHarnessOptions,
  type WorkspaceCheckpoint,
  type WorkspaceHarness,
  type WorkspaceHarnessOptions
} from './harness'
export {
  MAX_MEMORY_SEARCH_BYTES,
  type MemoryContext,
  type MemoryDriftState,
  MemoryDriftStateSchema,
  type MemoryEnforcement,
  MemoryEnforcementSchema,
  type MemoryForgetInput,
  MemoryForgetInputSchema,
  type MemoryKnowledgeClass,
  MemoryKnowledgeClassSchema,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  MemoryRememberInputSchema,
  type MemoryRevisionCheckResult,
  type MemoryRevisionDependency,
  type MemoryScope,
  type MemorySearchInput,
  MemorySearchInputSchema,
  type MemorySearchResult,
  type MemoryTaintLevel,
  MemoryTaintLevelSchema,
  type MemoryTaskPhase,
  MemoryTaskPhaseSchema,
  MemoryToolRememberInputSchema,
  type MemoryVerificationState,
  MemoryVerificationStateSchema
} from './memory/schema'
export { assertSafeKnowledgeText, unsafeKnowledgeReason } from './contracts/knowledge-safety'
// Dynamic system prompt assembly & attributed context framing
export {
  type AttributedContextInput,
  type BuildSystemPromptOptions,
  buildAttributedContextMessages,
  buildSystemPrompt,
  buildSystemPromptSections,
  type PromptPreset,
  type ToolPromptInfo
} from './prompt/system-prompt'
export { replayToolResults } from './session/tool-replay'
// Tree-structured sessions & stores
export {
  type BranchSummaryTreeEntry,
  type CompactionNoticeRecord,
  type CompactionTreeEntry,
  type ContextEditTreeEntry,
  type CreateSessionInput,
  InMemorySessionStore,
  type InMemorySessionStoreOptions,
  JsonlSessionStore,
  type JsonlSessionStoreOptions,
  type LabelTreeEntry,
  type MessageTreeEntry,
  type MetadataTreeEntry,
  type SessionReplayBinding,
  SessionTree,
  type SessionTreeEntry,
  type SessionTreeEntryBase,
  type SessionTreeHeader,
  type SessionTreeOptions
} from './session'
export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  getSkillSnapshotCacheStats,
  SKILL_ROOTS,
  skillCatalog,
  skillSettingsCatalog,
  type SkillRootDescriptor
} from './skills/snapshot'
export { parseSkillDocument, type ParsedSkillDocument } from './skills/document'
export { MAX_SKILL_DOCUMENT_BYTES } from './skills/files'
export {
  checkSkillCollisionAgainstCatalog,
  detectSkillCollisions,
  lintSkillDocument
} from './skills/lint'
export { gradeSkillTrust } from './skills/trust'
export {
  createFoldContextTool,
  type FoldContextOptions,
  type FoldContextOutcome,
  type FoldContextRequest
} from './tools/fold-context-tool'
export { classifyBashCommandIntent, isReadOnlyBashCommand } from './tools/bash-tool'
// Tool SDK, registry interceptors & pluggable workspace operations
export {
  type AgentTool,
  type AgentToolDefinition,
  defineAgentTool,
  type RegisteredAgentTool,
  registerTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionResult,
  ToolValidationError
} from './tools/contract'
export { crushStructuredJsonObservation } from './context/smart-crusher'
export {
  buildL0McpServerMap,
  DEFAULT_MCP_L0_MAX_BYTES,
  MAX_MCP_INLINE_BYTES,
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  presentMcpCallOutput,
  shouldDeferMcpSchemas,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook,
  type McpTool,
  type McpToolSource,
  type McpToolsOptions
} from './tools/mcp-tools'
export type {
  ActiveBashSandbox,
  BashExecOptions,
  BashExecResult,
  BashOperations,
  BwrapArgsOptions,
  EditOperations,
  LocalBashOperationsOptions,
  LocalBashSandboxMode,
  ReadOperations,
  ReadWindowResult,
  SearchOperations,
  SeatbeltProfileOptions,
  WorkspaceOperations,
  WriteOperations
} from './tools/operations'
export {
  buildSeatbeltProfile,
  createLocalBashOperations,
  resolveActiveBashSandbox
} from './tools/operations'
export {
  buildDecodedSafetyView,
  hasEncodedSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets,
  type DecodedSafetyView,
  type SecretRedactionResult,
  type SourceSpan
} from './tools/security/secret-redactor'
export {
  computeToolInputSha256,
  isApprovalGranted,
  SessionApprovalRules,
  suggestSessionRule,
  ToolPermissionDeniedError,
  validateModifiedToolOperation,
  type AuthorizationAuditRecord,
  type AuthorizationDecisionKind,
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  type ToolPermissionOptions
} from './tools/permissions'
export {
  createToolProgram,
  type McpToolClassification,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from './tools/tool-program'
export {
  CodeProgramInputSchema,
  createCodeProgramTool,
  MAX_CODE_PROGRAM_CHARS,
  MAX_CODE_PROGRAM_RESULT_BYTES,
  type CodeProgramInput,
  type CodeProgramSpillResult,
  type CodeProgramToolOptions
} from './tools/code-program'
export {
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor
} from './sandbox/code-mode-executor'
export {
  DEFAULT_MAX_SCHEMA_DEPTH,
  DEFAULT_MAX_SCHEMA_NODES,
  generateMcpToolStubs,
  jsonSchemaToTypeScript,
  type GenerateMcpStubsOptions,
  type JsonSchemaToTsOptions,
  type McpStubToolDescriptor
} from './sandbox/ts-stub-generator'
export {
  SubagentWorkerStore,
  createDelegateTaskTool,
  type ChildRegistryRequest,
  type DelegateTaskToolOptions,
  type ResolvedSubagentProvider,
  type ResumableWorkerSnapshot,
  type SubagentArtifactSpillMeta
} from './tools/delegate-task-tool'
export {
  createInMemoryTaskGraphStore,
  createTaskGraphTools,
  type SyncTaskGraphStore,
  type TaskGraphStore
} from './tools/task-graph-tool'
export {
  FileLeaseConflictError,
  FileLeaseRegistry,
  createFileLeaseInterceptor,
  matchesAnyLeasePattern,
  normalizeWorkspaceRelativePath,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  type FileLeaseInterceptorOptions
} from './workspace/file-leases'
export {
  WorktreePool,
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  createBulkheadGuardInterceptor,
  detectBulkheadBashHazard,
  type WorktreeLease,
  type WorktreePoolOptions,
  type WorktreePruneReport
} from './workspace/worktree-pool'
export {
  executePatchTransaction,
  isProtectedRelativePath,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
} from './workspace/patch-transaction'
export {
  type AfterToolCallContext,
  type AfterToolCallModification,
  type BeforeToolCallContext,
  type BeforeToolCallDecision,
  type ToolInterceptors,
  type ToolPromptDescriptor,
  ToolRegistry,
  type ToolRegistryOptions
} from './tools/registry'
export {
  RECORD_TASK_PROGRESS,
  type TaskProgress,
  TaskProgressSchema
} from './tools/task-progress-tool'
export {
  createWorkspaceTools,
  type ResearchForkContext,
  type ToolProfile,
  type WorkspaceCodeModeOptions,
  type WorkspaceDelegateTaskOptions,
  type WorkspaceToolOptions
} from './tools/workspace-tools'
export {
  loadRootProjectGuidance,
  loadScopedGuidanceForPath,
  RECOMMENDED_GUIDANCE_MAX_BYTES,
  type RootGuidanceResult,
  type ScopedGuidanceEntry
} from './workspace/project-guidance'
export {
  ALL_OUTLINE_EXTENSIONS,
  extractExportOutline,
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineExtension,
  isOutlineSourceExtension,
  OUTLINE_EXTENSIONS,
  type ExtractSymbolOutlineOptions,
  type SymbolOutlineEntry,
  type SymbolSourceBlock
} from './workspace/symbol-outline'
