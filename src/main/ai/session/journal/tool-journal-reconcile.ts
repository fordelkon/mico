import { canonicalJson } from '@main/data/canonical-json'
import { computeArtifactHandle } from '@main/data/sessions/artifact-chunker'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import type { SessionEventLog } from '../persistence/event-log'
import { digest } from '../persistence/integrity'
import type { ReconciledToolExecution, ReconcileToolExecutionInput } from './tool-journal-types'

function reconcileToolLedgerEntry(
  database: SessionDatabase,
  log: SessionEventLog,
  input: ReconcileToolExecutionInput
): ReconciledToolExecution {
  const db = database.connection
  const row = db
    .prepare<
      [string, string, number, string],
      {
        run_id: string
        step_index: number
        tool_call_id: string
        session_id: string
        turn_id: string
        tool_name: string
        state: string
      }
    >(
      `SELECT run_id, step_index, tool_call_id, session_id, turn_id, tool_name, state
       FROM tool_ledger
       WHERE session_id = ? AND run_id = ? AND step_index = ? AND tool_call_id = ?`
    )
    .get(input.sessionId, input.runId, input.stepIndex, input.toolCallId)
  if (!row) throw new Error('Tool execution record does not exist.')
  if (row.state !== 'unknown_pending_reconcile' && row.state !== 'started') {
    throw new Error('Tool execution does not require reconciliation.')
  }

  const now = log.now()
  const actor = input.actor ?? 'user'
  const txId = beginTx(db, {
    sessionId: input.sessionId,
    actor,
    op: 'reconcile_tool_execution',
    now
  })
  const nextState: ReconciledToolExecution['state'] =
    input.outcome === 'completed'
      ? 'reconciled_completed'
      : input.outcome === 'failed'
        ? 'reconciled_failed'
        : 'reconciled_not_executed'
  const isError = input.outcome !== 'completed'

  let outputBlobDigest: string | null = null
  let artifactHandle: string | null = null
  if (input.output !== undefined) {
    const outputBlob = log.blobs.putText(input.output, {
      encoding: 'utf-8',
      txId,
      now
    })
    outputBlobDigest = outputBlob.digest
    artifactHandle = computeArtifactHandle(input.output)
    log.artifacts.put(input.sessionId, artifactHandle, input.output, {
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: row.tool_name,
      kind: isError ? 'tool_error' : 'tool_output',
      txId,
      now
    })
  }

  const evidenceJson = canonicalJson({
    note: input.note ?? null,
    actor,
    outcome: input.outcome
  })
  const reconcileDigest = digest(
    canonicalJson({
      runId: input.runId,
      stepIndex: input.stepIndex,
      toolCallId: input.toolCallId,
      state: nextState,
      note: input.note ?? null,
      outputBlobDigest
    })
  )

  db.prepare(
    `UPDATE tool_ledger
     SET state = ?,
         is_error = ?,
         result_blob_digest = COALESCE(?, result_blob_digest),
         result_handle = COALESCE(?, result_handle),
         reconciliation_evidence_json = ?,
         payload_digest = ?,
         reconciled_at = ?,
         reconciled_by = ?,
         updated_tx = ?
     WHERE run_id = ? AND step_index = ? AND tool_call_id = ?`
  ).run(
    nextState,
    isError ? 1 : 0,
    outputBlobDigest,
    artifactHandle,
    evidenceJson,
    reconcileDigest,
    now,
    actor,
    txId,
    input.runId,
    input.stepIndex,
    input.toolCallId
  )

  const appended = log.appendNode({
    sessionId: input.sessionId,
    runId: input.runId,
    turnId: row.turn_id,
    kind: 'tool_execution_reconciled',
    payloadDigest: reconcileDigest,
    blobDigest: outputBlobDigest,
    actor,
    txId,
    createdAt: now
  })
  db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, input.sessionId)

  log.recordAudit({
    txId,
    sessionId: input.sessionId,
    branchId: appended.branchId,
    runId: input.runId,
    actor,
    action: 'tool_execution_reconciled',
    targetKind: 'tool_call',
    targetId: input.toolCallId,
    details: {
      stepIndex: input.stepIndex,
      state: nextState,
      note: input.note ?? null
    },
    now
  })

  return {
    runId: input.runId,
    stepIndex: input.stepIndex,
    toolCallId: input.toolCallId,
    toolName: row.tool_name,
    state: nextState,
    isError,
    outputBlobDigest,
    artifactHandle,
    reconcileNote: input.note ?? null,
    reconciledAt: now,
    reconciledBy: actor
  }
}

export { reconcileToolLedgerEntry }
