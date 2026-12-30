import { canonicalJson, canonicalJsonFromUnknown } from '@main/data/canonical-json'
import type { ArtifactHandleStore, CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ToolExecutionTrace } from '@mico/agent-core'
import { toStoredToolTrace } from '@mico/agent-runtime'
import { toolLabel } from '@mico/protocol'
import {
  assertDigestMatches,
  buildAgentStepDigestPayload,
  buildToolLedgerDigestPayload,
  buildToolTraceDigestPayload,
  digest
} from './event-integrity'
import {
  type AppendedNodeRecord,
  type AppendNodeInput,
  type ContextPayload,
  type ProviderUserMessage,
  type RunRow,
  type StoredToolTraceRow
} from './event-log-types'
import {
  type AgentStep,
  type StoredToolPresentationRef,
  stripToolTracePresentation,
  type ToolTraceSummary
} from './transcript'

interface EventLogWriterHost {
  readonly blobs: CasBlobStore
  readonly artifacts: ArtifactHandleStore
  now(): number
  isRunTerminal(runId: string): boolean
  getTurnContext(turnId: string): ProviderUserMessage[] | undefined
  appendNode(input: AppendNodeInput): AppendedNodeRecord
}

function writeToolTrace(
  database: SessionDatabase,
  host: EventLogWriterHost,
  run: RunRow,
  trace: ToolExecutionTrace,
  index?: number
): void {
  if (run.status !== 'running' || host.isRunTerminal(run.id)) return
  const db = database.connection
  const existing = prepareCached<[string, string, number | null, number | null]>(
    db,
    `SELECT id FROM tool_traces
     WHERE run_id = ? AND tool_call_id = ? AND (? IS NULL OR step_index = ?)
     LIMIT 1`
  ).get(run.id, trace.toolCallId, index ?? null, index ?? null)
  if (existing) return

  const stored = toStoredToolTrace(trace)
  const now = host.now()
  const blobs = host.blobs
  let presentationRef: StoredToolPresentationRef | undefined
  let presentationBlobDigest: string | null = null
  if (stored.presentation) {
    if (stored.presentation.type === 'edit') {
      const ref = blobs.putText(JSON.stringify(stored.presentation.edits), {
        encoding: 'json',
        now
      })
      presentationBlobDigest = ref.digest
      presentationRef = {
        type: 'edit',
        editsBlobDigest: ref.digest,
        isTruncated: stored.presentation.isTruncated
      }
    } else {
      const ref = blobs.putText(stored.presentation.content, { encoding: 'utf-8', now })
      presentationBlobDigest = ref.digest
      if (stored.presentation.type === 'write') {
        presentationRef = {
          type: 'write',
          contentBlobDigest: ref.digest,
          isTruncated: stored.presentation.isTruncated,
          operation: stored.presentation.operation
        }
      } else {
        presentationRef = {
          type: stored.presentation.type,
          contentBlobDigest: ref.digest,
          isTruncated: stored.presentation.isTruncated
        }
      }
    }
  }

  const compactMeta = stripToolTracePresentation(stored)
  const traceMetaJson = canonicalJsonFromUnknown(compactMeta)
  const presentationRefJson = presentationRef ? canonicalJsonFromUnknown(presentationRef) : null
  const stepIndexParam = index ?? null
  const payloadDigest = digest(
    buildToolTraceDigestPayload({
      stepIndex: stepIndexParam,
      traceMetaJson,
      presentationRefJson
    })
  )
  const appended = host.appendNode({
    sessionId: run.session_id,
    runId: run.id,
    turnId: run.turn_id,
    kind: 'tool_trace_recorded',
    payloadDigest,
    createdAt: now
  })
  const durationMs =
    compactMeta.durationMs ?? Math.max(0, compactMeta.finishedAt - compactMeta.startedAt)
  prepareCached<
    [
      string,
      string,
      string,
      number | null,
      string,
      number,
      string,
      string,
      string | null,
      number,
      string,
      string | null,
      string | null,
      string,
      number,
      number
    ]
  >(
    db,
    `INSERT INTO tool_traces (
       id, session_id, run_id, step_index, tool_call_id, session_sequence,
       tool_name, status, error_kind, duration_ms, trace_meta_json,
       presentation_ref_json, presentation_blob_digest, payload_digest,
       created_tx, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    appended.id,
    run.session_id,
    run.id,
    stepIndexParam,
    compactMeta.toolCallId,
    appended.sessionSequence,
    compactMeta.toolName,
    compactMeta.status,
    compactMeta.errorKind ?? null,
    durationMs,
    traceMetaJson,
    presentationRefJson,
    presentationBlobDigest,
    payloadDigest,
    appended.txId,
    appended.createdAt
  )

  // Backfill tool_ledger for callers that record traces without tool_execution_settled.
  const ledgerStepIndex = index ?? 0
  const existingLedger = prepareCached<[string, number, string]>(
    db,
    'SELECT 1 FROM tool_ledger WHERE run_id = ? AND step_index = ? AND tool_call_id = ?'
  ).get(run.id, ledgerStepIndex, compactMeta.toolCallId)
  if (!existingLedger) {
    const isDenied =
      compactMeta.errorKind === 'denied' ||
      trace.output ===
        `Permission denied by the user for ${trace.toolName}. The operation was not executed. Do not repeat this operation during this turn.`
    const outputBlob = blobs.putText(trace.output, {
      encoding: 'utf-8',
      txId: appended.txId,
      now: appended.createdAt
    })
    const ledgerDigest = digest(
      buildToolLedgerDigestPayload({
        stepIndex: ledgerStepIndex,
        toolCallId: compactMeta.toolCallId,
        toolName: compactMeta.toolName,
        isError: trace.isError,
        resultBlobDigest: outputBlob.digest,
        resultHandle: null,
        traceMetaJson
      })
    )
    const insertedLedger = prepareCached<
      [
        string,
        number,
        string,
        string,
        string,
        string,
        number,
        string | null,
        number,
        number,
        string,
        string,
        string,
        number,
        number,
        number,
        number,
        number
      ]
    >(
      db,
      `INSERT OR IGNORE INTO tool_ledger (
         run_id, step_index, tool_call_id, call_ordinal, session_id, turn_id,
         tool_name, state, is_error, error_kind, is_permission_denied,
         duration_ms, result_blob_digest, result_handle, trace_meta_json,
         payload_digest, settled_seq, started_at, settled_at, created_tx, updated_tx
       ) VALUES (?, ?, ?, 0, ?, ?, ?, 'settled', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      run.id,
      ledgerStepIndex,
      compactMeta.toolCallId,
      run.session_id,
      run.turn_id,
      compactMeta.toolName,
      trace.isError ? 1 : 0,
      compactMeta.errorKind ?? null,
      isDenied ? 1 : 0,
      durationMs,
      outputBlob.digest,
      traceMetaJson,
      ledgerDigest,
      appended.sessionSequence,
      compactMeta.startedAt,
      compactMeta.finishedAt,
      appended.txId,
      appended.txId
    )
    if (insertedLedger.changes === 0) blobs.release(outputBlob.digest)
  }
}

function writeAgentStep(
  database: SessionDatabase,
  host: EventLogWriterHost,
  run: RunRow,
  stored: AgentStep
): void {
  if (run.status !== 'running' || host.isRunTerminal(run.id)) return
  const db = database.connection
  const existing = prepareCached<[string, number], { source_kind: 'model_step' | 'agent_step' }>(
    db,
    'SELECT source_kind FROM model_steps WHERE run_id = ? AND step_index = ?'
  ).get(run.id, stored.index)
  if (existing) {
    if (existing.source_kind === 'model_step' && stored.continuationPrompt !== undefined) {
      prepareCached<[string, string, number]>(
        db,
        'UPDATE model_steps SET continuation_prompt = COALESCE(continuation_prompt, ?) WHERE run_id = ? AND step_index = ?'
      ).run(stored.continuationPrompt, run.id, stored.index)
    }
    return
  }

  const now = host.now()
  const blobs = host.blobs
  const artifacts = host.artifacts
  const assistantJson = canonicalJsonFromUnknown(stored.assistant)
  const continuationPrompt = stored.continuationPrompt ?? null
  const stepDigest = digest(
    buildAgentStepDigestPayload({
      stepIndex: stored.index,
      assistantJson,
      continuationPrompt
    })
  )
  const appended = host.appendNode({
    sessionId: run.session_id,
    runId: run.id,
    turnId: run.turn_id,
    kind: 'agent_step_recorded',
    payloadDigest: stepDigest,
    createdAt: now
  })
  const assistantBlob = blobs.putText(assistantJson, {
    encoding: 'json',
    txId: appended.txId,
    now: appended.createdAt
  })
  const toolCalls = stored.assistant.parts.filter((part) => part.type === 'tool-call')
  const continuationResponseId =
    stored.assistant.replay && 'responseId' in stored.assistant.replay
      ? stored.assistant.replay.responseId
      : null
  const insertedStep = prepareCached<
    [
      string,
      number,
      string,
      string,
      number,
      string,
      number,
      number,
      string | null,
      string | null,
      string | null,
      string,
      number,
      number
    ]
  >(
    db,
    `INSERT OR IGNORE INTO model_steps (
       run_id, step_index, source_kind, session_id, turn_id, session_sequence,
       assistant_blob_digest, has_tool_calls, tool_call_count,
       continuation_provider, continuation_response_id,
       continuation_prompt, payload_digest, created_tx, created_at
     ) VALUES (?, ?, 'agent_step', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    run.id,
    stored.index,
    run.session_id,
    run.turn_id,
    appended.sessionSequence,
    assistantBlob.digest,
    toolCalls.length > 0 ? 1 : 0,
    toolCalls.length,
    stored.assistant.replay?.provider ?? null,
    continuationResponseId,
    continuationPrompt,
    stepDigest,
    appended.txId,
    appended.createdAt
  )
  if (insertedStep.changes === 0) {
    blobs.release(assistantBlob.digest)
    return
  }

  const insertRecordedResult = prepareCached<
    [
      string,
      number,
      string,
      number,
      string,
      string,
      string,
      number,
      string,
      string,
      string,
      number,
      number,
      number
    ]
  >(
    db,
    `INSERT OR IGNORE INTO tool_ledger (
       run_id, step_index, tool_call_id, call_ordinal, session_id, turn_id,
       tool_name, state, is_error, result_blob_digest, result_handle,
       payload_digest, settled_seq, created_tx, updated_tx
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const [ordinal, result] of stored.toolResults.entries()) {
    const storedArtifact = artifacts.putText(run.session_id, result.output, {
      runId: run.id,
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      kind: result.isError ? 'tool_error' : 'tool_output',
      txId: appended.txId,
      now: appended.createdAt
    })
    blobs.retain(storedArtifact.blob.digest)
    const resultDigest = digest(
      buildToolLedgerDigestPayload({
        stepIndex: stored.index,
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        isError: result.isError,
        resultBlobDigest: storedArtifact.blob.digest,
        resultHandle: storedArtifact.handle,
        traceMetaJson: null
      })
    )
    const insertedResult = insertRecordedResult.run(
      run.id,
      stored.index,
      result.toolCallId,
      ordinal,
      run.session_id,
      run.turn_id,
      result.toolName,
      result.isError ? 1 : 0,
      storedArtifact.blob.digest,
      storedArtifact.handle,
      resultDigest,
      appended.sessionSequence,
      appended.txId,
      appended.txId
    )
    if (insertedResult.changes === 0) blobs.release(storedArtifact.blob.digest)
  }
}

function writeTurnContext(
  database: SessionDatabase,
  host: EventLogWriterHost,
  run: RunRow,
  context: ContextPayload
): void {
  const accepted = host.getTurnContext(run.turn_id)
  const contextJson = canonicalJsonFromUnknown(context)
  if (accepted !== undefined) {
    const acceptedJson = canonicalJsonFromUnknown({ messages: accepted })
    if (acceptedJson !== contextJson)
      throw new Error('Turn context was already accepted with different content.')
    return
  }
  if (run.status !== 'running' || host.isRunTerminal(run.id))
    throw new Error('Turn context cannot be accepted after the run ended.')

  const db = database.connection
  const now = host.now()
  const txId = beginTx(db, {
    sessionId: run.session_id,
    actor: 'runtime',
    op: 'turn_context_recorded',
    now
  })
  const contextDigest = digest(contextJson)
  const contextBlob = host.blobs.putText(contextJson, {
    encoding: 'json',
    txId,
    now,
    precomputedDigest: contextDigest
  })
  prepareCached<[string, string, string]>(
    db,
    'UPDATE turns SET turn_context_blob_digest = ?, turn_context_digest = ? WHERE id = ?'
  ).run(contextBlob.digest, contextDigest, run.turn_id)
  host.appendNode({
    sessionId: run.session_id,
    runId: run.id,
    turnId: run.turn_id,
    kind: 'turn_context_recorded',
    payloadDigest: contextDigest,
    blobDigest: contextBlob.digest,
    txId,
    createdAt: now
  })
}

function writeToolTraceSummary(
  database: SessionDatabase,
  host: EventLogWriterHost,
  run: Pick<RunRow, 'id' | 'session_id'> & { turn_id?: string }
): void {
  const rows = prepareCached<[string], StoredToolTraceRow>(
    database.connection,
    `SELECT step_index, session_sequence, tool_name, status,
            trace_meta_json, presentation_ref_json, payload_digest
     FROM tool_traces
     WHERE run_id = ?
     ORDER BY session_sequence ASC`
  ).all(run.id)
  for (const row of rows) {
    assertDigestMatches(
      buildToolTraceDigestPayload({
        stepIndex: row.step_index,
        traceMetaJson: row.trace_meta_json,
        presentationRefJson: row.presentation_ref_json
      }),
      row.payload_digest
    )
  }
  const succeeded = rows.filter((trace) => trace.status === 'completed').length
  const failed = rows.length - succeeded
  const names = [...new Set(rows.map((trace) => toolLabel(trace.tool_name)))]
  const summaryText =
    rows.length === 0
      ? 'No tools used.'
      : `${names.join(', ')} · ${succeeded} completed${failed ? `, ${failed} failed` : ''}.`
  const summary: ToolTraceSummary = {
    total: rows.length,
    succeeded,
    failed,
    summary: summaryText
  }
  host.appendNode({
    sessionId: run.session_id,
    runId: run.id,
    turnId: run.turn_id,
    kind: 'tool_trace_summary_recorded',
    payloadDigest: digest(canonicalJson({ summary })),
    meta: { summary }
  })
}

export type { EventLogWriterHost }
export { writeAgentStep, writeToolTrace, writeToolTraceSummary, writeTurnContext }
