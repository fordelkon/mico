import { canonicalJson } from '@main/data/canonical-json'
import { computeArtifactHandle } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import type {
  ModelStepAccepted,
  ToolExecutionSettled,
  ToolExecutionStarted
} from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { RECORD_TASK_PROGRESS, TaskProgressSchema, toStoredToolTrace } from '@mico/coding-agent'
import * as z from 'zod'
import {
  assertDigestMatches,
  buildModelStepDigestPayload,
  buildToolLedgerDigestPayload,
  digest,
  normalizeUsage,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type { RunRow, SessionEventLog } from './event-log'
import { reconcileToolLedgerEntry } from './tool-journal-reconcile'
import { replayToolJournalRun, verifyTurnSettlementDigests } from './tool-journal-replay'
import {
  isPermissionDeniedResult,
  type ModelStepRow,
  ModelStepUsageSchema,
  type ReconciledToolExecution,
  type ReconcileToolExecutionInput,
  type ReconcileToolOutcome,
  sha256Utf8,
  type ToolLedgerRow
} from './tool-journal-types'
import { stripToolTracePresentation } from './transcript'

class SessionToolJournal {
  constructor(
    private readonly database: SessionDatabase,
    private readonly log: SessionEventLog
  ) {}

  hasAcceptedSteps(runId: string): boolean {
    return Boolean(
      this.database.connection
        .prepare(
          "SELECT 1 FROM model_steps WHERE run_id = ? AND source_kind = 'model_step' LIMIT 1"
        )
        .get(runId)
    )
  }

  recordModelStep(run: RunRow, step: ModelStepAccepted): void {
    if (!Number.isInteger(step.index) || step.index < 1 || step.assistant.role !== 'assistant')
      throw new Error('Invalid model step.')
    if (run.status !== 'running')
      throw new Error('Tool journal cannot be written after the run ended.')
    // Usage is normalized here, at the journaling boundary, so invalid provider
    // counters can never enter persisted history. Absence stays absence.
    const parsedUsage =
      step.usage === undefined ? undefined : ModelStepUsageSchema.parse(step.usage)
    const usage = normalizeUsage(parsedUsage)
    const normalizedAssistant = z.json().parse(JSON.parse(JSON.stringify(step.assistant)))
    const assistantJson = canonicalJson(normalizedAssistant)
    const canonicalPayload = buildModelStepDigestPayload({
      stepIndex: step.index,
      assistantJson,
      usage
    })
    const payloadDigest = digest(canonicalPayload)

    const db = this.database.connection
    const blobs = this.log.blobs
    const existing = db
      .prepare<[string, number], ModelStepRow>(
        `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
                input_tokens, output_tokens, reasoning_tokens,
                cached_input_tokens, cache_write_tokens, total_tokens,
                continuation_prompt, payload_digest
         FROM model_steps
         WHERE run_id = ? AND step_index = ? AND source_kind = 'model_step'`
      )
      .get(run.id, step.index)
    if (existing) {
      const existingAssistantJson = readVerifiedBlob(blobs, existing.assistant_blob_digest)
      const existingCanonical = buildModelStepDigestPayload({
        stepIndex: existing.step_index,
        assistantJson: existingAssistantJson,
        usage: reconstructUsageFromRow(existing)
      })
      assertDigestMatches(existingCanonical, existing.payload_digest)
      if (existingCanonical !== canonicalPayload)
        throw new Error('Tool journal identity already has different content.')
      return
    }

    const appended = this.log.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'model_step_accepted',
      payloadDigest
    })
    const assistantBlob = blobs.putText(assistantJson, {
      encoding: 'json',
      txId: appended.txId,
      now: appended.createdAt
    })
    const toolCalls = step.assistant.parts.filter((part) => part.type === 'tool-call')
    const continuationResponseId =
      step.assistant.replay && 'responseId' in step.assistant.replay
        ? step.assistant.replay.responseId
        : null
    const insertedStep = db
      .prepare(
        `INSERT OR IGNORE INTO model_steps (
           run_id, step_index, source_kind, session_id, turn_id, session_sequence,
           assistant_blob_digest, has_tool_calls, tool_call_count,
           continuation_provider, continuation_response_id,
           input_tokens, output_tokens, reasoning_tokens,
           cached_input_tokens, cache_write_tokens, total_tokens,
           continuation_prompt, payload_digest, created_tx, created_at
         ) VALUES (?, ?, 'model_step', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        run.id,
        step.index,
        run.session_id,
        run.turn_id,
        appended.sessionSequence,
        assistantBlob.digest,
        toolCalls.length > 0 ? 1 : 0,
        toolCalls.length,
        step.assistant.replay?.provider ?? null,
        continuationResponseId,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.reasoningTokens ?? null,
        usage?.cachedInputTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        usage?.totalTokens ?? null,
        payloadDigest,
        appended.txId,
        appended.createdAt
      )
    if (insertedStep.changes === 0) blobs.release(assistantBlob.digest)

    const insertToolAccepted = db.prepare(
      `INSERT OR IGNORE INTO tool_ledger (
         run_id, step_index, tool_call_id, call_ordinal, session_id, turn_id,
         tool_name, args_blob_digest, args_sha256, state, created_tx, updated_tx
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)`
    )
    for (const [ordinal, call] of toolCalls.entries()) {
      const argsBlob = blobs.putText(call.argumentsJson, {
        encoding: 'json',
        txId: appended.txId,
        now: appended.createdAt
      })
      const inserted = insertToolAccepted.run(
        run.id,
        step.index,
        call.toolCallId,
        ordinal,
        run.session_id,
        run.turn_id,
        call.toolName,
        argsBlob.digest,
        sha256Utf8(call.argumentsJson),
        appended.txId,
        appended.txId
      )
      if (inserted.changes === 0) blobs.release(argsBlob.digest)
    }
  }

  recordStarted(run: RunRow, started: ToolExecutionStarted): void {
    this.assertCall(run.id, started.index, started.toolCallId)
    if (run.status !== 'running')
      throw new Error('Tool journal cannot be written after the run ended.')
    const db = this.database.connection
    const existing = db
      .prepare<[string, number, string], { started_seq: number | null; started_at: number | null }>(
        'SELECT started_seq, started_at FROM tool_ledger WHERE run_id = ? AND step_index = ? AND tool_call_id = ?'
      )
      .get(run.id, started.index, started.toolCallId)
    if (existing && existing.started_seq !== null) {
      if (existing.started_at !== started.startedAt)
        throw new Error('Tool journal identity already has different content.')
      return
    }

    const startedDigest = digest(
      canonicalJson({
        index: started.index,
        toolCallId: started.toolCallId,
        startedAt: started.startedAt
      })
    )
    const appended = this.log.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'tool_execution_started',
      payloadDigest: startedDigest
    })
    db.prepare(
      `UPDATE tool_ledger
       SET state = CASE WHEN state = 'accepted' THEN 'started' ELSE state END,
           started_at = ?,
           started_seq = ?,
           updated_tx = ?
       WHERE run_id = ? AND step_index = ? AND tool_call_id = ?`
    ).run(
      started.startedAt,
      appended.sessionSequence,
      appended.txId,
      run.id,
      started.index,
      started.toolCallId
    )
  }

  recordSettled(run: RunRow, settled: ToolExecutionSettled): void {
    const call = this.assertCall(run.id, settled.index, settled.result.toolCallId)
    const { result, trace } = settled
    if (
      call.toolName !== result.toolName ||
      trace.toolCallId !== result.toolCallId ||
      trace.toolName !== result.toolName ||
      trace.output !== result.output ||
      trace.isError !== result.isError
    )
      throw new Error('Tool settlement does not match the accepted call.')
    if (run.status !== 'running')
      throw new Error('Tool journal cannot be written after the run ended.')

    const outputBlobDigest = sha256Utf8(result.output)
    const artifactHandle = computeArtifactHandle(result.output)
    const compactTrace = stripToolTracePresentation(toStoredToolTrace(trace))
    const traceMetaJson = canonicalJson(z.json().parse(JSON.parse(JSON.stringify(compactTrace))))
    const canonicalPayload = buildToolLedgerDigestPayload({
      stepIndex: settled.index,
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      isError: result.isError,
      resultBlobDigest: outputBlobDigest,
      resultHandle: artifactHandle,
      traceMetaJson
    })
    const payloadDigest = digest(canonicalPayload)

    const db = this.database.connection
    const existing = db
      .prepare<[string, number, string], ToolLedgerRow>(
        `SELECT step_index, tool_call_id, call_ordinal, tool_name, state, is_error,
                result_blob_digest, result_handle, trace_meta_json,
                reconciliation_evidence_json, payload_digest, started_seq, started_at
         FROM tool_ledger
         WHERE run_id = ? AND step_index = ? AND tool_call_id = ?`
      )
      .get(run.id, settled.index, result.toolCallId)
    if (existing && existing.state === 'settled') {
      if (!existing.payload_digest)
        throw new Error('Runtime event payload digest does not match its stored value.')
      const existingCanonical = buildToolLedgerDigestPayload({
        stepIndex: existing.step_index,
        toolCallId: existing.tool_call_id,
        toolName: existing.tool_name,
        isError: existing.is_error === 1,
        resultBlobDigest: existing.result_blob_digest,
        resultHandle: existing.result_handle,
        traceMetaJson: existing.trace_meta_json
      })
      assertDigestMatches(existingCanonical, existing.payload_digest)
      if (existingCanonical === canonicalPayload) return
      throw new Error('Tool journal identity already has different content.')
    }

    const blobs = this.log.blobs
    const now = this.log.now()
    const appended = this.log.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'tool_execution_settled',
      payloadDigest,
      createdAt: now
    })
    const outputBlob = blobs.putText(result.output, {
      encoding: 'utf-8',
      txId: appended.txId,
      now: appended.createdAt
    })
    this.log.artifacts.put(run.session_id, artifactHandle, result.output, {
      runId: run.id,
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      kind: result.isError ? 'tool_error' : 'tool_output',
      txId: appended.txId,
      now: appended.createdAt
    })

    const isDenied = isPermissionDeniedResult(
      result.toolName,
      result.output,
      compactTrace.errorKind
    )
    const durationMs =
      compactTrace.durationMs ?? Math.max(0, compactTrace.finishedAt - compactTrace.startedAt)

    db.prepare(
      `INSERT INTO tool_ledger (
         run_id, step_index, tool_call_id, call_ordinal, session_id, turn_id,
         tool_name, state, is_error, error_kind, is_permission_denied,
         duration_ms, result_blob_digest, result_handle, trace_meta_json,
         payload_digest, settled_seq, started_at, settled_at, created_tx, updated_tx
       ) VALUES (?, ?, ?, 0, ?, ?, ?, 'settled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, step_index, tool_call_id) DO UPDATE SET
         tool_name = excluded.tool_name,
         state = 'settled',
         is_error = excluded.is_error,
         error_kind = excluded.error_kind,
         is_permission_denied = excluded.is_permission_denied,
         duration_ms = excluded.duration_ms,
         result_blob_digest = excluded.result_blob_digest,
         result_handle = excluded.result_handle,
         trace_meta_json = excluded.trace_meta_json,
         payload_digest = excluded.payload_digest,
         settled_seq = excluded.settled_seq,
         started_at = COALESCE(tool_ledger.started_at, excluded.started_at),
         settled_at = excluded.settled_at,
         updated_tx = excluded.updated_tx`
    ).run(
      run.id,
      settled.index,
      result.toolCallId,
      run.session_id,
      run.turn_id,
      result.toolName,
      result.isError ? 1 : 0,
      compactTrace.errorKind ?? null,
      isDenied ? 1 : 0,
      durationMs,
      outputBlob.digest,
      artifactHandle,
      traceMetaJson,
      payloadDigest,
      appended.sessionSequence,
      compactTrace.startedAt,
      compactTrace.finishedAt,
      appended.txId,
      appended.txId
    )

    if (result.toolName === RECORD_TASK_PROGRESS && !result.isError) {
      const task = TaskProgressSchema.safeParse(JSON.parse(result.output))
      if (task.success) {
        db.prepare(
          "UPDATE working_tasks SET status = 'superseded' WHERE session_id = ? AND branch_id = ? AND status = 'active'"
        ).run(run.session_id, appended.branchId)
        db.prepare(
          `INSERT INTO working_tasks (
             id, session_id, branch_id, run_id, session_sequence,
             goal, completed_json, next_json, blockers_json, status, created_tx, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        ).run(
          this.log.createId(),
          run.session_id,
          appended.branchId,
          run.id,
          appended.sessionSequence,
          task.data.goal,
          canonicalJson(task.data.completed),
          canonicalJson(task.data.next),
          canonicalJson(task.data.blockers),
          appended.txId,
          appended.createdAt
        )
      }
    }

    if (isDenied) {
      this.log.recordAudit({
        txId: appended.txId,
        sessionId: run.session_id,
        branchId: appended.branchId,
        runId: run.id,
        actor: 'policy',
        action: 'tool_permission_denied',
        targetKind: 'tool_call',
        targetId: result.toolCallId,
        details: { toolName: result.toolName, stepIndex: settled.index },
        now: appended.createdAt
      })
    }
  }

  /** Transitions all started-but-unsettled tool executions on a terminated run to `unknown_pending_reconcile`. */
  markUnsettledAsUnknown(runId: string, txId: number): number {
    const result = this.database.connection
      .prepare(
        `UPDATE tool_ledger
         SET state = 'unknown_pending_reconcile', updated_tx = ?
         WHERE run_id = ? AND state = 'started'`
      )
      .run(txId, runId)
    return result.changes
  }

  /** O(1) check backed by the `tool_ledger_turn_unknown` covering partial index. */
  hasUnknown(turnId: string): boolean {
    return Boolean(
      this.database.connection
        .prepare(
          `SELECT 1 FROM tool_ledger INDEXED BY tool_ledger_turn_unknown
           WHERE turn_id = ? AND state IN ('started', 'unknown_pending_reconcile')
           LIMIT 1`
        )
        .get(turnId)
    )
  }

  /** Verifies ADR-002 payload digests on settled tool ledger rows for a failed/interrupted turn during recovery inspection. */
  verifyTurnSettlementDigests(turnId: string): void {
    verifyTurnSettlementDigests(this.database, this.log.blobs, turnId)
  }

  reconcile(input: ReconcileToolExecutionInput): ReconciledToolExecution {
    return reconcileToolLedgerEntry(this.database, this.log, input)
  }

  replay(runId: string): ChatProviderMessage[] {
    return replayToolJournalRun(this.database, this.log, runId)
  }

  private assertCall(runId: string, index: number, callId: string) {
    const row = this.database.connection
      .prepare<[string, number], ModelStepRow>(
        `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
                input_tokens, output_tokens, reasoning_tokens,
                cached_input_tokens, cache_write_tokens, total_tokens,
                continuation_prompt, payload_digest
         FROM model_steps
         WHERE run_id = ? AND step_index = ? AND source_kind = 'model_step'`
      )
      .get(runId, index)
    if (!row) throw new Error('Tool execution has no accepted call.')
    const assistantJson = readVerifiedBlob(this.log.blobs, row.assistant_blob_digest)
    assertDigestMatches(
      buildModelStepDigestPayload({
        stepIndex: row.step_index,
        assistantJson,
        usage: reconstructUsageFromRow(row)
      }),
      row.payload_digest
    )
    // SAFETY: assistant_blob_digest stores a validated assistant ChatProviderMessage.
    const assistant = JSON.parse(assistantJson) as Extract<
      ChatProviderMessage,
      { role: 'assistant' }
    >
    const call = assistant.parts.find(
      (part) => part.type === 'tool-call' && part.toolCallId === callId
    )
    if (!call || call.type !== 'tool-call') throw new Error('Tool execution has no accepted call.')
    return call
  }
}

export type {
  ModelStepAccepted,
  ReconciledToolExecution,
  ReconcileToolExecutionInput,
  ReconcileToolOutcome,
  ToolExecutionSettled,
  ToolExecutionStarted
}
export { SessionToolJournal }
