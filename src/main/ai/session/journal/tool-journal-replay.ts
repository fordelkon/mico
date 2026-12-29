import type { CasBlobStore } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { replayToolResults } from '@mico/coding-agent'
import {
  assertDigestMatches,
  buildAgentStepDigestPayload,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolLedgerDigestPayload,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type { SessionEventLog } from './event-log'
import {
  type AppliedSteeringRow,
  type ModelStepRow,
  parseReconcileNote,
  type ToolLedgerRow
} from './tool-journal-types'
import { toReplayAssistant } from './transcript'

/** Verifies ADR-002 payload digests on settled tool ledger rows for a failed/interrupted turn during recovery inspection. */
function verifyTurnSettlementDigests(
  database: SessionDatabase,
  blobs: CasBlobStore,
  turnId: string
): void {
  const rows = prepareCached<[string], ToolLedgerRow>(
    database.connection,
    `SELECT step_index, tool_call_id, call_ordinal, tool_name, state, is_error,
            result_blob_digest, result_handle, trace_meta_json,
            reconciliation_evidence_json, payload_digest, started_seq, started_at
     FROM tool_ledger
     WHERE turn_id = ? AND state = 'settled'`
  ).all(turnId)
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

function replayToolJournalRun(
  database: SessionDatabase,
  log: SessionEventLog,
  runId: string
): ChatProviderMessage[] {
  const db = database.connection
  const blobs = log.blobs
  const stepRows = prepareCached<[string], ModelStepRow>(
    db,
    `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
            input_tokens, output_tokens, reasoning_tokens,
            cached_input_tokens, cache_write_tokens, total_tokens,
            continuation_prompt, payload_digest
     FROM model_steps
     WHERE run_id = ?
     ORDER BY session_sequence ASC`
  ).all(runId)

  const hasAccepted = stepRows.some((row) => row.source_kind === 'model_step')
  if (!hasAccepted) {
    return log.getRunReplaySteps(runId)
  }

  const ledgerRows = prepareCached<[string], ToolLedgerRow>(
    db,
    `SELECT step_index, tool_call_id, call_ordinal, tool_name, state, is_error,
            result_blob_digest, result_handle, trace_meta_json,
            reconciliation_evidence_json, payload_digest, started_seq, started_at
     FROM tool_ledger
     WHERE run_id = ?
     ORDER BY step_index ASC, call_ordinal ASC`
  ).all(runId)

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

  const steeringRows = prepareCached<[string], AppliedSteeringRow>(
    db,
    `SELECT session_id, id, request_id, text, applied_seq, payload_digest
     FROM turn_steering
     WHERE run_id = ? AND status = 'applied' AND applied_seq IS NOT NULL
     ORDER BY applied_seq ASC`
  ).all(runId)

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

export { replayToolJournalRun, verifyTurnSettlementDigests }
