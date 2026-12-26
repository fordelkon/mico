import type { CasBlobStore } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  type ContextProjectionAuxiliaryStep,
  type ContextProjectionReportedUsage,
  type ContextProjectionSnapshot,
  type ContextProjectionStepSummary,
  ContextTokenBreakdownSchema,
  ThinkingSelectionSchema
} from '@mico/protocol/schemas'
import {
  RECENT_PROJECTION_STEPS_LIMIT,
  type SessionContextProjections
} from '@shared/ipc/schemas/context-projection'
import { getSessionDiagnostics } from '../diagnostics'
import {
  hydrateProjectionEnvelope,
  StoredProjectionEnvelopeSchema,
  TaskPhaseSchema
} from './manifest'

const RECENT_AUXILIARY_STEPS_LIMIT = 40

type StepProjectionListRow = {
  runId: string
  turnOrdinal: number
  attempt: number
  stepIndex: number
  createdAt: number
  runStatus: ContextProjectionStepSummary['runStatus']
  userPromptPreview: string | null
  modelId: string
  providerId: string
  estimatedInputTokens: number | null
  budgetTokens: number | null
  contextWindow: number | null
  maxTokens: number | null
  breakdownJson: string | null
  blockCount: number | null
  toolCount: number | null
  shortenedToolResults: number | null
  archivedToolInputs: number | null
  snippedCount: number | null
  foldedCount: number | null
  reclaimedTokens: number | null
  cacheStableBlocks: number | null
  firstDivergenceIndex: number | null
  hasRuntimeMeter: number | null
  thinkingEffort: string | null
  taskPhase: string | null
  wireProtocol: string | null
  calibrationFactor: number | null
  idleTtlExpired: number | null
  toolsDigestChanged: number | null
  budgetExceeded: number | null
  hasDetail: number
  reportedInputTokens: number | null
  reportedOutputTokens: number | null
  reportedCachedInputTokens: number | null
  reportedCacheWriteTokens: number | null
  reportedReasoningTokens: number | null
  reportedTotalTokens: number | null
  toolCallCount: number | null
}

type AuxiliaryStepRow = {
  id: string
  runId: string | null
  sourceKind: ContextProjectionAuxiliaryStep['sourceKind']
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

type StepProjectionDetailRow = {
  runId: string
  turnOrdinal: number
  attempt: number
  stepIndex: number
  projectionBlobDigest: string
  reportedInputTokens: number | null
  reportedOutputTokens: number | null
  reportedReasoningTokens: number | null
  reportedCachedInputTokens: number | null
  reportedCacheWriteTokens: number | null
  reportedTotalTokens: number | null
}

const listStepProjectionsQuery = `
  WITH step_keys AS (
    SELECT run_id, step_index FROM model_step_projections WHERE session_id = ?
    UNION
    SELECT run_id, step_index FROM model_steps WHERE session_id = ? AND source_kind = 'model_step'
  )
  SELECT
    sk.run_id AS runId,
    t.ordinal AS turnOrdinal,
    r.attempt AS attempt,
    sk.step_index AS stepIndex,
    COALESCE(p.created_at, ms.created_at, r.started_at) AS createdAt,
    r.status AS runStatus,
    p.user_prompt_preview AS userPromptPreview,
    COALESCE(p.model_id, r.model_id, 'unknown') AS modelId,
    COALESCE(p.provider_id, r.provider_id, 'unknown') AS providerId,
    p.estimated_input_tokens AS estimatedInputTokens,
    p.budget_tokens AS budgetTokens,
    p.context_window AS contextWindow,
    p.max_tokens AS maxTokens,
    p.breakdown_json AS breakdownJson,
    p.block_count AS blockCount,
    p.tool_count AS toolCount,
    p.shortened_tool_results AS shortenedToolResults,
    p.archived_tool_inputs AS archivedToolInputs,
    p.snipped_count AS snippedCount,
    p.folded_count AS foldedCount,
    p.reclaimed_tokens AS reclaimedTokens,
    p.cache_stable_blocks AS cacheStableBlocks,
    p.first_divergence_index AS firstDivergenceIndex,
    p.has_runtime_meter AS hasRuntimeMeter,
    p.thinking_effort AS thinkingEffort,
    p.task_phase AS taskPhase,
    p.wire_protocol AS wireProtocol,
    p.calibration_factor AS calibrationFactor,
    p.idle_ttl_expired AS idleTtlExpired,
    p.tools_digest_changed AS toolsDigestChanged,
    p.budget_exceeded AS budgetExceeded,
    CASE WHEN p.projection_blob_digest IS NOT NULL THEN 1 ELSE 0 END AS hasDetail,
    ms.input_tokens AS reportedInputTokens,
    ms.output_tokens AS reportedOutputTokens,
    ms.cached_input_tokens AS reportedCachedInputTokens,
    ms.cache_write_tokens AS reportedCacheWriteTokens,
    ms.reasoning_tokens AS reportedReasoningTokens,
    ms.total_tokens AS reportedTotalTokens,
    ms.tool_call_count AS toolCallCount
  FROM step_keys sk
  JOIN runs r ON r.id = sk.run_id
  JOIN sessions s ON s.id = r.session_id
  JOIN turns t ON t.id = r.turn_id
  LEFT JOIN model_step_projections p
    ON p.run_id = sk.run_id AND p.step_index = sk.step_index
  LEFT JOIN model_steps ms
    ON ms.run_id = sk.run_id AND ms.step_index = sk.step_index AND ms.source_kind = 'model_step'
  WHERE r.session_id = ?
    AND r.branch_id = s.active_branch_id
  ORDER BY t.ordinal DESC, r.attempt DESC, sk.step_index DESC
  LIMIT ?
`

const listAuxiliaryStepsQuery = `
  SELECT
    id,
    run_id AS runId,
    source_kind AS sourceKind,
    role,
    model_id AS modelId,
    provider_id AS providerId,
    input_tokens AS inputTokens,
    output_tokens AS outputTokens,
    cached_input_tokens AS cachedInputTokens,
    cache_write_tokens AS cacheWriteTokens,
    total_tokens AS totalTokens,
    duration_ms AS durationMs,
    created_at AS createdAt
  FROM auxiliary_model_steps
  WHERE session_id = ?
  ORDER BY created_at DESC, created_tx DESC
  LIMIT ?
`

const detailStepProjectionQuery = `
  SELECT
    p.run_id AS runId,
    t.ordinal AS turnOrdinal,
    r.attempt AS attempt,
    p.step_index AS stepIndex,
    p.projection_blob_digest AS projectionBlobDigest,
    ms.input_tokens AS reportedInputTokens,
    ms.output_tokens AS reportedOutputTokens,
    ms.reasoning_tokens AS reportedReasoningTokens,
    ms.cached_input_tokens AS reportedCachedInputTokens,
    ms.cache_write_tokens AS reportedCacheWriteTokens,
    ms.total_tokens AS reportedTotalTokens
  FROM model_step_projections p
  JOIN runs r ON r.id = p.run_id
  JOIN turns t ON t.id = p.turn_id
  LEFT JOIN model_steps ms
    ON ms.run_id = p.run_id AND ms.step_index = p.step_index AND ms.source_kind = 'model_step'
  JOIN sessions s ON s.id = r.session_id AND r.branch_id = s.active_branch_id
  WHERE p.session_id = ? AND p.run_id = ? AND p.step_index = ?
`

function parseBreakdown(raw: string | null): ContextProjectionStepSummary['breakdown'] {
  if (!raw) return null
  try {
    return ContextTokenBreakdownSchema.parse(JSON.parse(raw))
  } catch {
    return null
  }
}

function toStepSummary(row: StepProjectionListRow): ContextProjectionStepSummary {
  const summary: ContextProjectionStepSummary = {
    runId: row.runId,
    turnOrdinal: row.turnOrdinal,
    attempt: row.attempt,
    stepIndex: row.stepIndex,
    createdAt: row.createdAt,
    runStatus: row.runStatus,
    userPromptPreview: row.userPromptPreview ?? '',
    modelId: row.modelId,
    providerId: row.providerId,
    estimatedInputTokens: row.estimatedInputTokens,
    applicationInputBudgetTokens: row.budgetTokens,
    contextWindow: row.contextWindow,
    maxTokens: row.maxTokens,
    breakdown: parseBreakdown(row.breakdownJson),
    blockCount: row.blockCount ?? 0,
    toolCount: row.toolCount ?? 0,
    shortenedToolResults: row.shortenedToolResults ?? 0,
    archivedToolInputs: row.archivedToolInputs ?? 0,
    snippedCount: row.snippedCount ?? 0,
    foldedCount: row.foldedCount ?? 0,
    reclaimedObservationTokens: row.reclaimedTokens ?? 0,
    cacheStableBlocks: row.cacheStableBlocks ?? 0,
    firstDivergenceIndex: row.firstDivergenceIndex,
    hasRuntimeMeter: row.hasRuntimeMeter === 1,
    reportedInputTokens: row.reportedInputTokens,
    reportedOutputTokens: row.reportedOutputTokens,
    reportedCachedInputTokens: row.reportedCachedInputTokens,
    reportedCacheWriteTokens: row.reportedCacheWriteTokens,
    reportedReasoningTokens: row.reportedReasoningTokens,
    reportedTotalTokens: row.reportedTotalTokens,
    toolCallCount: row.toolCallCount ?? 0,
    hasDetail: row.hasDetail === 1
  }

  if (row.thinkingEffort !== null) {
    const parsed = ThinkingSelectionSchema.safeParse(row.thinkingEffort)
    if (parsed.success) summary.thinkingEffort = parsed.data
  }
  if (row.taskPhase !== null) {
    const parsed = TaskPhaseSchema.safeParse(row.taskPhase)
    if (parsed.success) summary.taskPhase = parsed.data
  }
  if (row.wireProtocol !== null) {
    summary.wireProtocol = row.wireProtocol
  }
  if (
    row.calibrationFactor !== null &&
    Number.isFinite(row.calibrationFactor) &&
    row.calibrationFactor > 0
  ) {
    summary.calibrationFactor = row.calibrationFactor
  }
  if (row.idleTtlExpired !== null) {
    summary.idleTtlExpired = row.idleTtlExpired === 1
  }
  if (row.toolsDigestChanged !== null) {
    summary.toolsDigestChanged = row.toolsDigestChanged === 1
  }
  if (row.budgetExceeded !== null) {
    summary.budgetExceeded = row.budgetExceeded === 1
  }

  return summary
}

function getSessionContextProjections(
  database: SessionDatabase,
  sessionId: string
): SessionContextProjections {
  const diagnostics = getSessionDiagnostics(database, sessionId)
  const rows = database.connection
    .prepare<[string, string, string, number], StepProjectionListRow>(listStepProjectionsQuery)
    .all(sessionId, sessionId, sessionId, RECENT_PROJECTION_STEPS_LIMIT)

  const auxiliaryRows = database.connection
    .prepare<[string, number], AuxiliaryStepRow>(listAuxiliaryStepsQuery)
    .all(sessionId, RECENT_AUXILIARY_STEPS_LIMIT)

  const steps: ContextProjectionStepSummary[] = rows.map(toStepSummary)
  const auxiliarySteps: ContextProjectionAuxiliaryStep[] = auxiliaryRows.map((row) => ({
    id: row.id,
    runId: row.runId,
    sourceKind: row.sourceKind,
    role: row.role,
    modelId: row.modelId,
    providerId: row.providerId,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedInputTokens: row.cachedInputTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    totalTokens: row.totalTokens,
    durationMs: row.durationMs,
    createdAt: row.createdAt
  }))

  return {
    sessionId,
    diagnostics,
    steps,
    auxiliarySteps
  }
}

function hasAnyReportedUsage(row: StepProjectionDetailRow): boolean {
  return (
    row.reportedInputTokens !== null ||
    row.reportedOutputTokens !== null ||
    row.reportedReasoningTokens !== null ||
    row.reportedCachedInputTokens !== null ||
    row.reportedCacheWriteTokens !== null ||
    row.reportedTotalTokens !== null
  )
}

function getStepContextProjectionDetail(
  database: SessionDatabase,
  blobs: CasBlobStore,
  sessionId: string,
  runId: string,
  stepIndex: number
): ContextProjectionSnapshot | null {
  const row = database.connection
    .prepare<[string, string, number], StepProjectionDetailRow>(detailStepProjectionQuery)
    .get(sessionId, runId, stepIndex)
  if (!row) return null

  let hydrated: ContextProjectionSnapshot | null
  try {
    const text = blobs.getText(row.projectionBlobDigest)
    if (text === undefined) return null
    const envelope = StoredProjectionEnvelopeSchema.parse(JSON.parse(text))
    hydrated = hydrateProjectionEnvelope(blobs, envelope)
  } catch {
    return null
  }
  if (!hydrated) return null

  const result: ContextProjectionSnapshot = {
    ...hydrated,
    runId: row.runId,
    turnOrdinal: row.turnOrdinal,
    attempt: row.attempt,
    stepIndex: row.stepIndex
  }
  if (hasAnyReportedUsage(row)) {
    const reportedUsage: ContextProjectionReportedUsage = {
      inputTokens: row.reportedInputTokens,
      outputTokens: row.reportedOutputTokens,
      reasoningTokens: row.reportedReasoningTokens,
      cachedInputTokens: row.reportedCachedInputTokens,
      cacheWriteTokens: row.reportedCacheWriteTokens,
      totalTokens: row.reportedTotalTokens
    }
    result.reportedUsage = reportedUsage
  }
  return result
}

export { getSessionContextProjections, getStepContextProjectionDetail }
