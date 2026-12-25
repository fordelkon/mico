import * as z from 'zod'
import { ThinkingSelectionSchema } from './chat'
import { ContextMeasurementSchema, ContextTokenBreakdownSchema } from './context-measurement'
import { SessionIdSchema } from './session'

const ContextProjectionRingSchema = z.enum([
  'ring1_system',
  'ring1_static',
  'quarantine',
  'extension',
  'checkpoint',
  'history',
  'dynamic',
  'tail'
])

const ContextProjectionSourceKindSchema = z.enum([
  'system_prompt',
  'root_guidance',
  'mcp_server_map',
  'project_references',
  'skill_catalog',
  'session_constraints',
  'workspace_snapshot',
  'extension_context',
  'compaction_checkpoint',
  'user_message',
  'explicit_skill',
  'assistant_message',
  'tool_result',
  'skill_suggestions',
  'task_handoff',
  'recalled_memory',
  'runtime_warning',
  'scoped_guidance',
  'steering',
  'continuation_prompt',
  'tool_failure_warning',
  'verification_gate',
  'spec_critic',
  'output_recovery',
  'runtime_meter',
  'folded_span'
])

const ContextProjectionTransformKindSchema = z.enum([
  'ingest_cap',
  'duplicate_collapse',
  'idle_ttl_sweep',
  'sawtooth_phase1',
  'sawtooth_phase2',
  'smart_crusher',
  'log_crusher',
  'head_tail_slice',
  'page_preview',
  'search_preview',
  'research_preview',
  'stage3_snip',
  'stage4_fold',
  'write_archived',
  'anchor_stripped'
])

const ContextProjectionCacheStatusSchema = z.enum([
  'cached_prefix',
  'appended_tail',
  'diverged',
  'cold'
])

const ContextProjectionDiffStatusSchema = z.enum(['unchanged', 'added', 'modified', 'compressed'])

const ContextProjectionBucketSchema = z.enum([
  'systemAndTools',
  'workspaceGuidance',
  'skillsAndMcpCatalog',
  'recalledMemory',
  'compactionCheckpoint',
  'conversationText',
  'toolObservations',
  'reasoning'
])

const ContextProjectionPromptSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  tokens: z.number().int().nonnegative()
})

const ContextProjectionMemorySlotEntrySchema = z.object({
  slot: z.enum(['pinned_guardrails', 'preferences', 'topics', 'other']),
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative()
})

const ContextProjectionMemoryDriftCountsSchema = z.object({
  fresh: z.number().int().nonnegative(),
  moved: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  unresolved: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  unverified: z.number().int().nonnegative()
})

const ContextProjectionMemorySlotsSchema = z.object({
  totalRecords: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  slots: z.array(ContextProjectionMemorySlotEntrySchema),
  drift: ContextProjectionMemoryDriftCountsSchema,
  unavailable: z.boolean().optional()
})

const ContextProjectionCheckpointSectionsSchema = z.object({
  pinnedConstraints: z.number().int().nonnegative(),
  readFiles: z.number().int().nonnegative(),
  modifiedFiles: z.number().int().nonnegative(),
  verifiedDeadEnds: z.number().int().nonnegative(),
  evictionLandmarks: z.number().int().nonnegative(),
  retainedHandles: z.number().int().nonnegative().optional()
})

const ContextProjectionPartSchema = z.object({
  type: z.enum(['text', 'reasoning', 'tool-call', 'tool-result']),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  text: z.string(),
  truncated: z.boolean().optional(),
  rawBytes: z.number().int().nonnegative(),
  projectedBytes: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  calibratedTokens: z.number().int().nonnegative().optional(),
  originalTokens: z.number().int().nonnegative().optional(),
  transforms: z.array(ContextProjectionTransformKindSchema),
  artifactHandle: z.string().optional(),
  foldSpanKey: z.string().optional(),
  redactedSecretsCount: z.number().int().nonnegative().optional(),
  latchedFromPriorStep: z.boolean().optional(),
  observationAgeSteps: z.number().int().nonnegative().optional(),
  inHotWindow: z.boolean().optional(),
  crusherDetail: z.string().optional(),
  hasMemoryHints: z.boolean().optional()
})

const ContextProjectionBlockSchema = z.object({
  index: z.number().int().nonnegative(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  ring: ContextProjectionRingSchema,
  source: ContextProjectionSourceKindSchema,
  bucket: ContextProjectionBucketSchema,
  label: z.string(),
  detail: z.string().optional(),
  estimatedTokens: z.number().int().nonnegative(),
  calibratedTokens: z.number().int().nonnegative().optional(),
  rawBytes: z.number().int().nonnegative(),
  projectedBytes: z.number().int().nonnegative(),
  cacheStable: z.boolean().optional(),
  cacheStatus: ContextProjectionCacheStatusSchema.optional(),
  blockDigest: z.string().optional(),
  diffStatus: ContextProjectionDiffStatusSchema.optional(),
  anchorStripped: z.boolean().optional(),
  transforms: z.array(ContextProjectionTransformKindSchema),
  sections: z.array(ContextProjectionPromptSectionSchema).optional(),
  memorySlots: ContextProjectionMemorySlotsSchema.optional(),
  checkpointSections: ContextProjectionCheckpointSectionsSchema.optional(),
  parts: z.array(ContextProjectionPartSchema)
})

const ContextProjectionDecisionSourceSchema = z.enum([
  'root_guidance',
  'mcp_server_map',
  'project_references',
  'skill_catalog',
  'session_constraints',
  'recalled_memory',
  'task_handoff',
  'skill_suggestions',
  'scoped_guidance',
  'verify_nudge',
  'runtime_meter'
])

const ContextProjectionDecisionStatusSchema = z.enum([
  'admitted',
  'skipped_budget',
  'skipped_policy',
  'empty'
])

const ContextProjectionOptionalDecisionSchema = z.object({
  source: ContextProjectionDecisionSourceSchema,
  label: z.string(),
  status: ContextProjectionDecisionStatusSchema,
  tokens: z.number().int().nonnegative(),
  reason: z.string().optional()
})

const ContextProjectionToolSchema = z.object({
  name: z.string(),
  tokens: z.number().int().nonnegative(),
  descriptionPreview: z.string().optional()
})

const ContextProjectionStepDiffSchema = z.object({
  previousStepIndex: z.number().int().positive(),
  addedBlocks: z.number().int().nonnegative(),
  modifiedBlocks: z.number().int().nonnegative(),
  unchangedPrefixBlocks: z.number().int().nonnegative(),
  tokenDelta: z.number().int(),
  divergenceReason: z.string().optional()
})

const ContextProjectionCompactionDecisionSchema = z.object({
  outcome: z.enum([
    'not_needed',
    'compacted',
    'skipped_roi',
    'skipped_tail_of_run',
    'skipped_circuit_open',
    'skipped_no_source',
    'failed',
    'cancelled'
  ]),
  effectiveTokens: z.number().int().nonnegative(),
  thresholdTokens: z.number().int().nonnegative().nullable(),
  cacheWriteReadRatio: z.number().positive().finite().optional(),
  rebuildCostTokens: z.number().nonnegative().optional(),
  projectedSavingsTokens: z.number().nonnegative().optional(),
  remainingSteps: z.number().int().nonnegative().optional(),
  reason: z.string().optional()
})

const ContextProjectionFoldableSpanSchema = z.object({
  spanKey: z.string(),
  label: z.string(),
  toolCount: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative()
})

const ContextProjectionSessionTaintSchema = z.object({
  privateDataRead: z.boolean(),
  untrustedExternalIngested: z.boolean()
})

const ContextProjectionPlanFenceSchema = z.object({
  goal: z.string().optional(),
  nextCount: z.number().int().nonnegative(),
  blockerCount: z.number().int().nonnegative(),
  staleFiles: z.array(z.string()),
  staleMemories: z.array(z.string())
})

const ContextProjectionYoungDalySchema = z.object({
  stepsSinceLastVerify: z.number().int().nonnegative(),
  recommendedInterval: z.number().positive().finite().nullable(),
  unverifiedModifiedFiles: z.number().int().nonnegative()
})

const ContextProjectionPipelineSummarySchema = z.object({
  promptPreset: z.enum(['minimal', 'frontier', 'standard']),
  taskPhase: z.enum(['focused_execution', 'verification', 'planning_or_qa']),
  cacheRetention: z.enum(['none', 'short', 'long']),
  toolChoice: z.enum(['auto', 'none']),
  toolsAllowed: z.boolean(),
  toolsPinnedForCache: z.boolean(),
  toolCount: z.number().int().nonnegative(),
  thinkingEffort: ThinkingSelectionSchema,
  thinkingEffortOriginal: ThinkingSelectionSchema.optional(),
  thinkingEffortOverrideReason: z.string().optional(),
  activeExtensions: z.array(z.string()).optional(),
  idleTtlExpired: z.boolean(),
  idleElapsedMs: z.number().int().nonnegative().optional(),
  cacheTtlMs: z.number().int().nonnegative().optional(),
  midTurnSnipEnabled: z.boolean(),
  snippedCount: z.number().int().nonnegative(),
  newlySnippedCount: z.number().int().nonnegative().optional(),
  foldedCount: z.number().int().nonnegative(),
  newlyFoldedCount: z.number().int().nonnegative().optional(),
  shortenedToolResults: z.number().int().nonnegative(),
  archivedToolInputs: z.number().int().nonnegative(),
  reclaimedObservationTokens: z.number().int().nonnegative(),
  calibrationFactor: z.number().positive().finite(),
  calibrationSamples: z.number().int().nonnegative(),
  firstDivergenceIndex: z.number().int().nonnegative().nullable(),
  toolsDigestChanged: z.boolean(),
  prefixCacheStableBlocks: z.number().int().nonnegative(),
  budgetExceeded: z.boolean().optional(),
  wireProtocol: z.string().optional(),
  wireNotes: z.array(z.string()).optional(),
  anthropicCacheBreakpointIndices: z.array(z.number().int().nonnegative()).optional(),
  responsesPreviousResponseId: z.string().nullable().optional(),
  responsesDeltaStartIndex: z.number().int().nonnegative().optional(),
  totalRedactedSecrets: z.number().int().nonnegative().optional(),
  stepDiff: ContextProjectionStepDiffSchema.optional(),
  compactionDecision: ContextProjectionCompactionDecisionSchema.optional(),
  foldableSpans: z.array(ContextProjectionFoldableSpanSchema).optional(),
  sessionTaint: ContextProjectionSessionTaintSchema.optional(),
  planFence: ContextProjectionPlanFenceSchema.optional(),
  youngDaly: ContextProjectionYoungDalySchema.optional()
})

const ContextProjectionReportedUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheWriteTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable()
})

const ContextProjectionSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1).optional(),
  turnOrdinal: z.number().int().positive().optional(),
  attempt: z.number().int().positive().optional(),
  stepIndex: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  modelId: z.string().optional(),
  providerId: z.string().optional(),
  userPromptPreview: z.string(),
  measurement: ContextMeasurementSchema,
  pipeline: ContextProjectionPipelineSummarySchema,
  decisions: z.array(ContextProjectionOptionalDecisionSchema),
  tools: z.array(ContextProjectionToolSchema),
  blocks: z.array(ContextProjectionBlockSchema),
  reportedUsage: ContextProjectionReportedUsageSchema.optional()
})

const ContextProjectionStepSummarySchema = z.object({
  runId: z.string().min(1),
  turnOrdinal: z.number().int().positive(),
  attempt: z.number().int().positive(),
  stepIndex: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  runStatus: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  userPromptPreview: z.string(),
  modelId: z.string(),
  providerId: z.string(),
  estimatedInputTokens: z.number().int().nonnegative().nullable(),
  applicationInputBudgetTokens: z.number().int().positive().nullable(),
  contextWindow: z.number().int().min(2).nullable(),
  maxTokens: z.number().int().positive().nullable(),
  breakdown: ContextTokenBreakdownSchema.nullable(),
  blockCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  shortenedToolResults: z.number().int().nonnegative(),
  archivedToolInputs: z.number().int().nonnegative(),
  snippedCount: z.number().int().nonnegative(),
  foldedCount: z.number().int().nonnegative(),
  reclaimedObservationTokens: z.number().int().nonnegative(),
  cacheStableBlocks: z.number().int().nonnegative(),
  firstDivergenceIndex: z.number().int().nonnegative().nullable(),
  hasRuntimeMeter: z.boolean(),
  reportedInputTokens: z.number().int().nonnegative().nullable(),
  reportedOutputTokens: z.number().int().nonnegative().nullable(),
  reportedCachedInputTokens: z.number().int().nonnegative().nullable(),
  reportedCacheWriteTokens: z.number().int().nonnegative().nullable(),
  reportedReasoningTokens: z.number().int().nonnegative().nullable(),
  reportedTotalTokens: z.number().int().nonnegative().nullable(),
  toolCallCount: z.number().int().nonnegative(),
  hasDetail: z.boolean(),
  thinkingEffort: ThinkingSelectionSchema.optional(),
  taskPhase: z.enum(['focused_execution', 'verification', 'planning_or_qa']).optional(),
  wireProtocol: z.string().optional(),
  calibrationFactor: z.number().positive().finite().optional(),
  idleTtlExpired: z.boolean().optional(),
  toolsDigestChanged: z.boolean().optional(),
  budgetExceeded: z.boolean().optional()
})

const ContextProjectionDetailRequestSchema = z.object({
  sessionId: SessionIdSchema,
  runId: z.string().trim().min(1),
  stepIndex: z.number().int().min(1)
})

const ContextProjectionArtifactRequestSchema = z.object({
  sessionId: SessionIdSchema,
  handle: z.string().trim().min(1)
})

const ContextProjectionArtifactPreviewSchema = z.object({
  handle: z.string(),
  text: z.string(),
  rawBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  redactedSecretsCount: z.number().int().nonnegative()
})

const ContextProjectionAuxiliaryStepSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1).nullable(),
  sourceKind: z.enum(['subagent_step', 'critic_step', 'compaction_step', 'classifier_step']),
  role: z.string().nullable(),
  modelId: z.string().nullable(),
  providerId: z.string().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheWriteTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative()
})

type ContextProjectionRing = z.infer<typeof ContextProjectionRingSchema>
type ContextProjectionSourceKind = z.infer<typeof ContextProjectionSourceKindSchema>
type ContextProjectionTransformKind = z.infer<typeof ContextProjectionTransformKindSchema>
type ContextProjectionCacheStatus = z.infer<typeof ContextProjectionCacheStatusSchema>
type ContextProjectionDiffStatus = z.infer<typeof ContextProjectionDiffStatusSchema>
type ContextProjectionBucket = z.infer<typeof ContextProjectionBucketSchema>
type ContextProjectionPromptSection = z.infer<typeof ContextProjectionPromptSectionSchema>
type ContextProjectionMemorySlotEntry = z.infer<typeof ContextProjectionMemorySlotEntrySchema>
type ContextProjectionMemoryDriftCounts = z.infer<typeof ContextProjectionMemoryDriftCountsSchema>
type ContextProjectionMemorySlots = z.infer<typeof ContextProjectionMemorySlotsSchema>
type ContextProjectionCheckpointSections = z.infer<typeof ContextProjectionCheckpointSectionsSchema>
type ContextProjectionPart = z.infer<typeof ContextProjectionPartSchema>
type ContextProjectionBlock = z.infer<typeof ContextProjectionBlockSchema>
type ContextProjectionDecisionSource = z.infer<typeof ContextProjectionDecisionSourceSchema>
type ContextProjectionDecisionStatus = z.infer<typeof ContextProjectionDecisionStatusSchema>
type ContextProjectionOptionalDecision = z.infer<typeof ContextProjectionOptionalDecisionSchema>
type ContextProjectionTool = z.infer<typeof ContextProjectionToolSchema>
type ContextProjectionStepDiff = z.infer<typeof ContextProjectionStepDiffSchema>
type ContextProjectionCompactionDecision = z.infer<typeof ContextProjectionCompactionDecisionSchema>
type ContextProjectionFoldableSpan = z.infer<typeof ContextProjectionFoldableSpanSchema>
type ContextProjectionSessionTaint = z.infer<typeof ContextProjectionSessionTaintSchema>
type ContextProjectionPlanFence = z.infer<typeof ContextProjectionPlanFenceSchema>
type ContextProjectionYoungDaly = z.infer<typeof ContextProjectionYoungDalySchema>
type ContextProjectionPipelineSummary = z.infer<typeof ContextProjectionPipelineSummarySchema>
type ContextProjectionReportedUsage = z.infer<typeof ContextProjectionReportedUsageSchema>
type ContextProjectionSnapshot = z.infer<typeof ContextProjectionSnapshotSchema>
type ContextProjectionStepSummary = z.infer<typeof ContextProjectionStepSummarySchema>
type ContextProjectionDetailRequest = z.infer<typeof ContextProjectionDetailRequestSchema>
type ContextProjectionArtifactRequest = z.infer<typeof ContextProjectionArtifactRequestSchema>
type ContextProjectionArtifactPreview = z.infer<typeof ContextProjectionArtifactPreviewSchema>
type ContextProjectionAuxiliaryStep = z.infer<typeof ContextProjectionAuxiliaryStepSchema>

export {
  ContextProjectionArtifactPreviewSchema,
  ContextProjectionArtifactRequestSchema,
  ContextProjectionAuxiliaryStepSchema,
  ContextProjectionBlockSchema,
  ContextProjectionBucketSchema,
  ContextProjectionCacheStatusSchema,
  ContextProjectionCheckpointSectionsSchema,
  ContextProjectionCompactionDecisionSchema,
  ContextProjectionDecisionSourceSchema,
  ContextProjectionDecisionStatusSchema,
  ContextProjectionDetailRequestSchema,
  ContextProjectionDiffStatusSchema,
  ContextProjectionFoldableSpanSchema,
  ContextProjectionMemoryDriftCountsSchema,
  ContextProjectionMemorySlotEntrySchema,
  ContextProjectionMemorySlotsSchema,
  ContextProjectionOptionalDecisionSchema,
  ContextProjectionPartSchema,
  ContextProjectionPipelineSummarySchema,
  ContextProjectionPlanFenceSchema,
  ContextProjectionPromptSectionSchema,
  ContextProjectionReportedUsageSchema,
  ContextProjectionRingSchema,
  ContextProjectionSessionTaintSchema,
  ContextProjectionSnapshotSchema,
  ContextProjectionSourceKindSchema,
  ContextProjectionStepDiffSchema,
  ContextProjectionStepSummarySchema,
  ContextProjectionToolSchema,
  ContextProjectionTransformKindSchema,
  ContextProjectionYoungDalySchema
}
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
}
