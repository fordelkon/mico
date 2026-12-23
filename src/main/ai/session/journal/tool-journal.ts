import { createHash } from 'node:crypto'

import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import * as z from 'zod'
import type { SessionDatabase } from '@main/data/sessions/database'
import type {
  ModelStepAccepted,
  ToolExecutionStarted,
  ToolExecutionSettled
} from '@mico/agent-core'
import { canonicalJson } from '@main/data/canonical-json'
import { computeArtifactHandle } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import {
  assertDigestMatches,
  buildAgentStepDigestPayload,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolLedgerDigestPayload,
  digest,
  normalizeUsage,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type { RunRow, SessionEventLog } from './event-log'
import { stripToolTracePresentation, toReplayAssistant } from './transcript'
import {
  RECORD_TASK_PROGRESS,
  replayToolResults,
  TaskProgressSchema,
  toStoredToolTrace
} from '@mico/coding-agent'

type ReconcileToolOutcome = 'completed' | 'failed' | 'not_executed'

type ReconcileToolExecutionInput = {
  sessionId: string
  runId: string
  stepIndex: number
  toolCallId: string
  outcome: ReconcileToolOutcome
  output?: string
  note?: string
  actor?: string
}

type ReconciledToolExecution = {
  runId: string
  stepIndex: number
  toolCallId: string
  toolName: string
  state: 'reconciled_completed' | 'reconciled_failed' | 'reconciled_not_executed'
  isError: boolean
  outputBlobDigest: string | null
  artifactHandle: string | null
  reconcileNote: string | null
  reconciledAt: number
  reconciledBy: string
}

type ModelStepRow = {
  step_index: number
  source_kind: 'model_step' | 'agent_step'
  session_sequence: number
  assistant_blob_digest: string
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  cached_input_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
  continuation_prompt: string | null
  payload_digest: string
}

type ToolLedgerRow = {
  step_index: number
  tool_call_id: string
  call_ordinal: number
  tool_name: string
  state:
    | 'accepted'
    | 'started'
    | 'settled'
    | 'recorded'
    | 'unknown_pending_reconcile'
    | 'reconciled_completed'
    | 'reconciled_failed'
    | 'reconciled_not_executed'
  is_error: number | null
  result_blob_digest: string | null
  result_handle: string | null
  trace_meta_json: string | null
  reconciliation_evidence_json: string | null
  payload_digest: string | null
  started_seq: number | null
  started_at: number | null
}

type AppliedSteeringRow = {
  session_id: string
  id: string
  request_id: string
  text: string
  applied_seq: number
  payload_digest: string
}

/**
 * Normalized per-step provider usage. Every field is optional because providers
 * report what their protocol exposes; absent fields stay absent instead of
 * becoming zero.
 */
const ModelStepUsageSchema = z.object({
  cachedInputTokens: z.number().finite().nonnegative().optional(),
  cacheWriteTokens: z.number().finite().nonnegative().optional(),
  inputTokens: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().finite().nonnegative().optional(),
  reasoningTokens: z.number().finite().nonnegative().optional(),
  totalTokens: z.number().finite().nonnegative().optional()
})

const ReconciliationEvidenceSchema = z.object({
  note: z.string().nullable().optional(),
  actor: z.string().optional(),
  outcome: z.enum(['completed', 'failed', 'not_executed']).optional()
})

function sha256Utf8(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex')
}

function isPermissionDeniedResult(
  toolName: string,
  output: string,
  errorKind: string | undefined
): boolean {
  if (errorKind === 'denied') return true
  return (
    output ===
    `Permission denied by the user for ${toolName}. The operation was not executed. Do not repeat this operation during this turn.`
  )
}

function parseReconcileNote(evidenceJson: string | null): string | null {
  if (!evidenceJson) return null
  const parsed = ReconciliationEvidenceSchema.safeParse(JSON.parse(evidenceJson))
  return parsed.success ? (parsed.data.note ?? null) : null
}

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
    const rows = this.database.connection
      .prepare<[string], ToolLedgerRow>(
        `SELECT step_index, tool_call_id, call_ordinal, tool_name, state, is_error,
                result_blob_digest, result_handle, trace_meta_json,
                reconciliation_evidence_json, payload_digest, started_seq, started_at
         FROM tool_ledger
         WHERE turn_id = ? AND state = 'settled'`
      )
      .all(turnId)
    const blobs = this.log.blobs
    for (const row of rows) {
      if (!row.payload_digest)
        throw new Error('Runtime event payload digest does not match its stored value.')
      assertDigestMatches(
        buildToolLedgerDigestPayload({
          stepIndex: row.step_index,
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
          isError: row.is_error === 1,
          resultBlobDigest: row.result_blob_digest,
          resultHandle: row.result_handle,
          traceMetaJson: row.trace_meta_json
        }),
        row.payload_digest
      )
      if (row.result_blob_digest) {
        readVerifiedBlob(blobs, row.result_blob_digest)
      }
    }
  }

  reconcile(input: ReconcileToolExecutionInput): ReconciledToolExecution {
    const db = this.database.connection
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

    const now = this.log.now()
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
      const outputBlob = this.log.blobs.putText(input.output, {
        encoding: 'utf-8',
        txId,
        now
      })
      outputBlobDigest = outputBlob.digest
      artifactHandle = computeArtifactHandle(input.output)
      this.log.artifacts.put(input.sessionId, artifactHandle, input.output, {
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

    const appended = this.log.appendNode({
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

    this.log.recordAudit({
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

  replay(runId: string): ChatProviderMessage[] {
    const db = this.database.connection
    const blobs = this.log.blobs
    const stepRows = db
      .prepare<[string], ModelStepRow>(
        `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
                input_tokens, output_tokens, reasoning_tokens,
                cached_input_tokens, cache_write_tokens, total_tokens,
                continuation_prompt, payload_digest
         FROM model_steps
         WHERE run_id = ?
         ORDER BY session_sequence ASC`
      )
      .all(runId)

    const hasAccepted = stepRows.some((row) => row.source_kind === 'model_step')
    if (!hasAccepted) {
      return this.log.getRunReplaySteps(runId)
    }

    const ledgerRows = db
      .prepare<[string], ToolLedgerRow>(
        `SELECT step_index, tool_call_id, call_ordinal, tool_name, state, is_error,
                result_blob_digest, result_handle, trace_meta_json,
                reconciliation_evidence_json, payload_digest, started_seq, started_at
         FROM tool_ledger
         WHERE run_id = ?
         ORDER BY step_index ASC, call_ordinal ASC`
      )
      .all(runId)

    const settledByKey = new Map<string, ChatProviderToolResultPart>()
    const startedKeys = new Set<string>()
    const recordedByStep = new Map<number, ChatProviderToolResultPart[]>()

    for (const row of ledgerRows) {
      const key = `${row.step_index}:${row.tool_call_id}`
      if (
        row.started_seq !== null ||
        row.state === 'started' ||
        row.state === 'unknown_pending_reconcile'
      ) {
        startedKeys.add(key)
      }
      if (row.state === 'settled') {
        if (!row.payload_digest || !row.result_blob_digest)
          throw new Error('Runtime event payload digest does not match its stored value.')
        assertDigestMatches(
          buildToolLedgerDigestPayload({
            stepIndex: row.step_index,
            toolCallId: row.tool_call_id,
            toolName: row.tool_name,
            isError: row.is_error === 1,
            resultBlobDigest: row.result_blob_digest,
            resultHandle: row.result_handle,
            traceMetaJson: row.trace_meta_json
          }),
          row.payload_digest
        )
        const output = readVerifiedBlob(blobs, row.result_blob_digest)
        if (!settledByKey.has(key)) {
          settledByKey.set(key, {
            type: 'tool-result',
            toolCallId: row.tool_call_id,
            toolName: row.tool_name,
            output,
            isError: row.is_error === 1
          })
        }
      } else if (row.state === 'recorded') {
        if (!row.payload_digest || !row.result_blob_digest)
          throw new Error('Runtime event payload digest does not match its stored value.')
        assertDigestMatches(
          buildToolLedgerDigestPayload({
            stepIndex: row.step_index,
            toolCallId: row.tool_call_id,
            toolName: row.tool_name,
            isError: row.is_error === 1,
            resultBlobDigest: row.result_blob_digest,
            resultHandle: row.result_handle,
            traceMetaJson: row.trace_meta_json
          }),
          row.payload_digest
        )
        const output = readVerifiedBlob(blobs, row.result_blob_digest)
        const list = recordedByStep.get(row.step_index) ?? []
        list.push({
          type: 'tool-result',
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
          output,
          isError: row.is_error === 1
        })
        recordedByStep.set(row.step_index, list)
      } else if (
        row.state === 'reconciled_completed' ||
        row.state === 'reconciled_failed' ||
        row.state === 'reconciled_not_executed'
      ) {
        if (settledByKey.has(key)) continue
        const hydratedOutput = row.result_blob_digest
          ? readVerifiedBlob(blobs, row.result_blob_digest)
          : undefined
        const reconcileNote = parseReconcileNote(row.reconciliation_evidence_json)
        const fallbackOutput =
          reconcileNote ??
          (row.state === 'reconciled_completed'
            ? 'Tool execution was reconciled as completed.'
            : row.state === 'reconciled_failed'
              ? 'Tool execution was reconciled as failed.'
              : 'Tool execution was reconciled as not executed.')
        settledByKey.set(key, {
          type: 'tool-result',
          toolCallId: row.tool_call_id,
          toolName: row.tool_name,
          output: hydratedOutput ?? fallbackOutput,
          isError: row.is_error === 1 || row.state !== 'reconciled_completed'
        })
      }
    }

    const steeringRows = db
      .prepare<[string], AppliedSteeringRow>(
        `SELECT session_id, id, request_id, text, applied_seq, payload_digest
         FROM turn_steering
         WHERE run_id = ? AND status = 'applied' AND applied_seq IS NOT NULL
         ORDER BY applied_seq ASC`
      )
      .all(runId)

    type TimelineEntry =
      | {
          seq: number
          kind: 'model_step'
          stepIndex: number
          assistant: Extract<ChatProviderMessage, { role: 'assistant' }>
          continuationPrompt: string | null
        }
      | {
          seq: number
          kind: 'agent_step'
          stepIndex: number
          assistant: Extract<ChatProviderMessage, { role: 'assistant' }>
          continuationPrompt: string | null
        }
      | {
          seq: number
          kind: 'steering_applied'
          text: string
        }

    const timeline: TimelineEntry[] = []
    for (const row of stepRows) {
      const assistantJson = readVerifiedBlob(blobs, row.assistant_blob_digest)
      if (row.source_kind === 'model_step') {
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
        timeline.push({
          seq: row.session_sequence,
          kind: 'model_step',
          stepIndex: row.step_index,
          assistant,
          continuationPrompt: row.continuation_prompt
        })
      } else {
        assertDigestMatches(
          buildAgentStepDigestPayload({
            stepIndex: row.step_index,
            assistantJson,
            continuationPrompt: row.continuation_prompt
          }),
          row.payload_digest
        )
        // SAFETY: assistant_blob_digest stores a validated assistant ChatProviderMessage.
        const assistant = JSON.parse(assistantJson) as Extract<
          ChatProviderMessage,
          { role: 'assistant' }
        >
        timeline.push({
          seq: row.session_sequence,
          kind: 'agent_step',
          stepIndex: row.step_index,
          assistant,
          continuationPrompt: row.continuation_prompt
        })
      }
    }

    for (const item of steeringRows) {
      assertDigestMatches(
        buildSteeringDigestPayload({
          sessionId: item.session_id,
          requestId: item.request_id,
          id: item.id,
          text: item.text
        }),
        item.payload_digest
      )
      timeline.push({
        seq: item.applied_seq,
        kind: 'steering_applied',
        text: item.text
      })
    }

    timeline.sort((left, right) => left.seq - right.seq)

    const messages: ChatProviderMessage[] = []
    for (const entry of timeline) {
      if (entry.kind === 'steering_applied') {
        messages.push({ role: 'user', parts: [{ type: 'text', text: entry.text }] })
        continue
      }
      messages.push(toReplayAssistant(entry.assistant))
      const results: ChatProviderToolResultPart[] =
        entry.kind === 'agent_step'
          ? (recordedByStep.get(entry.stepIndex) ?? [])
          : replayToolResults(entry.assistant, (id) => {
              const key = `${entry.stepIndex}:${id}`
              return { started: startedKeys.has(key), result: settledByKey.get(key) }
            })
      if (results.length) messages.push({ role: 'tool', parts: results })
      if (entry.continuationPrompt)
        messages.push({ role: 'user', parts: [{ type: 'text', text: entry.continuationPrompt }] })
    }
    return messages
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
  ReconcileToolExecutionInput,
  ReconcileToolOutcome,
  ReconciledToolExecution,
  ToolExecutionSettled,
  ToolExecutionStarted
}
export { SessionToolJournal }
