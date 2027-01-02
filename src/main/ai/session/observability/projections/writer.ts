import type { CasBlobStore } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type { ContextProjectionSnapshot } from '@mico/protocol'
import type { RunRow } from '../../persistence/event-log-types'
import {
  MAX_STORED_PROJECTION_STEPS,
  prepareStepContextProjection,
  type RecordStepContextProjectionOptions
} from './manifest'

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
          defaultProviderId: run.provider_id ?? null,
          toolsCache: options.toolsCache
        })

  const db = database.connection
  const now = prepared.createdAt
  const txId = beginTx(db, {
    sessionId: run.session_id,
    actor,
    op: 'record_step_context_projection',
    now
  })
  const existing = prepareCached<[string, number], { projection_blob_digest: string }>(
    db,
    'SELECT projection_blob_digest FROM model_step_projections WHERE run_id = ? AND step_index = ?'
  ).get(run.id, stepIndex)

  let deletedOldRefs = 0
  if (existing) {
    deletedOldRefs = prepareCached<[string, number]>(
      db,
      'DELETE FROM projection_blob_refs WHERE run_id = ? AND step_index = ?'
    ).run(run.id, stepIndex).changes
  }

  const manifestBlob = blobs.putText(prepared.manifestJson, {
    encoding: 'json',
    txId,
    now,
    precomputedDigest: prepared.manifestDigest
  })

  prepareCached<
    [
      string,
      number,
      string,
      string,
      string,
      string,
      string,
      string,
      number,
      number | null,
      number | null,
      number | null,
      string | null,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number | null,
      0 | 1,
      string | null,
      string | null,
      string | null,
      number | null,
      0 | 1,
      0 | 1,
      0 | 1,
      number,
      number
    ]
  >(
    db,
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
    const insertRef = prepareCached<[string, number, string]>(
      db,
      'INSERT INTO projection_blob_refs (run_id, step_index, blob_digest) VALUES (?, ?, ?)'
    )
    for (const [blobDigest, entry] of prepared.referencedBlobs.entries()) {
      const refBlob = blobs.putText(entry.text, {
        encoding: entry.encoding,
        txId,
        now,
        precomputedDigest: blobDigest
      })
      insertRef.run(run.id, stepIndex, refBlob.digest)
    }
  }

  const maxRetained = Math.max(
    1,
    Math.floor(options.maxRetainedSteps ?? MAX_STORED_PROJECTION_STEPS)
  )
  const countRow = prepareCached<[string], { count: number }>(
    db,
    'SELECT COUNT(*) AS count FROM model_step_projections WHERE session_id = ?'
  ).get(run.session_id)
  let prunedSteps = 0
  if (countRow && countRow.count > maxRetained) {
    prunedSteps = prepareCached<[string, string, number]>(
      db,
      `DELETE FROM model_step_projections
       WHERE session_id = ?
         AND rowid NOT IN (
           SELECT rowid
           FROM model_step_projections
           WHERE session_id = ?
           ORDER BY created_at DESC, created_tx DESC, step_index DESC
           LIMIT ?
         )`
    ).run(run.session_id, run.session_id, maxRetained).changes
  }

  if (
    prunedSteps > 0 ||
    deletedOldRefs > 0 ||
    (existing !== undefined && existing.projection_blob_digest !== manifestBlob.digest)
  ) {
    blobs.pruneUnreferenced()
  }
}

export { recordStepContextProjection }
