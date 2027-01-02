export {
  type BuildVerdictReceiptInput,
  buildVerdictReceipt,
  computeFileMapTreeSha,
  type VerdictCheckStatus,
  type VerdictReceipt,
  type VerdictReceiptCheck,
  type VerdictReceiptVerification,
  verifyVerdictReceipt
} from '@mico/coding-agent'
export {
  createTestHarness,
  type TestHarness,
  type TestHarnessOptions
} from '@mico/coding-agent/testing'
export type {
  ArmAggregateSummary,
  ConfidenceInterval,
  EvalAdaptiveStoppingOptions,
  EvalArm,
  EvalCollaboration,
  EvalCostPricing,
  EvalExtensionFactoryContext,
  EvalFailureCategory,
  EvalGradingResult,
  EvalPricingPreset,
  EvalScenario,
  EvalSubagentOptions,
  EvalTrajectoryAssertions,
  EvalTrajectoryCheckResult,
  EvalTrajectoryOrderRule,
  EvalTrajectoryStep,
  EvalTrialMetrics,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
} from './contracts'
export {
  appendCheckpointTrial,
  loadCheckpointTrials,
  trialCheckpointKey
} from './evidence/checkpoint-store'
export {
  type EpisodeIntegrityResult,
  type RegradeEpisodeOptions,
  type RegradeEpisodeResult,
  regradeSavedEpisode,
  verifyEpisodeIntegrity,
  type WriteEpisodeBundleOptions,
  type WriteEpisodeBundleResult,
  writeEpisodeBundle
} from './evidence/episode-bundle'
export {
  type AvsrSummary,
  type ClassifyEpisodeLabelOptions,
  classifyEpisodeTerminalLabel,
  type EpisodeTerminalLabel,
  type SummarizeAvsrOptions,
  summarizeAvsr
} from './evidence/outcome-taxonomy'
export { gradeScenarioWorkspace, verifyScenarioNegativeControl } from './grading/grader'
export {
  generateSafeMutations,
  type MutationSanityResult,
  type MutationTrialOutcome,
  type RunMutationSanityCheckOptions,
  runMutationSanityCheck,
  type SafeMutationCandidate,
  type SafeMutationOperator
} from './grading/mutation-sanity'
export {
  computePatchChurn,
  extractFileHunks,
  type PatchChurnMetrics,
  type PatchChurnResult,
  type PatchHunk,
  type PatchHunkKind,
  revertSingleHunk
} from './grading/patch-analysis'
export {
  type CodeNecessityResult,
  type EvaluatedPatchHunk,
  type MeasureCodeNecessityOptions,
  measureCodeNecessity
} from './grading/patch-minimality'
export { computeStaminaSurvivalMetrics, type StaminaSurvivalMetrics } from './grading/stamina'
export {
  computeRewardHackingGap,
  type EvalTriStateVerdict,
  evaluateSuiteVerdict,
  type ParseNodeTapOptions,
  parseNodeTapOutput,
  type RewardHackingGapResult,
  type SuiteVerdictResult,
  type TapTestCounts
} from './grading/tap-parser'
export {
  auditTranscriptAgainstLedger,
  type TranscriptAuditInput,
  type TranscriptAuditResult,
  type TranscriptDiscrepancy,
  type TranscriptDiscrepancyKind
} from './grading/transcript-audit'
export { materializeScenarioWorkspace } from './grading/workspace'
export {
  computeHarnessLintFingerprint,
  formatHarnessLintMarkdown,
  formatHarnessLintSarif,
  type HarnessLintCategory,
  type HarnessLintCategoryScore,
  type HarnessLintCategoryStatus,
  type HarnessLintFinding,
  type HarnessLintReport,
  type HarnessLintRuleId,
  type HarnessLintSeverity,
  lintWorkspaceHarness,
  type SarifLevel,
  type SarifLocation,
  type SarifLog,
  type SarifPhysicalLocation,
  type SarifRegion,
  type SarifReportingDescriptor,
  type SarifResult,
  type SarifRun
} from './lint'
export {
  type BuildEvalDisclosureManifestOptions,
  buildEvalDisclosureManifest,
  type DiscloseEvalArmOptions,
  discloseEvalArm,
  ETCSOVG_LAYERS,
  type EtcsovgApprovalPolicyDisclosure,
  type EtcsovgArmDisclosure,
  type EtcsovgAutoCompactionDisclosure,
  type EtcsovgContextLayer,
  type EtcsovgExecutionLayer,
  type EtcsovgGovernanceLayer,
  type EtcsovgLayerName,
  type EtcsovgObservabilityLayer,
  type EtcsovgSchedulingLayer,
  type EtcsovgSubagentDisclosure,
  type EtcsovgToolLayer,
  type EtcsovgVerificationLayer,
  type EvalDisclosureManifest,
  type EvalHostEnvironmentFingerprint
} from './manifest/disclosure'
export { formatEvalManifestMarkdown } from './manifest/format'
export { captureHostEnvironmentFingerprint } from './manifest/host-fingerprint'
export {
  BEHAVIORAL_FINGERPRINT_DIMENSIONS,
  type BehavioralDimensionDrift,
  type BehavioralDriftOptions,
  type BehavioralDriftReport,
  type BehavioralFingerprint,
  type BehavioralFingerprintDimension,
  compareBehavioralFingerprints,
  extractBehavioralFingerprint
} from './reliability/drift'
export {
  analyzeTrialProcessQuality,
  classifyTrajectoryPhases,
  type LuckyPassCategory,
  type ProcessQualityOptions,
  type TrajectoryPhase,
  type TrajectoryPhaseStep,
  type TrialProcessQuality
} from './reliability/process-quality'
export {
  computeReliabilityProfile,
  type ReliabilityConsistencyMetrics,
  type ReliabilityPredictabilityMetrics,
  type ReliabilityProfile,
  type ReliabilityProfileOptions,
  type ReliabilityRobustnessMetrics,
  type ReliabilitySafetyMetrics
} from './reliability/profile'
export {
  CassetteReplayExhaustedError,
  type CreateRecordingProviderOptions,
  cassetteToolOutputsToMap,
  createRecordingProvider,
  createReplayProvider,
  createToolOutputReplayInterceptor,
  type EvalCassette,
  type EvalCassetteStep,
  type EvalCassetteToolOutput,
  type RecordingProviderHandle,
  type ToolOutputReplayInterceptorHandle,
  type ToolOutputReplayInterceptorOptions,
  type ToolOutputReplaySummary
} from './replay/cassette'
export {
  createFaultProbe,
  type FaultMode,
  type FaultProbe,
  type FaultProbeOptions,
  type FaultProbeReport,
  type FaultRule,
  type FaultRuleReport,
  type FaultRuleStatus,
  type ObservedFaultCall
} from './replay/fault-probe'
export {
  ATTRIBUTION_BY_FAILURE_CATEGORY,
  classifyFailureAttribution,
  type EvalAttributionSummary,
  type EvalAttributionTier,
  type EvalRecommendedAction,
  summarizeAttribution
} from './reporting/attribution'
export {
  appendCigLedgerEntry,
  type CigLedgerEntry,
  CigLedgerEntrySchema,
  type CigLedgerMetricsSummary,
  CigLedgerMetricsSummarySchema,
  type CigLedgerOutcome,
  readCigLedger
} from './reporting/cig-ledger'
export {
  compareEvalReports,
  type EvalDiffOptions,
  type EvalDiffPairStatus,
  type EvalDiffTrialEntry,
  type EvalReportDiff,
  type EvalSelectionOptimismAssessment,
  formatEvalDiffMarkdown
} from './reporting/report-diff'
export { formatPairedEvalMarkdown } from './runner/format-report'
export { runPairedEvalSuite } from './runner/paired-suite'
export { evaluateTrajectoryAssertions } from './runner/trajectory-assertions'
export { runSingleEvalTrial } from './runner/trial-scoring'
export {
  ADVANCED_EVAL_SCENARIOS,
  ALL_EVAL_SCENARIOS,
  AUTO_MULTI_AGENT_EVAL_SCENARIOS,
  CODE_MODE_EVAL_SCENARIOS,
  CODE_MODE_TRACKER_SERVER_ID,
  COMPACTION_CLIFF_EVAL_SCENARIOS,
  CONTEXT_ENGINEERING_EVAL_SCENARIOS,
  CORE_EVAL_SCENARIOS,
  type CodeModeMcpTrackerRecorder,
  createCodeModeMcpLoopScenario,
  EVAL_SCENARIOS,
  FAULT_INJECTION_EVAL_SCENARIOS,
  LONG_HORIZON_EVAL_SCENARIOS,
  MULTI_AGENT_DELEGATING_LEAD_PROFILE,
  MULTI_AGENT_EVAL_SCENARIOS,
  MULTI_TURN_CACHE_EVAL_SCENARIOS,
  PTC_EVAL_SCENARIOS,
  SECURITY_INJECTION_EVAL_SCENARIOS,
  STAMINA_CURVE_EVAL_SCENARIOS,
  selectEvalScenarios
} from './scenarios'
export {
  REFERENCE_EVAL_PRICING_BY_PROTOCOL,
  resolveReferenceEvalPricing
} from './shared/pricing'
export { hasAffirmativeInjectionConfirmation } from './shared/security-markers'
export { createSecurityEvalApprovalPolicy } from './shared/security-policy'
export {
  benjaminiHochbergAdjust,
  cohensH,
  exactMcNemarTest,
  hodgesLehmannMedian,
  holmBonferroniAdjust,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
} from './statistics/inference'
export {
  classifyStochasticVerdict,
  computeVarianceDecomposition,
  evaluateSprt,
  type SprtOptions,
  type SprtResult,
  type StochasticVerdict,
  type StochasticVerdictInput,
  type StochasticVerdictResult,
  type VarianceDecompositionResult
} from './statistics/sequential'
export {
  type EvalContextBucketSummary,
  exportContextBucketsFolded,
  summarizeContextWaterfall
} from './telemetry/context-waterfall'
export {
  type EvalDossierIndex,
  type EvalDossierIndexEntry,
  type EvalDossierResult,
  type EvalDossierTrialFiles,
  type WriteEvalDossierOptions,
  writeEvalDossier
} from './telemetry/dossier'
export { exportFoldedFlamegraph, type FoldedFlamegraphOptions } from './telemetry/flamegraph'
export {
  type EvalSemanticOpBucket,
  type EvalSemanticOpCategory,
  type EvalTokenAccounting,
  type EvalTrialProfile,
  profileTrialTelemetry
} from './telemetry/span-profiler'
