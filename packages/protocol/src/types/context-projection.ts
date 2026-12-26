import type { ThinkingSelection } from './chat'
import type { ContextMeasurement, ContextTokenBreakdown } from './context-measurement'

const CONTEXT_PROJECTION_RINGS = [
  'ring1_system',
  'ring1_static',
  'quarantine',
  'extension',
  'checkpoint',
  'history',
  'dynamic',
  'tail'
] as const

const CONTEXT_PROJECTION_SOURCE_KINDS = [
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
] as const

const CONTEXT_PROJECTION_TRANSFORM_KINDS = [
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
] as const

const CONTEXT_PROJECTION_CACHE_STATUSES = [
  'cached_prefix',
  'appended_tail',
  'diverged',
  'cold'
] as const

const CONTEXT_PROJECTION_DIFF_STATUSES = ['unchanged', 'added', 'modified', 'compressed'] as const

const CONTEXT_PROJECTION_BUCKETS = [
  'systemAndTools',
  'workspaceGuidance',
  'skillsAndMcpCatalog',
  'recalledMemory',
  'compactionCheckpoint',
  'conversationText',
  'toolObservations',
  'reasoning'
] as const

const CONTEXT_PROJECTION_MEMORY_SLOTS = [
  'pinned_guardrails',
  'preferences',
  'topics',
  'other'
] as const

const CONTEXT_PROJECTION_PART_TYPES = ['text', 'reasoning', 'tool-call', 'tool-result'] as const

const CONTEXT_PROJECTION_BLOCK_ROLES = ['system', 'user', 'assistant', 'tool'] as const

const CONTEXT_PROJECTION_DECISION_SOURCES = [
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
] as const

const CONTEXT_PROJECTION_DECISION_STATUSES = [
  'admitted',
  'skipped_budget',
  'skipped_policy',
  'empty'
] as const

const CONTEXT_PROJECTION_COMPACTION_OUTCOMES = [
  'not_needed',
  'compacted',
  'skipped_roi',
  'skipped_tail_of_run',
  'skipped_circuit_open',
  'skipped_no_source',
  'failed',
  'cancelled'
] as const

const CONTEXT_PROJECTION_PROMPT_PRESETS = ['minimal', 'frontier', 'standard'] as const

const CONTEXT_PROJECTION_TASK_PHASES = [
  'focused_execution',
  'verification',
  'planning_or_qa'
] as const

const CONTEXT_PROJECTION_CACHE_RETENTIONS = ['none', 'short', 'long'] as const

const CONTEXT_PROJECTION_TOOL_CHOICES = ['auto', 'none'] as const

const CONTEXT_PROJECTION_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
] as const

const CONTEXT_PROJECTION_AUXILIARY_SOURCE_KINDS = [
  'subagent_step',
  'critic_step',
  'compaction_step',
  'classifier_step'
] as const

type ContextProjectionRing = (typeof CONTEXT_PROJECTION_RINGS)[number]
type ContextProjectionSourceKind = (typeof CONTEXT_PROJECTION_SOURCE_KINDS)[number]
type ContextProjectionTransformKind = (typeof CONTEXT_PROJECTION_TRANSFORM_KINDS)[number]
type ContextProjectionCacheStatus = (typeof CONTEXT_PROJECTION_CACHE_STATUSES)[number]
type ContextProjectionDiffStatus = (typeof CONTEXT_PROJECTION_DIFF_STATUSES)[number]
type ContextProjectionBucket = (typeof CONTEXT_PROJECTION_BUCKETS)[number]
type ContextProjectionDecisionSource = (typeof CONTEXT_PROJECTION_DECISION_SOURCES)[number]
type ContextProjectionDecisionStatus = (typeof CONTEXT_PROJECTION_DECISION_STATUSES)[number]

type ContextProjectionPromptSection = {
  id: string
  title: string
  tokens: number
}

type ContextProjectionMemorySlotEntry = {
  slot: (typeof CONTEXT_PROJECTION_MEMORY_SLOTS)[number]
  count: number
  bytes: number
}

type ContextProjectionMemoryDriftCounts = {
  fresh: number
  moved: number
  changed: number
  unresolved: number
  missing: number
  unverified: number
}

type ContextProjectionMemorySlots = {
  totalRecords: number
  totalBytes: number
  slots: ContextProjectionMemorySlotEntry[]
  drift: ContextProjectionMemoryDriftCounts
  unavailable?: boolean
}

type ContextProjectionCheckpointSections = {
  pinnedConstraints: number
  readFiles: number
  modifiedFiles: number
  verifiedDeadEnds: number
  evictionLandmarks: number
  retainedHandles?: number
}

type ContextProjectionPart = {
  type: (typeof CONTEXT_PROJECTION_PART_TYPES)[number]
  toolCallId?: string
  toolName?: string
  isError?: boolean
  text: string
  truncated?: boolean
  rawBytes: number
  projectedBytes: number
  estimatedTokens: number
  calibratedTokens?: number
  originalTokens?: number
  transforms: ContextProjectionTransformKind[]
  artifactHandle?: string
  foldSpanKey?: string
  redactedSecretsCount?: number
  latchedFromPriorStep?: boolean
  observationAgeSteps?: number
  inHotWindow?: boolean
  crusherDetail?: string
  hasMemoryHints?: boolean
}

type ContextProjectionBlock = {
  index: number
  role: (typeof CONTEXT_PROJECTION_BLOCK_ROLES)[number]
  ring: ContextProjectionRing
  source: ContextProjectionSourceKind
  bucket: ContextProjectionBucket
  label: string
  detail?: string
  estimatedTokens: number
  calibratedTokens?: number
  rawBytes: number
  projectedBytes: number
  cacheStable?: boolean
  cacheStatus?: ContextProjectionCacheStatus
  blockDigest?: string
  diffStatus?: ContextProjectionDiffStatus
  anchorStripped?: boolean
  transforms: ContextProjectionTransformKind[]
  sections?: ContextProjectionPromptSection[]
  memorySlots?: ContextProjectionMemorySlots
  checkpointSections?: ContextProjectionCheckpointSections
  parts: ContextProjectionPart[]
}

type ContextProjectionOptionalDecision = {
  source: ContextProjectionDecisionSource
  label: string
  status: ContextProjectionDecisionStatus
  tokens: number
  reason?: string
}

type ContextProjectionTool = {
  name: string
  tokens: number
  descriptionPreview?: string
}

type ContextProjectionStepDiff = {
  previousStepIndex: number
  addedBlocks: number
  modifiedBlocks: number
  unchangedPrefixBlocks: number
  tokenDelta: number
  divergenceReason?: string
}

type ContextProjectionCompactionDecision = {
  outcome: (typeof CONTEXT_PROJECTION_COMPACTION_OUTCOMES)[number]
  effectiveTokens: number
  thresholdTokens: number | null
  cacheWriteReadRatio?: number
  rebuildCostTokens?: number
  projectedSavingsTokens?: number
  remainingSteps?: number
  reason?: string
}

type ContextProjectionFoldableSpan = {
  spanKey: string
  label: string
  toolCount: number
  estimatedTokens: number
}

type ContextProjectionSessionTaint = {
  privateDataRead: boolean
  untrustedExternalIngested: boolean
}

type ContextProjectionPlanFence = {
  goal?: string
  nextCount: number
  blockerCount: number
  staleFiles: string[]
  staleMemories: string[]
}

type ContextProjectionYoungDaly = {
  stepsSinceLastVerify: number
  recommendedInterval: number | null
  unverifiedModifiedFiles: number
}

type ContextProjectionPipelineSummary = {
  promptPreset: (typeof CONTEXT_PROJECTION_PROMPT_PRESETS)[number]
  taskPhase: (typeof CONTEXT_PROJECTION_TASK_PHASES)[number]
  cacheRetention: (typeof CONTEXT_PROJECTION_CACHE_RETENTIONS)[number]
  toolChoice: (typeof CONTEXT_PROJECTION_TOOL_CHOICES)[number]
  toolsAllowed: boolean
  toolsPinnedForCache: boolean
  toolCount: number
  thinkingEffort: ThinkingSelection
  thinkingEffortOriginal?: ThinkingSelection
  thinkingEffortOverrideReason?: string
  activeExtensions?: string[]
  idleTtlExpired: boolean
  idleElapsedMs?: number
  cacheTtlMs?: number
  midTurnSnipEnabled: boolean
  snippedCount: number
  newlySnippedCount?: number
  foldedCount: number
  newlyFoldedCount?: number
  shortenedToolResults: number
  archivedToolInputs: number
  reclaimedObservationTokens: number
  calibrationFactor: number
  calibrationSamples: number
  firstDivergenceIndex: number | null
  toolsDigestChanged: boolean
  prefixCacheStableBlocks: number
  budgetExceeded?: boolean
  wireProtocol?: string
  wireNotes?: string[]
  anthropicCacheBreakpointIndices?: number[]
  responsesPreviousResponseId?: string | null
  responsesDeltaStartIndex?: number
  totalRedactedSecrets?: number
  stepDiff?: ContextProjectionStepDiff
  compactionDecision?: ContextProjectionCompactionDecision
  foldableSpans?: ContextProjectionFoldableSpan[]
  sessionTaint?: ContextProjectionSessionTaint
  planFence?: ContextProjectionPlanFence
  youngDaly?: ContextProjectionYoungDaly
}

type ContextProjectionReportedUsage = {
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  totalTokens: number | null
}

type ContextProjectionSnapshot = {
  schemaVersion: 1
  runId?: string
  turnOrdinal?: number
  attempt?: number
  stepIndex: number
  createdAt: number
  modelId?: string
  providerId?: string
  userPromptPreview: string
  measurement: ContextMeasurement
  pipeline: ContextProjectionPipelineSummary
  decisions: ContextProjectionOptionalDecision[]
  tools: ContextProjectionTool[]
  blocks: ContextProjectionBlock[]
  reportedUsage?: ContextProjectionReportedUsage
}

type ContextProjectionStepSummary = {
  runId: string
  turnOrdinal: number
  attempt: number
  stepIndex: number
  createdAt: number
  runStatus: (typeof CONTEXT_PROJECTION_RUN_STATUSES)[number]
  userPromptPreview: string
  modelId: string
  providerId: string
  estimatedInputTokens: number | null
  applicationInputBudgetTokens: number | null
  contextWindow: number | null
  maxTokens: number | null
  breakdown: ContextTokenBreakdown | null
  blockCount: number
  toolCount: number
  shortenedToolResults: number
  archivedToolInputs: number
  snippedCount: number
  foldedCount: number
  reclaimedObservationTokens: number
  cacheStableBlocks: number
  firstDivergenceIndex: number | null
  hasRuntimeMeter: boolean
  reportedInputTokens: number | null
  reportedOutputTokens: number | null
  reportedCachedInputTokens: number | null
  reportedCacheWriteTokens: number | null
  reportedReasoningTokens: number | null
  reportedTotalTokens: number | null
  toolCallCount: number
  hasDetail: boolean
  thinkingEffort?: ThinkingSelection
  taskPhase?: (typeof CONTEXT_PROJECTION_TASK_PHASES)[number]
  wireProtocol?: string
  calibrationFactor?: number
  idleTtlExpired?: boolean
  toolsDigestChanged?: boolean
  budgetExceeded?: boolean
}

type ContextProjectionDetailRequest = {
  sessionId: string
  runId: string
  stepIndex: number
}

type ContextProjectionArtifactRequest = {
  sessionId: string
  handle: string
}

type ContextProjectionArtifactPreview = {
  handle: string
  text: string
  rawBytes: number
  truncated: boolean
  redactedSecretsCount: number
}

type ContextProjectionAuxiliaryStep = {
  id: string
  runId: string | null
  sourceKind: (typeof CONTEXT_PROJECTION_AUXILIARY_SOURCE_KINDS)[number]
  role: string | null
  modelId: string | null
  providerId: string | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  totalTokens: number | null
  durationMs: number | null
  createdAt: number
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
export {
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
  CONTEXT_PROJECTION_TRANSFORM_KINDS
}
