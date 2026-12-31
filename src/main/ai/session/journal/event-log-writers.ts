import { canonicalJson, canonicalJsonFromUnknown } from '@main/data/canonical-json'
import type { CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ToolExecutionTrace } from '@mico/agent-core'
import { toStoredToolTrace } from '@mico/coding-agent'
import { toolLabel } from '@mico/protocol'
import {
  assertDigestMatches,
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
  type StoredToolPresentationRef,
  stripToolTracePresentation,
  type ToolTraceSummary
} from './transcript'

interface EventLogWriterHost {
  readonly blobs: CasBlobStore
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
export { writeToolTrace, writeToolTraceSummary, writeTurnContext }
