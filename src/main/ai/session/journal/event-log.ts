import { canonicalJson } from '@main/data/canonical-json'
import { visibleRuns } from '@main/data/sessions/branch-history'
import { ArtifactHandleStore, CasBlobStore, type CasJsonValue } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import { type CheckpointEvents, SessionCheckpoints } from './checkpoints'
import {
  assertDigestMatches,
  assertPayloadDigest,
  buildAgentStepDigestPayload,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolLedgerDigestPayload,
  buildToolTraceDigestPayload,
  digest,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import {
  toolLabel,
  type ChatMessage,
  type ExecutionProfileSnapshot
} from '@mico/coding-agent/contracts'
import * as z from 'zod'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  type InterruptedDisplayEntry,
  restoreInterruptedReply,
  type TaskProgress,
  TaskProgressSchema,
  toProviderReplayContext,
  toStoredToolTrace,
  toToolTracePart
} from '@mico/coding-agent'
import type { ToolExecutionTrace } from '@mico/agent-core'
import {
  type AgentStep,
  assembleReplaySteps,
  hydrateToolTraceRecord,
  parseVisibleMessage,
  type StoredToolPresentationRef,
  stripToolTracePresentation,
  type ToolTraceSummary,
  type VisibleMessage,
  visibleMessage
} from './transcript'

import type { ProviderUserMessage } from '@mico/coding-agent'

const ContextPayloadSchema = z.object({
  messages: z.array(
    z.object({
      role: z.literal('user'),
      parts: z.array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({
            type: z.literal('reasoning'),
            text: z.string(),
            providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
          })
        ])
      ),
      providerMetadata: z.record(z.string(), z.record(z.string(), z.json())).optional()
    })
  )
})

type SessionNodeKind =
  | keyof CheckpointEvents
  | 'run_started'
  | 'user_message_recorded'
  | 'turn_context_recorded'
  | 'model_request_started'
  | 'model_step_accepted'
  | 'agent_step_recorded'
  | 'tool_execution_started'
  | 'tool_execution_settled'
  | 'tool_execution_reconciled'
  | 'tool_trace_recorded'
  | 'tool_trace_summary_recorded'
  | 'assistant_output_snapshot'
  | 'assistant_output_finalized'
  | 'steering_received'
  | 'steering_applied'
  | 'run_completed'
  | 'run_failed'
  | 'run_cancelled'

type AppendedNodeRecord = {
  id: string
  sessionSequence: number
  txId: number
  branchId: string
  createdAt: number
}

type AppendNodeInput = {
  sessionId: string
  runId?: string | null
  turnId?: string | null
  kind: SessionNodeKind
  payloadDigest: string
  blobDigest?: string | null
  ownedBlobDigest?: string | null
  meta?: CasJsonValue
  actor?: string
  id?: string
  txId?: number
  createdAt?: number
}

type AuditRecordInput = {
  txId: number
  sessionId?: string | null
  branchId?: string | null
  runId?: string | null
  actor: string
  action: string
  targetKind?: string | null
  targetId?: string | null
  details?: CasJsonValue
  now?: number
}

/** Complete `runs` table row; runtime methods need its persistence identity and lifecycle state. */
type RunRow = {
  id: string
  session_id: string
  turn_id: string
  attempt: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  branch_id?: string
  request_id?: string
  provider_id?: string
  model_id?: string
  retry_source_run_id?: string | null
  lease_epoch?: number | null
  started_seq?: number | null
  terminal_seq?: number | null
  request_started_at?: number | null
  final_message_blob_digest?: string | null
  final_message_digest?: string | null
  final_message_kind?: 'finalized' | 'snapshot' | null
  failure_json?: string | null
}

type EventLogDependencies = {
  database: SessionDatabase
  createId: () => string
  now: () => number
}

type TurnTranscriptRow = {
  id: string
  ordinal: number
  user_message_blob_digest: string | null
  user_message_digest: string | null
}

type RunTranscriptRow = {
  id: string
  turn_id: string
  attempt: number
  status: RunRow['status']
  final_message_blob_digest: string | null
  final_message_digest: string | null
  final_message_kind: 'finalized' | 'snapshot' | null
}

type StoredToolTraceRow = {
  step_index: number | null
  session_sequence: number
  tool_name: string
  status: 'completed' | 'failed'
  trace_meta_json: string
  presentation_ref_json: string | null
  payload_digest: string
}

type StoredStepRow = {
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

type RecordedToolResultRow = {
  step_index: number
  tool_call_id: string
  tool_name: string
  is_error: number | null
  result_blob_digest: string | null
  result_handle: string | null
  trace_meta_json: string | null
  payload_digest: string | null
}

type TaskProgressLedgerRow = {
  step_index: number
  tool_call_id: string
  tool_name: string
  is_error: number | null
  result_blob_digest: string | null
  result_handle: string | null
  trace_meta_json: string | null
  payload_digest: string | null
  settled_seq: number
}

function serializeJson(value: CasJsonValue): string {
  return canonicalJson(z.json().parse(JSON.parse(JSON.stringify(value))))
}

/** Internal session journal backed purely by MVCC + CAS normalized tables. */
class SessionEventLog {
  readonly checkpoints: SessionCheckpoints

  constructor(private readonly dependencies: EventLogDependencies) {
    this.checkpoints = new SessionCheckpoints(dependencies.database, (input) => {
      const appended = this.appendNode({
        sessionId: input.run.session_id,
        runId: input.run.id,
        kind: input.kind,
        payloadDigest: input.payloadDigest,
        actor: 'compactor',
        meta: { throughSequence: input.throughSequence }
      })
      this.recordAudit({
        txId: appended.txId,
        sessionId: input.run.session_id,
        branchId: appended.branchId,
        runId: input.run.id,
        actor: 'compactor',
        action: input.kind,
        targetKind:
          input.kind === 'context_checkpoint_recorded' ? 'checkpoint' : 'compaction_notice',
        targetId: appended.id,
        details: { throughSequence: input.throughSequence },
        now: appended.createdAt
      })
      return appended
    })
  }

  get blobs(): CasBlobStore {
    return new CasBlobStore(this.dependencies.database.connection)
  }

  get artifacts(): ArtifactHandleStore {
    return new ArtifactHandleStore(this.dependencies.database.connection, this.blobs)
  }

  createId(): string {
    return this.dependencies.createId()
  }

  now(): number {
    return this.dependencies.now()
  }

  getActiveBranchId(sessionId: string): string {
    const row = this.dependencies.database.connection
      .prepare<[string], { active_branch_id: string }>(
        'SELECT active_branch_id FROM sessions WHERE id = ?'
      )
      .get(sessionId)
    return row?.active_branch_id ?? 'main'
  }

  recordAudit(input: AuditRecordInput): void {
    const db = this.dependencies.database.connection
    const now = input.now ?? this.dependencies.now()
    const detailsJson = input.details === undefined ? '{}' : serializeJson(input.details)
    const prev = db
      .prepare<[], { entry_hash: string }>(
        'SELECT entry_hash FROM audit_journal ORDER BY rowid DESC LIMIT 1'
      )
      .get()
    const prevHash = prev?.entry_hash ?? null
    const entryHash = digest(
      canonicalJson({
        prevHash,
        txId: input.txId,
        sessionId: input.sessionId ?? null,
        branchId: input.branchId ?? null,
        runId: input.runId ?? null,
        actor: input.actor,
        action: input.action,
        targetKind: input.targetKind ?? null,
        targetId: input.targetId ?? null,
        detailsJson,
        createdAt: now
      })
    )
    db.prepare(
      `INSERT INTO audit_journal (
         id, tx_id, session_id, branch_id, run_id, actor, action,
         target_kind, target_id, details_json, prev_hash, entry_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      this.dependencies.createId(),
      input.txId,
      input.sessionId ?? null,
      input.branchId ?? null,
      input.runId ?? null,
      input.actor,
      input.action,
      input.targetKind ?? null,
      input.targetId ?? null,
      detailsJson,
      prevHash,
      entryHash,
      now
    )
  }

  appendNode(input: AppendNodeInput): AppendedNodeRecord {
    const db = this.dependencies.database.connection
    const id = input.id ?? this.dependencies.createId()
    const createdAt = input.createdAt ?? this.dependencies.now()
    const txId =
      input.txId ??
      beginTx(db, {
        sessionId: input.sessionId,
        actor: input.actor ?? 'runtime',
        op: input.kind,
        now: createdAt
      })
    const branchId = this.getActiveBranchId(input.sessionId)
    const turnId =
      input.turnId !== undefined
        ? input.turnId
        : input.runId
          ? (db
              .prepare<[string], { turn_id: string }>('SELECT turn_id FROM runs WHERE id = ?')
              .get(input.runId)?.turn_id ?? null)
          : null

    const branchHead = db
      .prepare<[string, string], { head_node_id: string | null }>(
        'SELECT head_node_id FROM session_branches WHERE session_id = ? AND id = ?'
      )
      .get(input.sessionId, branchId)
    if (!branchHead) {
      db.prepare(
        `INSERT OR IGNORE INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?)`
      ).run(branchId, input.sessionId, branchId, txId, createdAt)
    }

    const blobDigest = input.ownedBlobDigest ?? input.blobDigest ?? null
    if (input.blobDigest && !input.ownedBlobDigest) {
      this.blobs.retain(input.blobDigest)
    }
    const metaJson = input.meta === undefined ? null : serializeJson(input.meta)

    // appendNode runs inside an IMMEDIATE transaction, so sequence allocation is atomic.
    const inserted = db
      .prepare<
        [
          string,
          string,
          string,
          string | null,
          number,
          string,
          string | null,
          string | null,
          string | null,
          string,
          string | null,
          number,
          string
        ],
        { session_sequence: number }
      >(
        `INSERT INTO session_nodes (
           id, session_id, branch_id, parent_node_id, session_sequence,
           tx_id, kind, run_id, turn_id, payload_blob_digest, payload_digest,
           meta_json, created_at
         )
         SELECT ?, ?, ?, ?, COALESCE(MAX(session_sequence), 0) + 1,
                ?, ?, ?, ?, ?, ?, ?, ?
         FROM session_nodes
         WHERE session_id = ?
         RETURNING session_sequence`
      )
      .get(
        id,
        input.sessionId,
        branchId,
        branchHead?.head_node_id ?? null,
        txId,
        input.kind,
        input.runId ?? null,
        turnId,
        blobDigest,
        input.payloadDigest,
        metaJson,
        createdAt,
        input.sessionId
      )
    if (!inserted) throw new Error('Failed to append session node.')

    db.prepare('UPDATE session_branches SET head_node_id = ? WHERE session_id = ? AND id = ?').run(
      id,
      input.sessionId,
      branchId
    )
    db.prepare('UPDATE sessions SET head_tx_id = ? WHERE id = ?').run(txId, input.sessionId)

    return {
      id,
      sessionSequence: inserted.session_sequence,
      txId,
      branchId,
      createdAt
    }
  }

  recordToolTrace(run: RunRow, trace: ToolExecutionTrace, index?: number): void {
    if (run.status !== 'running' || this.isRunTerminal(run.id)) return
    const db = this.dependencies.database.connection
    const existing = db
      .prepare(
        `SELECT id FROM tool_traces
         WHERE run_id = ? AND tool_call_id = ? AND (? IS NULL OR step_index = ?)
         LIMIT 1`
      )
      .get(run.id, trace.toolCallId, index ?? null, index ?? null)
    if (existing) return

    const stored = toStoredToolTrace(trace)
    const now = this.dependencies.now()
    const blobs = this.blobs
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
    const traceMetaJson = serializeJson(z.json().parse(JSON.parse(JSON.stringify(compactMeta))))
    const presentationRefJson = presentationRef
      ? serializeJson(z.json().parse(JSON.parse(JSON.stringify(presentationRef))))
      : null
    const stepIndexParam = index ?? null
    const payloadDigest = digest(
      buildToolTraceDigestPayload({
        stepIndex: stepIndexParam,
        traceMetaJson,
        presentationRefJson
      })
    )
    const appended = this.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'tool_trace_recorded',
      payloadDigest,
      createdAt: now
    })
    const durationMs =
      compactMeta.durationMs ?? Math.max(0, compactMeta.finishedAt - compactMeta.startedAt)
    db.prepare(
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
    const existingLedger = db
      .prepare('SELECT 1 FROM tool_ledger WHERE run_id = ? AND step_index = ? AND tool_call_id = ?')
      .get(run.id, ledgerStepIndex, compactMeta.toolCallId)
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
      const insertedLedger = db
        .prepare(
          `INSERT OR IGNORE INTO tool_ledger (
             run_id, step_index, tool_call_id, call_ordinal, session_id, turn_id,
             tool_name, state, is_error, error_kind, is_permission_denied,
             duration_ms, result_blob_digest, result_handle, trace_meta_json,
             payload_digest, settled_seq, started_at, settled_at, created_tx, updated_tx
           ) VALUES (?, ?, ?, 0, ?, ?, ?, 'settled', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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

  recordAgentStep(run: RunRow, stored: AgentStep): void {
    if (run.status !== 'running' || this.isRunTerminal(run.id)) return
    const db = this.dependencies.database.connection
    const existing = db
      .prepare<[string, number], { source_kind: 'model_step' | 'agent_step' }>(
        'SELECT source_kind FROM model_steps WHERE run_id = ? AND step_index = ?'
      )
      .get(run.id, stored.index)
    if (existing) {
      if (existing.source_kind === 'model_step' && stored.continuationPrompt !== undefined) {
        db.prepare(
          'UPDATE model_steps SET continuation_prompt = COALESCE(continuation_prompt, ?) WHERE run_id = ? AND step_index = ?'
        ).run(stored.continuationPrompt, run.id, stored.index)
      }
      return
    }

    const now = this.dependencies.now()
    const blobs = this.blobs
    const artifacts = this.artifacts
    const normalizedAssistant = z.json().parse(JSON.parse(JSON.stringify(stored.assistant)))
    const assistantJson = canonicalJson(normalizedAssistant)
    const continuationPrompt = stored.continuationPrompt ?? null
    const stepDigest = digest(
      buildAgentStepDigestPayload({
        stepIndex: stored.index,
        assistantJson,
        continuationPrompt
      })
    )
    const appended = this.appendNode({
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
    const insertedStep = db
      .prepare(
        `INSERT OR IGNORE INTO model_steps (
           run_id, step_index, source_kind, session_id, turn_id, session_sequence,
           assistant_blob_digest, has_tool_calls, tool_call_count,
           continuation_provider, continuation_response_id,
           continuation_prompt, payload_digest, created_tx, created_at
         ) VALUES (?, ?, 'agent_step', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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

    const insertRecordedResult = db.prepare(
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

  recordTurnContext(run: RunRow, context: z.infer<typeof ContextPayloadSchema>): void {
    const accepted = this.getTurnContext(run.turn_id)
    const contextJson = serializeJson(z.json().parse(JSON.parse(JSON.stringify(context))))
    if (accepted !== undefined) {
      const acceptedJson = serializeJson(
        z.json().parse(JSON.parse(JSON.stringify({ messages: accepted })))
      )
      if (acceptedJson !== contextJson)
        throw new Error('Turn context was already accepted with different content.')
      return
    }
    if (run.status !== 'running' || this.isRunTerminal(run.id))
      throw new Error('Turn context cannot be accepted after the run ended.')

    const db = this.dependencies.database.connection
    const now = this.dependencies.now()
    const txId = beginTx(db, {
      sessionId: run.session_id,
      actor: 'runtime',
      op: 'turn_context_recorded',
      now
    })
    const contextDigest = digest(contextJson)
    const contextBlob = this.blobs.putText(contextJson, { encoding: 'json', txId, now })
    db.prepare(
      'UPDATE turns SET turn_context_blob_digest = ?, turn_context_digest = ? WHERE id = ?'
    ).run(contextBlob.digest, contextDigest, run.turn_id)
    this.appendNode({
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

  markRequestStarted(run: RunRow): void {
    if (run.status !== 'running' || this.isRunTerminal(run.id)) return
    const db = this.dependencies.database.connection
    const existing = db
      .prepare<[string], { request_started_at: number | null }>(
        'SELECT request_started_at FROM runs WHERE id = ?'
      )
      .get(run.id)
    if (existing && existing.request_started_at !== null) return
    const now = this.dependencies.now()
    db.prepare('UPDATE runs SET request_started_at = ? WHERE id = ?').run(now, run.id)
    this.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'model_request_started',
      payloadDigest: digest('{}'),
      createdAt: now
    })
  }

  readLatestTaskProgress(sessionId: string, coveredThrough?: number): TaskProgress | null {
    const db = this.dependencies.database.connection
    const latestTask = db
      .prepare<[string], TaskProgressLedgerRow>(
        `SELECT step_index, tool_call_id, tool_name, is_error,
                result_blob_digest, result_handle, trace_meta_json,
                payload_digest, settled_seq
         FROM tool_ledger INDEXED BY tool_ledger_task_progress
         WHERE run_id IN (${visibleRuns})
           AND tool_name = 'RecordTaskProgress'
           AND is_error = 0
           AND state = 'settled'
         ORDER BY settled_seq DESC
         LIMIT 1`
      )
      .get(sessionId)

    if (coveredThrough !== undefined) {
      // Applied corrections can change the goal. Retire earlier automatic reminders,
      // but keep the last saved handoff available for an explicit historical read.
      const latestSteering = db
        .prepare<[string], { applied_seq: number }>(
          `SELECT applied_seq
           FROM turn_steering
           WHERE run_id IN (${visibleRuns}) AND status = 'applied' AND applied_seq IS NOT NULL
           ORDER BY applied_seq DESC
           LIMIT 1`
        )
        .get(sessionId)
      if (latestSteering && (!latestTask || latestSteering.applied_seq > latestTask.settled_seq))
        return null
      // A newer handoff supersedes the old one, even if the newer run cannot be replayed.
      if (!latestTask || latestTask.settled_seq > coveredThrough) return null
    } else if (!latestTask) {
      return null
    }

    if (!latestTask.payload_digest || !latestTask.result_blob_digest) {
      throw new Error('Runtime event payload digest does not match its stored value.')
    }
    assertDigestMatches(
      buildToolLedgerDigestPayload({
        stepIndex: latestTask.step_index,
        toolCallId: latestTask.tool_call_id,
        toolName: latestTask.tool_name,
        isError: latestTask.is_error === 1,
        resultBlobDigest: latestTask.result_blob_digest,
        resultHandle: latestTask.result_handle,
        traceMetaJson: latestTask.trace_meta_json
      }),
      latestTask.payload_digest
    )
    const output = readVerifiedBlob(this.blobs, latestTask.result_blob_digest)
    return TaskProgressSchema.parse(JSON.parse(output))
  }

  findLatestRunByStartOrder(
    sessionId: string
  ): (RunRow & { failure_json: string | null }) | undefined {
    return this.dependencies.database.connection
      .prepare<[string], RunRow & { failure_json: string | null }>(
        `SELECT * FROM runs
         WHERE id IN (${visibleRuns}) AND started_seq IS NOT NULL
         ORDER BY started_seq DESC LIMIT 1`
      )
      .get(sessionId)
  }

  getTranscript(sessionId: string): VisibleMessage[] {
    const db = this.dependencies.database.connection
    const blobs = this.blobs
    const turns = db
      .prepare<[string], TurnTranscriptRow>(
        `SELECT id, ordinal, user_message_blob_digest, user_message_digest
         FROM turns
         WHERE id IN (SELECT turn_id FROM runs WHERE id IN (${visibleRuns}))
         ORDER BY ordinal ASC`
      )
      .all(sessionId)
    const runs = db
      .prepare<[string], RunTranscriptRow>(
        `SELECT id, turn_id, attempt, status,
                final_message_blob_digest, final_message_digest, final_message_kind
         FROM runs
         WHERE id IN (${visibleRuns})
         ORDER BY attempt ASC`
      )
      .all(sessionId)
    const runsByTurn = new Map<string, RunTranscriptRow[]>()
    for (const run of runs) {
      const list = runsByTurn.get(run.turn_id) ?? []
      list.push(run)
      runsByTurn.set(run.turn_id, list)
    }

    const selectAppliedSteering = db.prepare<
      [string],
      {
        session_id: string
        id: string
        request_id: string
        text: string
        applied_seq: number
        payload_digest: string
      }
    >(
      `SELECT session_id, id, request_id, text, applied_seq, payload_digest
       FROM turn_steering
       WHERE run_id = ? AND status = 'applied' AND applied_seq IS NOT NULL
       ORDER BY applied_seq ASC`
    )
    const selectRunSteps = db.prepare<[string], StoredStepRow>(
      `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
              input_tokens, output_tokens, reasoning_tokens,
              cached_input_tokens, cache_write_tokens, total_tokens,
              continuation_prompt, payload_digest
       FROM model_steps
       WHERE run_id = ?
       ORDER BY session_sequence ASC`
    )
    const selectRunTraces = db.prepare<[string], StoredToolTraceRow>(
      `SELECT step_index, session_sequence, tool_name, status,
              trace_meta_json, presentation_ref_json, payload_digest
       FROM tool_traces
       WHERE run_id = ?
       ORDER BY session_sequence ASC`
    )

    const transcript: VisibleMessage[] = []
    for (const turn of turns) {
      if (turn.user_message_blob_digest && turn.user_message_digest) {
        const rawUser = readVerifiedBlob(
          blobs,
          turn.user_message_blob_digest,
          turn.user_message_digest
        )
        transcript.push(parseVisibleMessage(rawUser))
      }

      for (const run of runsByTurn.get(turn.id) ?? []) {
        const appliedSteering =
          run.status === 'interrupted' ? selectAppliedSteering.all(run.id) : []
        if (appliedSteering.length > 0) {
          const ordered: Array<{ seq: number; entry: InterruptedDisplayEntry }> = []
          for (const item of appliedSteering) {
            assertDigestMatches(
              buildSteeringDigestPayload({
                sessionId: item.session_id,
                requestId: item.request_id,
                id: item.id,
                text: item.text
              }),
              item.payload_digest
            )
            ordered.push({ seq: item.applied_seq, entry: { steeringId: item.id } })
          }
          for (const step of selectRunSteps.all(run.id)) {
            if (step.source_kind !== 'model_step') continue
            const assistantJson = readVerifiedBlob(blobs, step.assistant_blob_digest)
            assertDigestMatches(
              buildModelStepDigestPayload({
                stepIndex: step.step_index,
                assistantJson,
                usage: reconstructUsageFromRow(step)
              }),
              step.payload_digest
            )
            // SAFETY: assistant_blob_digest stores a validated assistant ChatProviderMessage.
            const assistant = JSON.parse(assistantJson) as Extract<
              ChatProviderMessage,
              { role: 'assistant' }
            >
            ordered.push({ seq: step.session_sequence, entry: assistant })
          }
          for (const traceRow of selectRunTraces.all(run.id)) {
            assertDigestMatches(
              buildToolTraceDigestPayload({
                stepIndex: traceRow.step_index,
                traceMetaJson: traceRow.trace_meta_json,
                presentationRefJson: traceRow.presentation_ref_json
              }),
              traceRow.payload_digest
            )
            ordered.push({
              seq: traceRow.session_sequence,
              entry: hydrateToolTraceRecord(
                traceRow.trace_meta_json,
                traceRow.presentation_ref_json,
                blobs
              )
            })
          }
          ordered.sort((left, right) => left.seq - right.seq)
          const restored = restoreInterruptedReply(ordered.map((item) => item.entry))
          if (restored) transcript.push(visibleMessage(restored))
          continue
        }

        const traceRows = selectRunTraces.all(run.id)
        const activityItems: Array<{ seq: number; parts: ChatMessage['parts'] }> = []
        for (const step of selectRunSteps.all(run.id)) {
          if (step.source_kind !== 'agent_step') continue
          const assistantJson = readVerifiedBlob(blobs, step.assistant_blob_digest)
          assertDigestMatches(
            buildAgentStepDigestPayload({
              stepIndex: step.step_index,
              assistantJson,
              continuationPrompt: step.continuation_prompt
            }),
            step.payload_digest
          )
          // SAFETY: assistant_blob_digest stores a validated assistant ChatProviderMessage.
          const assistant = JSON.parse(assistantJson) as Extract<
            ChatProviderMessage,
            { role: 'assistant' }
          >
          // Only tool-use rounds precede another model response. The terminal round's reasoning is
          // already preserved in the finalized message, so replaying it here would duplicate it.
          if (assistant.parts.some((part) => part.type === 'tool-call')) {
            const reasoningParts = assistant.parts.flatMap((part) =>
              part.type === 'reasoning' ? [{ type: 'reasoning' as const, text: part.text }] : []
            )
            if (reasoningParts.length > 0) {
              activityItems.push({ seq: step.session_sequence, parts: reasoningParts })
            }
          }
        }
        for (const traceRow of traceRows) {
          assertDigestMatches(
            buildToolTraceDigestPayload({
              stepIndex: traceRow.step_index,
              traceMetaJson: traceRow.trace_meta_json,
              presentationRefJson: traceRow.presentation_ref_json
            }),
            traceRow.payload_digest
          )
          const hydrated = hydrateToolTraceRecord(
            traceRow.trace_meta_json,
            traceRow.presentation_ref_json,
            blobs
          )
          activityItems.push({
            seq: traceRow.session_sequence,
            parts: [toToolTracePart(hydrated)]
          })
        }
        activityItems.sort((left, right) => left.seq - right.seq)
        const activityParts = activityItems.flatMap((item) => item.parts)

        if (run.final_message_blob_digest && run.final_message_digest) {
          const rawFinal = readVerifiedBlob(
            blobs,
            run.final_message_blob_digest,
            run.final_message_digest
          )
          const message = parseVisibleMessage(rawFinal)
          // Finalized outputs that embed their tool traces already carry exact stream order.
          if (
            message.parts.some((part) => part.type === 'tool-trace') ||
            activityParts.length === 0
          ) {
            transcript.push(message)
          } else {
            transcript.push({
              ...message,
              parts: [...activityParts, ...message.parts]
            })
          }
        } else if (traceRows.length > 0) {
          transcript.push({
            role: 'assistant',
            parts: activityParts,
            metadata: { completionState: 'stopped' }
          })
        }
      }
    }
    return transcript
  }

  getTurnContext(turnId: string): ProviderUserMessage[] | undefined {
    const row = this.dependencies.database.connection
      .prepare<
        [string],
        { turn_context_blob_digest: string | null; turn_context_digest: string | null }
      >('SELECT turn_context_blob_digest, turn_context_digest FROM turns WHERE id = ?')
      .get(turnId)
    if (!row || row.turn_context_blob_digest === null) return undefined
    if (row.turn_context_digest === null)
      throw new Error('Runtime event payload digest does not match its stored value.')
    const raw = readVerifiedBlob(this.blobs, row.turn_context_blob_digest, row.turn_context_digest)
    return ContextPayloadSchema.parse(JSON.parse(raw)).messages
  }

  getReplayMessages(target: RunRow | { sessionId: string; userMessage: ChatMessage }) {
    const run = 'id' in target ? target : undefined
    const runId = run?.id ?? null
    const sessionId = 'id' in target ? target.session_id : target.sessionId
    // Checkpoint-pinned replay is assembled by replay.ts; this legacy assembly
    // replays the full raw history from session start ordered by terminal completion.
    const priorRuns = this.dependencies.database.connection
      .prepare<
        [string, string | null, string | null, string | null],
        { id: string; turn_id: string }
      >(
        `SELECT accepted_run.id, accepted_run.turn_id
         FROM runs AS accepted_run
         WHERE accepted_run.id IN (${visibleRuns})
           AND accepted_run.status IN ('completed', 'cancelled')
           AND accepted_run.terminal_seq IS NOT NULL
           AND (? IS NULL OR accepted_run.id <> ?)
           AND accepted_run.terminal_seq < COALESCE(
             (SELECT started_seq FROM runs WHERE id = ?),
             9007199254740991
           )
           AND accepted_run.terminal_seq > 0
         ORDER BY accepted_run.terminal_seq`
      )
      .all(sessionId, runId, runId, runId)
    const messages: ChatProviderMessage[] = []
    for (const prior of priorRuns) {
      messages.push(toProviderReplayContext(this.getTurnUserMessage(prior.turn_id)))
      messages.push(...(this.getTurnContext(prior.turn_id) ?? []))
      messages.push(...this.getRunReplaySteps(prior.id))
    }
    if (!run) {
      if (!('userMessage' in target)) throw new Error('Pending replay requires a user message.')
      messages.push(toProviderReplayContext(target.userMessage))
      return { messages, turnContextEnd: messages.length }
    }
    messages.push(toProviderReplayContext(this.getTurnUserMessage(run.turn_id)))
    messages.push(...(this.getTurnContext(run.turn_id) ?? []))
    const turnContextEnd = messages.length
    const retryRuns = this.dependencies.database.connection
      .prepare<[string, number], { id: string }>(
        'SELECT id FROM runs WHERE turn_id = ? AND attempt < ? ORDER BY attempt'
      )
      .all(run.turn_id, run.attempt)
    for (const retry of retryRuns) messages.push(...this.getRunReplaySteps(retry.id))
    return { messages, turnContextEnd }
  }

  getRunReplaySteps(runId: string): ChatProviderMessage[] {
    const db = this.dependencies.database.connection
    const blobs = this.blobs
    const stepRows = db
      .prepare<[string], StoredStepRow>(
        `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
                input_tokens, output_tokens, reasoning_tokens,
                cached_input_tokens, cache_write_tokens, total_tokens,
                continuation_prompt, payload_digest
         FROM model_steps
         WHERE run_id = ? AND source_kind = 'agent_step'
         ORDER BY session_sequence ASC`
      )
      .all(runId)
    const resultRows = db
      .prepare<[string], RecordedToolResultRow>(
        `SELECT step_index, tool_call_id, tool_name, is_error,
                result_blob_digest, result_handle, trace_meta_json, payload_digest
         FROM tool_ledger
         WHERE run_id = ? AND state = 'recorded'
         ORDER BY step_index ASC, call_ordinal ASC`
      )
      .all(runId)
    const resultsByStep = new Map<number, ChatProviderToolResultPart[]>()
    for (const row of resultRows) {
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
      const list = resultsByStep.get(row.step_index) ?? []
      list.push({
        type: 'tool-result',
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        output,
        isError: row.is_error === 1
      })
      resultsByStep.set(row.step_index, list)
    }

    const steps: AgentStep[] = stepRows.map((row) => {
      const assistantJson = readVerifiedBlob(blobs, row.assistant_blob_digest)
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
      const step: AgentStep = {
        index: row.step_index,
        assistant,
        toolResults: resultsByStep.get(row.step_index) ?? []
      }
      if (row.continuation_prompt !== null) step.continuationPrompt = row.continuation_prompt
      return step
    })

    const finalRow = db
      .prepare<
        [string],
        {
          final_message_blob_digest: string | null
          final_message_digest: string | null
          final_message_kind: 'finalized' | 'snapshot' | null
        }
      >(
        'SELECT final_message_blob_digest, final_message_digest, final_message_kind FROM runs WHERE id = ?'
      )
      .get(runId)
    let finalizedMessage: VisibleMessage | undefined
    if (
      finalRow?.final_message_kind === 'finalized' &&
      finalRow.final_message_blob_digest &&
      finalRow.final_message_digest
    ) {
      const raw = readVerifiedBlob(
        blobs,
        finalRow.final_message_blob_digest,
        finalRow.final_message_digest
      )
      finalizedMessage = parseVisibleMessage(raw)
    }
    return assembleReplaySteps(steps, finalizedMessage)
  }

  appendToolTraceSummary(run: Pick<RunRow, 'id' | 'session_id'> & { turn_id?: string }): void {
    const rows = this.dependencies.database.connection
      .prepare<[string], StoredToolTraceRow>(
        `SELECT step_index, session_sequence, tool_name, status,
                trace_meta_json, presentation_ref_json, payload_digest
         FROM tool_traces
         WHERE run_id = ?
         ORDER BY session_sequence ASC`
      )
      .all(run.id)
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
    this.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'tool_trace_summary_recorded',
      payloadDigest: digest(canonicalJson({ summary })),
      meta: { summary }
    })
  }

  findRunByRequestId(sessionId: string, requestId: string): RunRow | undefined {
    return this.dependencies.database.connection
      .prepare<[string, string], RunRow>(
        'SELECT * FROM runs WHERE session_id = ? AND request_id = ?'
      )
      .get(sessionId, requestId)
  }

  getTurnUserMessage(turnId: string): VisibleMessage {
    const row = this.dependencies.database.connection
      .prepare<
        [string],
        { user_message_blob_digest: string | null; user_message_digest: string | null }
      >('SELECT user_message_blob_digest, user_message_digest FROM turns WHERE id = ?')
      .get(turnId)
    if (!row || !row.user_message_blob_digest || !row.user_message_digest)
      throw new Error('Turn has no user message.')
    const raw = readVerifiedBlob(this.blobs, row.user_message_blob_digest, row.user_message_digest)
    return parseVisibleMessage(raw)
  }

  getExecutionProfile(runId: string): ExecutionProfileSnapshot {
    const row = this.dependencies.database.connection
      .prepare<[string], { profile_json: string | null; profile_digest: string | null }>(
        'SELECT profile_json, profile_digest FROM runs WHERE id = ?'
      )
      .get(runId)
    if (!row || !row.profile_json || !row.profile_digest) throw new Error('Run has no start event.')
    assertPayloadDigest({ payload_json: row.profile_json, payload_digest: row.profile_digest })
    // SAFETY: profile_json is canonical JSON serialized from ExecutionProfileSnapshot.
    return JSON.parse(row.profile_json) as ExecutionProfileSnapshot
  }

  shouldGenerateTitle(run: RunRow): boolean {
    if (run.attempt !== 1) return false
    const row = this.dependencies.database.connection
      .prepare<[string, string], { should_generate_title: number }>(
        `SELECT NOT EXISTS (
           SELECT 1
           FROM runs AS prior
           JOIN runs AS current ON current.id = ?
           WHERE prior.session_id = ?
             AND prior.status IN ('completed', 'cancelled')
             AND prior.terminal_seq IS NOT NULL
             AND current.started_seq IS NOT NULL
             AND prior.terminal_seq < current.started_seq
         ) AS should_generate_title`
      )
      .get(run.id, run.session_id)
    return Boolean(row?.should_generate_title)
  }

  isRunTerminal(runId: string): boolean {
    return Boolean(
      this.dependencies.database.connection
        .prepare('SELECT 1 FROM runs WHERE id = ? AND terminal_seq IS NOT NULL')
        .get(runId)
    )
  }
}

function parseTurnContext(messages: ProviderUserMessage[]): z.infer<typeof ContextPayloadSchema> {
  return ContextPayloadSchema.parse({ messages })
}

export type {
  AppendNodeInput,
  AppendedNodeRecord,
  AuditRecordInput,
  ProviderUserMessage,
  RunRow,
  SessionNodeKind
}
export { parseTurnContext, SessionEventLog }
