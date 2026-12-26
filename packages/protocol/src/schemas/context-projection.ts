import * as z from 'zod'
import {
  CONTEXT_PROJECTION_AUXILIARY_SOURCE_KINDS,
  CONTEXT_PROJECTION_BLOCK_ROLES,
  CONTEXT_PROJECTION_BUCKETS,
  CONTEXT_PROJECTION_CACHE_RETENTIONS,
  CONTEXT_PROJECTION_CACHE_STATUSES,
  CONTEXT_PROJECTION_COMPACTION_OUTCOMES,
  CONTEXT_PROJECTION_DECISION_SOURCES,
  CONTEXT_PROJECTION_DECISION_STATUSES,
  CONTEXT_PROJECTION_DIFF_STATUSES,
  CONTEXT_PROJECTION_MEMORY_SLOTS,
  CONTEXT_PROJECTION_PART_TYPES,
  CONTEXT_PROJECTION_PROMPT_PRESETS,
  CONTEXT_PROJECTION_RINGS,
  CONTEXT_PROJECTION_RUN_STATUSES,
  CONTEXT_PROJECTION_SOURCE_KINDS,
  CONTEXT_PROJECTION_TASK_PHASES,
  CONTEXT_PROJECTION_TOOL_CHOICES,
  CONTEXT_PROJECTION_TRANSFORM_KINDS,
  type ContextProjectionArtifactPreview,
  type ContextProjectionArtifactRequest,
  type ContextProjectionAuxiliaryStep,
  type ContextProjectionBlock,
  type ContextProjectionCheckpointSections,
  type ContextProjectionCompactionDecision,
  type ContextProjectionDetailRequest,
  type ContextProjectionFoldableSpan,
  type ContextProjectionMemoryDriftCounts,
  type ContextProjectionMemorySlotEntry,
  type ContextProjectionMemorySlots,
  type ContextProjectionOptionalDecision,
  type ContextProjectionPart,
  type ContextProjectionPipelineSummary,
  type ContextProjectionPlanFence,
  type ContextProjectionPromptSection,
  type ContextProjectionReportedUsage,
  type ContextProjectionSessionTaint,
  type ContextProjectionSnapshot,
  type ContextProjectionStepDiff,
  type ContextProjectionStepSummary,
  type ContextProjectionTool,
  type ContextProjectionYoungDaly
} from '../types/context-projection'
import { ThinkingSelectionSchema } from './chat'
import { ContextMeasurementSchema, ContextTokenBreakdownSchema } from './context-measurement'
import { SessionIdSchema } from './session'

const ContextProjectionRingSchema = z.enum(CONTEXT_PROJECTION_RINGS)
const ContextProjectionSourceKindSchema = z.enum(CONTEXT_PROJECTION_SOURCE_KINDS)
const ContextProjectionTransformKindSchema = z.enum(CONTEXT_PROJECTION_TRANSFORM_KINDS)
const ContextProjectionCacheStatusSchema = z.enum(CONTEXT_PROJECTION_CACHE_STATUSES)
const ContextProjectionDiffStatusSchema = z.enum(CONTEXT_PROJECTION_DIFF_STATUSES)
const ContextProjectionBucketSchema = z.enum(CONTEXT_PROJECTION_BUCKETS)

const ContextProjectionPromptSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  tokens: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionPromptSection>

const ContextProjectionMemorySlotEntrySchema = z.object({
  slot: z.enum(CONTEXT_PROJECTION_MEMORY_SLOTS),
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionMemorySlotEntry>

const ContextProjectionMemoryDriftCountsSchema = z.object({
  fresh: z.number().int().nonnegative(),
  moved: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  unresolved: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  unverified: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionMemoryDriftCounts>

const ContextProjectionMemorySlotsSchema = z.object({
  totalRecords: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  slots: z.array(ContextProjectionMemorySlotEntrySchema),
  drift: ContextProjectionMemoryDriftCountsSchema,
  unavailable: z.boolean().optional()
}) satisfies z.ZodType<ContextProjectionMemorySlots>

const ContextProjectionCheckpointSectionsSchema = z.object({
  pinnedConstraints: z.number().int().nonnegative(),
  readFiles: z.number().int().nonnegative(),
  modifiedFiles: z.number().int().nonnegative(),
  verifiedDeadEnds: z.number().int().nonnegative(),
  evictionLandmarks: z.number().int().nonnegative(),
  retainedHandles: z.number().int().nonnegative().optional()
}) satisfies z.ZodType<ContextProjectionCheckpointSections>

const ContextProjectionPartSchema = z.object({
  type: z.enum(CONTEXT_PROJECTION_PART_TYPES),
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
}) satisfies z.ZodType<ContextProjectionPart>

const ContextProjectionBlockSchema = z.object({
  index: z.number().int().nonnegative(),
  role: z.enum(CONTEXT_PROJECTION_BLOCK_ROLES),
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
}) satisfies z.ZodType<ContextProjectionBlock>

const ContextProjectionDecisionSourceSchema = z.enum(CONTEXT_PROJECTION_DECISION_SOURCES)
const ContextProjectionDecisionStatusSchema = z.enum(CONTEXT_PROJECTION_DECISION_STATUSES)

const ContextProjectionOptionalDecisionSchema = z.object({
  source: ContextProjectionDecisionSourceSchema,
  label: z.string(),
  status: ContextProjectionDecisionStatusSchema,
  tokens: z.number().int().nonnegative(),
  reason: z.string().optional()
}) satisfies z.ZodType<ContextProjectionOptionalDecision>

const ContextProjectionToolSchema = z.object({
  name: z.string(),
  tokens: z.number().int().nonnegative(),
  descriptionPreview: z.string().optional()
}) satisfies z.ZodType<ContextProjectionTool>

const ContextProjectionStepDiffSchema = z.object({
  previousStepIndex: z.number().int().positive(),
  addedBlocks: z.number().int().nonnegative(),
  modifiedBlocks: z.number().int().nonnegative(),
  unchangedPrefixBlocks: z.number().int().nonnegative(),
  tokenDelta: z.number().int(),
  divergenceReason: z.string().optional()
}) satisfies z.ZodType<ContextProjectionStepDiff>

const ContextProjectionCompactionDecisionSchema = z.object({
  outcome: z.enum(CONTEXT_PROJECTION_COMPACTION_OUTCOMES),
  effectiveTokens: z.number().int().nonnegative(),
  thresholdTokens: z.number().int().nonnegative().nullable(),
  cacheWriteReadRatio: z.number().positive().finite().optional(),
  rebuildCostTokens: z.number().nonnegative().optional(),
  projectedSavingsTokens: z.number().nonnegative().optional(),
  remainingSteps: z.number().int().nonnegative().optional(),
  reason: z.string().optional()
}) satisfies z.ZodType<ContextProjectionCompactionDecision>

const ContextProjectionFoldableSpanSchema = z.object({
  spanKey: z.string(),
  label: z.string(),
  toolCount: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionFoldableSpan>

const ContextProjectionSessionTaintSchema = z.object({
  privateDataRead: z.boolean(),
  untrustedExternalIngested: z.boolean()
}) satisfies z.ZodType<ContextProjectionSessionTaint>

const ContextProjectionPlanFenceSchema = z.object({
  goal: z.string().optional(),
  nextCount: z.number().int().nonnegative(),
  blockerCount: z.number().int().nonnegative(),
  staleFiles: z.array(z.string()),
  staleMemories: z.array(z.string())
}) satisfies z.ZodType<ContextProjectionPlanFence>

const ContextProjectionYoungDalySchema = z.object({
  stepsSinceLastVerify: z.number().int().nonnegative(),
  recommendedInterval: z.number().positive().finite().nullable(),
  unverifiedModifiedFiles: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionYoungDaly>

const ContextProjectionPipelineSummarySchema = z.object({
  promptPreset: z.enum(CONTEXT_PROJECTION_PROMPT_PRESETS),
  taskPhase: z.enum(CONTEXT_PROJECTION_TASK_PHASES),
  cacheRetention: z.enum(CONTEXT_PROJECTION_CACHE_RETENTIONS),
  toolChoice: z.enum(CONTEXT_PROJECTION_TOOL_CHOICES),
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
}) satisfies z.ZodType<ContextProjectionPipelineSummary>

const ContextProjectionReportedUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheWriteTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable()
}) satisfies z.ZodType<ContextProjectionReportedUsage>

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
}) satisfies z.ZodType<ContextProjectionSnapshot>

const ContextProjectionStepSummarySchema = z.object({
  runId: z.string().min(1),
  turnOrdinal: z.number().int().positive(),
  attempt: z.number().int().positive(),
  stepIndex: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  runStatus: z.enum(CONTEXT_PROJECTION_RUN_STATUSES),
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
  taskPhase: z.enum(CONTEXT_PROJECTION_TASK_PHASES).optional(),
  wireProtocol: z.string().optional(),
  calibrationFactor: z.number().positive().finite().optional(),
  idleTtlExpired: z.boolean().optional(),
  toolsDigestChanged: z.boolean().optional(),
  budgetExceeded: z.boolean().optional()
}) satisfies z.ZodType<ContextProjectionStepSummary>

const ContextProjectionDetailRequestSchema = z.object({
  sessionId: SessionIdSchema,
  runId: z.string().trim().min(1),
  stepIndex: z.number().int().min(1)
}) satisfies z.ZodType<ContextProjectionDetailRequest>

const ContextProjectionArtifactRequestSchema = z.object({
  sessionId: SessionIdSchema,
  handle: z.string().trim().min(1)
}) satisfies z.ZodType<ContextProjectionArtifactRequest>

const ContextProjectionArtifactPreviewSchema = z.object({
  handle: z.string(),
  text: z.string(),
  rawBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  redactedSecretsCount: z.number().int().nonnegative()
}) satisfies z.ZodType<ContextProjectionArtifactPreview>

const ContextProjectionAuxiliaryStepSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1).nullable(),
  sourceKind: z.enum(CONTEXT_PROJECTION_AUXILIARY_SOURCE_KINDS),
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
}) satisfies z.ZodType<ContextProjectionAuxiliaryStep>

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
