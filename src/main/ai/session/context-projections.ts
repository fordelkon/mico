import { createHash } from 'node:crypto'
import type { ArtifactHandleStore, CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { redactSecrets } from '@mico/coding-agent'
import {
  type ContextProjectionArtifactPreview,
  type ContextProjectionAuxiliaryStep,
  type ContextProjectionBlock,
  ContextProjectionBlockSchema,
  type ContextProjectionPart,
  ContextProjectionPartSchema,
  type ContextProjectionReportedUsage,
  type ContextProjectionSnapshot,
  ContextProjectionSnapshotSchema,
  type ContextProjectionStepSummary,
  type ContextProjectionTool,
  ContextProjectionToolSchema,
  ContextTokenBreakdownSchema,
  ThinkingSelectionSchema
} from '@mico/coding-agent/contracts'
import {
  RECENT_PROJECTION_STEPS_LIMIT,
  type SessionContextProjections
} from '@shared/ipc/schemas/context-projection'
import * as z from 'zod'
import { getSessionDiagnostics } from './diagnostics'
import type { RunRow } from './journal/event-log'

const PART_CAS_INLINE_MAX_BYTES = 256
const MAX_STORED_PROJECTION_STEPS = 120
const RECENT_AUXILIARY_STEPS_LIMIT = 40
const MAX_ARTIFACT_PREVIEW_CHARS = 65_536

const TaskPhaseSchema = z.enum(['focused_execution', 'verification', 'planning_or_qa'])
const ContextProjectionToolsSchema = z.array(ContextProjectionToolSchema)

const ManifestExternalizedPartSchema = ContextProjectionPartSchema.omit({ text: true }).extend({
  textBlobDigest: z.string().min(1)
})
const ManifestPartSchema = z.union([ContextProjectionPartSchema, ManifestExternalizedPartSchema])
const ManifestBlockSchema = ContextProjectionBlockSchema.omit({ parts: true }).extend({
  parts: z.array(ManifestPartSchema)
})
const ContextProjectionManifestV2Schema = ContextProjectionSnapshotSchema.omit({
  tools: true,
  blocks: true
}).extend({
  manifestVersion: z.literal(2),
  tools: ContextProjectionToolsSchema.optional(),
  toolsBlobDigest: z.string().min(1).optional(),
  blocks: z.array(ManifestBlockSchema)
})
const StoredProjectionEnvelopeSchema = z.union([
  ContextProjectionManifestV2Schema,
  ContextProjectionSnapshotSchema
])

type ManifestPart = z.infer<typeof ManifestPartSchema>
type ManifestBlock = z.infer<typeof ManifestBlockSchema>
type ContextProjectionManifestV2 = z.infer<typeof ContextProjectionManifestV2Schema>
type StoredProjectionEnvelope = z.infer<typeof StoredProjectionEnvelopeSchema>

type PreparedReferencedBlob = {
  readonly text: string
  readonly encoding: 'utf-8' | 'json'
}

type PrepareStepContextProjectionContext = {
  readonly runId: string
  readonly defaultModelId?: string | null
  readonly defaultProviderId?: string | null
}

type PreparedStepContextProjection = {
  readonly runId: string
  readonly stepIndex: number
  readonly createdAt: number
  readonly modelId: string
  readonly providerId: string
  readonly userPromptPreview: string
  readonly manifestJson: string
  readonly referencedBlobs: ReadonlyMap<string, PreparedReferencedBlob>
  readonly estimatedInputTokens: number
  readonly budgetTokens: number | null
  readonly contextWindow: number | null
  readonly maxTokens: number | null
  readonly breakdownJson: string | null
  readonly blockCount: number
  readonly toolCount: number
  readonly shortenedToolResults: number
  readonly archivedToolInputs: number
  readonly snippedCount: number
  readonly foldedCount: number
  readonly reclaimedTokens: number
  readonly cacheStableBlocks: number
  readonly firstDivergenceIndex: number | null
  readonly hasRuntimeMeter: 0 | 1
  readonly thinkingEffort: string | null
  readonly taskPhase: string | null
  readonly wireProtocol: string | null
  readonly calibrationFactor: number | null
  readonly idleTtlExpired: 0 | 1
  readonly toolsDigestChanged: 0 | 1
  readonly budgetExceeded: 0 | 1
}

type RecordStepContextProjectionOptions = {
  readonly maxRetainedSteps?: number
  readonly prepared?: PreparedStepContextProjection
}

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

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function externalizePart(
  part: ContextProjectionPart,
  referencedBlobs: Map<string, PreparedReferencedBlob>
): ManifestPart {
  if (Buffer.byteLength(part.text, 'utf8') <= PART_CAS_INLINE_MAX_BYTES) {
    return part
  }
  const digest = sha256Text(part.text)
  if (!referencedBlobs.has(digest)) {
    referencedBlobs.set(digest, { text: part.text, encoding: 'utf-8' })
  }
  const externalized: z.infer<typeof ManifestExternalizedPartSchema> = {
    type: part.type,
    textBlobDigest: digest,
    rawBytes: part.rawBytes,
    projectedBytes: part.projectedBytes,
    estimatedTokens: part.estimatedTokens,
    transforms: part.transforms
  }
  if (part.toolCallId !== undefined) externalized.toolCallId = part.toolCallId
  if (part.toolName !== undefined) externalized.toolName = part.toolName
  if (part.isError !== undefined) externalized.isError = part.isError
  if (part.truncated !== undefined) externalized.truncated = part.truncated
  if (part.calibratedTokens !== undefined) externalized.calibratedTokens = part.calibratedTokens
  if (part.originalTokens !== undefined) externalized.originalTokens = part.originalTokens
  if (part.artifactHandle !== undefined) externalized.artifactHandle = part.artifactHandle
  if (part.foldSpanKey !== undefined) externalized.foldSpanKey = part.foldSpanKey
  if (part.redactedSecretsCount !== undefined) {
    externalized.redactedSecretsCount = part.redactedSecretsCount
  }
  if (part.latchedFromPriorStep !== undefined) {
    externalized.latchedFromPriorStep = part.latchedFromPriorStep
  }
  if (part.observationAgeSteps !== undefined) {
    externalized.observationAgeSteps = part.observationAgeSteps
  }
  if (part.inHotWindow !== undefined) externalized.inHotWindow = part.inHotWindow
  if (part.crusherDetail !== undefined) externalized.crusherDetail = part.crusherDetail
  if (part.hasMemoryHints !== undefined) externalized.hasMemoryHints = part.hasMemoryHints
  return externalized
}

/**
 * Prepares the deduplicated v2 CAS manifest and summary columns before acquiring
 * the SQLite write transaction so CPU hashing/serialization happens outside the lock.
 */
function prepareStepContextProjection(
  stepIndex: number,
  snapshot: ContextProjectionSnapshot,
  context: PrepareStepContextProjectionContext
): PreparedStepContextProjection {
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new Error('Invalid step index for context projection.')
  }
  const modelId = snapshot.modelId ?? context.defaultModelId ?? 'unknown'
  const providerId = snapshot.providerId ?? context.defaultProviderId ?? 'unknown'
  const referencedBlobs = new Map<string, PreparedReferencedBlob>()

  const manifestBlocks: ManifestBlock[] = snapshot.blocks.map((block) => ({
    ...block,
    parts: block.parts.map((part) => externalizePart(part, referencedBlobs))
  }))

  let toolsBlobDigest: string | undefined
  if (snapshot.tools.length > 0) {
    const toolsJson = JSON.stringify(snapshot.tools)
    toolsBlobDigest = sha256Text(toolsJson)
    if (!referencedBlobs.has(toolsBlobDigest)) {
      referencedBlobs.set(toolsBlobDigest, { text: toolsJson, encoding: 'json' })
    }
  }

  const manifest: ContextProjectionManifestV2 = {
    manifestVersion: 2,
    schemaVersion: snapshot.schemaVersion,
    runId: context.runId,
    stepIndex,
    createdAt: snapshot.createdAt,
    modelId,
    providerId,
    userPromptPreview: snapshot.userPromptPreview,
    measurement: snapshot.measurement,
    pipeline: snapshot.pipeline,
    decisions: snapshot.decisions,
    blocks: manifestBlocks
  }
  if (snapshot.turnOrdinal !== undefined) manifest.turnOrdinal = snapshot.turnOrdinal
  if (snapshot.attempt !== undefined) manifest.attempt = snapshot.attempt
  if (toolsBlobDigest !== undefined) {
    manifest.toolsBlobDigest = toolsBlobDigest
  } else {
    manifest.tools = []
  }
  if (snapshot.reportedUsage !== undefined) manifest.reportedUsage = snapshot.reportedUsage

  const hasRuntimeMeter: 0 | 1 = snapshot.blocks.some((block) => block.source === 'runtime_meter')
    ? 1
    : 0
  const breakdownJson = snapshot.measurement.breakdown
    ? JSON.stringify(snapshot.measurement.breakdown)
    : null
  const calibrationFactor =
    Number.isFinite(snapshot.pipeline.calibrationFactor) && snapshot.pipeline.calibrationFactor > 0
      ? snapshot.pipeline.calibrationFactor
      : null

  return {
    runId: context.runId,
    stepIndex,
    createdAt: snapshot.createdAt,
    modelId,
    providerId,
    userPromptPreview: snapshot.userPromptPreview,
    manifestJson: JSON.stringify(manifest),
    referencedBlobs,
    estimatedInputTokens: snapshot.measurement.estimatedInputTokens,
    budgetTokens: snapshot.measurement.applicationInputBudgetTokens ?? null,
    contextWindow: snapshot.measurement.contextWindow ?? null,
    maxTokens: snapshot.measurement.maxTokens ?? null,
    breakdownJson,
    blockCount: snapshot.blocks.length,
    toolCount: snapshot.pipeline.toolCount,
    shortenedToolResults: snapshot.pipeline.shortenedToolResults,
    archivedToolInputs: snapshot.pipeline.archivedToolInputs,
    snippedCount: snapshot.pipeline.snippedCount,
    foldedCount: snapshot.pipeline.foldedCount,
    reclaimedTokens: snapshot.pipeline.reclaimedObservationTokens,
    cacheStableBlocks: snapshot.pipeline.prefixCacheStableBlocks,
    firstDivergenceIndex: snapshot.pipeline.firstDivergenceIndex,
    hasRuntimeMeter,
    thinkingEffort: snapshot.pipeline.thinkingEffort ?? null,
    taskPhase: snapshot.pipeline.taskPhase ?? null,
    wireProtocol: snapshot.pipeline.wireProtocol ?? null,
    calibrationFactor,
    idleTtlExpired: snapshot.pipeline.idleTtlExpired ? 1 : 0,
    toolsDigestChanged: snapshot.pipeline.toolsDigestChanged ? 1 : 0,
    budgetExceeded: snapshot.pipeline.budgetExceeded ? 1 : 0
  }
}

function recordStepContextProjection(
  database: SessionDatabase,
  blobs: CasBlobStore,
  run: RunRow,
  stepIndex: number,
  snapshot: ContextProjectionSnapshot,
  actor = 'desktop',
  options: RecordStepContextProjectionOptions = {}
): void {
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new Error('Invalid step index for context projection.')
  }
  if (run.status !== 'running') return

  const prepared =
    options.prepared &&
    options.prepared.runId === run.id &&
    options.prepared.stepIndex === stepIndex
      ? options.prepared
      : prepareStepContextProjection(stepIndex, snapshot, {
          runId: run.id,
          defaultModelId: run.model_id ?? null,
          defaultProviderId: run.provider_id ?? null
        })

  const db = database.connection
  const now = prepared.createdAt
  const txId = beginTx(db, {
    sessionId: run.session_id,
    actor,
    op: 'record_step_context_projection',
    now
  })
  const existing = db
    .prepare<[string, number], { projection_blob_digest: string }>(
      'SELECT projection_blob_digest FROM model_step_projections WHERE run_id = ? AND step_index = ?'
    )
    .get(run.id, stepIndex)

  let deletedOldRefs = 0
  if (existing) {
    deletedOldRefs = db
      .prepare('DELETE FROM projection_blob_refs WHERE run_id = ? AND step_index = ?')
      .run(run.id, stepIndex).changes
  }

  const manifestBlob = blobs.putText(prepared.manifestJson, {
    encoding: 'json',
    txId,
    now
  })

  db.prepare(
    `INSERT INTO model_step_projections (
       run_id, step_index, session_id, turn_id, projection_blob_digest,
       model_id, provider_id, user_prompt_preview,
       estimated_input_tokens, budget_tokens, context_window, max_tokens, breakdown_json,
       block_count, tool_count, shortened_tool_results, archived_tool_inputs,
       snipped_count, folded_count, reclaimed_tokens,
       cache_stable_blocks, first_divergence_index, has_runtime_meter,
       thinking_effort, task_phase, wire_protocol, calibration_factor,
       idle_ttl_expired, tools_digest_changed, budget_exceeded,
       created_tx, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, step_index) DO UPDATE SET
       projection_blob_digest = excluded.projection_blob_digest,
       model_id = excluded.model_id,
       provider_id = excluded.provider_id,
       user_prompt_preview = excluded.user_prompt_preview,
       estimated_input_tokens = excluded.estimated_input_tokens,
       budget_tokens = excluded.budget_tokens,
       context_window = excluded.context_window,
       max_tokens = excluded.max_tokens,
       breakdown_json = excluded.breakdown_json,
       block_count = excluded.block_count,
       tool_count = excluded.tool_count,
       shortened_tool_results = excluded.shortened_tool_results,
       archived_tool_inputs = excluded.archived_tool_inputs,
       snipped_count = excluded.snipped_count,
       folded_count = excluded.folded_count,
       reclaimed_tokens = excluded.reclaimed_tokens,
       cache_stable_blocks = excluded.cache_stable_blocks,
       first_divergence_index = excluded.first_divergence_index,
       has_runtime_meter = excluded.has_runtime_meter,
       thinking_effort = excluded.thinking_effort,
       task_phase = excluded.task_phase,
       wire_protocol = excluded.wire_protocol,
       calibration_factor = excluded.calibration_factor,
       idle_ttl_expired = excluded.idle_ttl_expired,
       tools_digest_changed = excluded.tools_digest_changed,
       budget_exceeded = excluded.budget_exceeded,
       created_tx = excluded.created_tx,
       created_at = excluded.created_at`
  ).run(
    run.id,
    stepIndex,
    run.session_id,
    run.turn_id,
    manifestBlob.digest,
    prepared.modelId,
    prepared.providerId,
    prepared.userPromptPreview,
    prepared.estimatedInputTokens,
    prepared.budgetTokens,
    prepared.contextWindow,
    prepared.maxTokens,
    prepared.breakdownJson,
    prepared.blockCount,
    prepared.toolCount,
    prepared.shortenedToolResults,
    prepared.archivedToolInputs,
    prepared.snippedCount,
    prepared.foldedCount,
    prepared.reclaimedTokens,
    prepared.cacheStableBlocks,
    prepared.firstDivergenceIndex,
    prepared.hasRuntimeMeter,
    prepared.thinkingEffort,
    prepared.taskPhase,
    prepared.wireProtocol,
    prepared.calibrationFactor,
    prepared.idleTtlExpired,
    prepared.toolsDigestChanged,
    prepared.budgetExceeded,
    txId,
    now
  )

  // If the upsert kept the exact same blob digest, release the extra ref increment added by putText
  // (the AFTER UPDATE trigger only decrements when OLD.digest IS NOT NEW.digest).
  if (existing && existing.projection_blob_digest === manifestBlob.digest) {
    blobs.release(manifestBlob.digest)
  }

  if (prepared.referencedBlobs.size > 0) {
    const insertRef = db.prepare(
      'INSERT INTO projection_blob_refs (run_id, step_index, blob_digest) VALUES (?, ?, ?)'
    )
    for (const entry of prepared.referencedBlobs.values()) {
      const refBlob = blobs.putText(entry.text, {
        encoding: entry.encoding,
        txId,
        now
      })
      insertRef.run(run.id, stepIndex, refBlob.digest)
    }
  }

  const maxRetained = Math.max(
    1,
    Math.floor(options.maxRetainedSteps ?? MAX_STORED_PROJECTION_STEPS)
  )
  const countRow = db
    .prepare<[string], { count: number }>(
      'SELECT COUNT(*) AS count FROM model_step_projections WHERE session_id = ?'
    )
    .get(run.session_id)
  let prunedSteps = 0
  if (countRow && countRow.count > maxRetained) {
    prunedSteps = db
      .prepare(
        `DELETE FROM model_step_projections
         WHERE session_id = ?
           AND rowid NOT IN (
             SELECT rowid
             FROM model_step_projections
             WHERE session_id = ?
             ORDER BY created_at DESC, created_tx DESC, step_index DESC
             LIMIT ?
           )`
      )
      .run(run.session_id, run.session_id, maxRetained).changes
  }

  if (
    prunedSteps > 0 ||
    deletedOldRefs > 0 ||
    (existing !== undefined && existing.projection_blob_digest !== manifestBlob.digest)
  ) {
    blobs.pruneUnreferenced()
  }
}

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

function hydratePart(
  blobs: CasBlobStore,
  part: ManifestPart,
  textCache: Map<string, string>
): ContextProjectionPart | null {
  if (!('textBlobDigest' in part)) return part
  let hydratedText = textCache.get(part.textBlobDigest)
  if (hydratedText === undefined) {
    hydratedText = blobs.getText(part.textBlobDigest)
    if (hydratedText === undefined) return null
    textCache.set(part.textBlobDigest, hydratedText)
  }
  const hydrated: ContextProjectionPart = {
    type: part.type,
    text: hydratedText,
    rawBytes: part.rawBytes,
    projectedBytes: part.projectedBytes,
    estimatedTokens: part.estimatedTokens,
    transforms: part.transforms
  }
  if (part.toolCallId !== undefined) hydrated.toolCallId = part.toolCallId
  if (part.toolName !== undefined) hydrated.toolName = part.toolName
  if (part.isError !== undefined) hydrated.isError = part.isError
  if (part.truncated !== undefined) hydrated.truncated = part.truncated
  if (part.calibratedTokens !== undefined) hydrated.calibratedTokens = part.calibratedTokens
  if (part.originalTokens !== undefined) hydrated.originalTokens = part.originalTokens
  if (part.artifactHandle !== undefined) hydrated.artifactHandle = part.artifactHandle
  if (part.foldSpanKey !== undefined) hydrated.foldSpanKey = part.foldSpanKey
  if (part.redactedSecretsCount !== undefined) {
    hydrated.redactedSecretsCount = part.redactedSecretsCount
  }
  if (part.latchedFromPriorStep !== undefined) {
    hydrated.latchedFromPriorStep = part.latchedFromPriorStep
  }
  if (part.observationAgeSteps !== undefined) {
    hydrated.observationAgeSteps = part.observationAgeSteps
  }
  if (part.inHotWindow !== undefined) hydrated.inHotWindow = part.inHotWindow
  if (part.crusherDetail !== undefined) hydrated.crusherDetail = part.crusherDetail
  if (part.hasMemoryHints !== undefined) hydrated.hasMemoryHints = part.hasMemoryHints
  return hydrated
}

function hydrateProjectionEnvelope(
  blobs: CasBlobStore,
  envelope: StoredProjectionEnvelope
): ContextProjectionSnapshot | null {
  if (!('manifestVersion' in envelope)) {
    return envelope
  }

  let tools: ContextProjectionTool[]
  if (envelope.toolsBlobDigest !== undefined) {
    const toolsText = blobs.getText(envelope.toolsBlobDigest)
    if (toolsText === undefined) return null
    tools = ContextProjectionToolsSchema.parse(JSON.parse(toolsText))
  } else {
    tools = envelope.tools ?? []
  }

  const textCache = new Map<string, string>()
  const blocks: ContextProjectionBlock[] = []
  for (const block of envelope.blocks) {
    const parts: ContextProjectionPart[] = []
    for (const part of block.parts) {
      const hydratedPart = hydratePart(blobs, part, textCache)
      if (!hydratedPart) return null
      parts.push(hydratedPart)
    }
    blocks.push({ ...block, parts })
  }

  const snapshot: ContextProjectionSnapshot = {
    schemaVersion: envelope.schemaVersion,
    stepIndex: envelope.stepIndex,
    createdAt: envelope.createdAt,
    userPromptPreview: envelope.userPromptPreview,
    measurement: envelope.measurement,
    pipeline: envelope.pipeline,
    decisions: envelope.decisions,
    tools,
    blocks
  }
  if (envelope.runId !== undefined) snapshot.runId = envelope.runId
  if (envelope.turnOrdinal !== undefined) snapshot.turnOrdinal = envelope.turnOrdinal
  if (envelope.attempt !== undefined) snapshot.attempt = envelope.attempt
  if (envelope.modelId !== undefined) snapshot.modelId = envelope.modelId
  if (envelope.providerId !== undefined) snapshot.providerId = envelope.providerId
  if (envelope.reportedUsage !== undefined) snapshot.reportedUsage = envelope.reportedUsage
  return snapshot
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

type TruncatedPreviewText = {
  readonly text: string
  readonly truncated: boolean
}

function truncateSurrogateSafe(text: string, maxChars: number): TruncatedPreviewText {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = maxChars
  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
    end -= 1
  }
  return { text: text.slice(0, end), truncated: true }
}

/**
 * Reads a stored CAS artifact for a session, redacts all embedded secrets,
 * and caps the returned preview at `MAX_ARTIFACT_PREVIEW_CHARS`.
 */
function readArtifactPreview(
  artifacts: ArtifactHandleStore,
  sessionId: string,
  handle: string
): ContextProjectionArtifactPreview | null {
  let rawText: string | undefined
  try {
    rawText = artifacts.get(sessionId, handle)
  } catch {
    return null
  }
  if (rawText === undefined) return null
  const rawBytes = Buffer.byteLength(rawText, 'utf8')
  const redacted = redactSecrets(rawText)
  const preview = truncateSurrogateSafe(redacted.text, MAX_ARTIFACT_PREVIEW_CHARS)
  return {
    handle,
    text: preview.text,
    rawBytes,
    truncated: preview.truncated,
    redactedSecretsCount: redacted.redactedCount
  }
}

export {
  getSessionContextProjections,
  getStepContextProjectionDetail,
  MAX_ARTIFACT_PREVIEW_CHARS,
  MAX_STORED_PROJECTION_STEPS,
  PART_CAS_INLINE_MAX_BYTES,
  prepareStepContextProjection,
  readArtifactPreview,
  recordStepContextProjection
}
export type {
  PreparedStepContextProjection,
  PrepareStepContextProjectionContext,
  RecordStepContextProjectionOptions
}
