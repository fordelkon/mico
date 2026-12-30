import type { CasBlobStore } from '@main/data/cas-blob-store'
import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import {
  type InterruptedDisplayEntry,
  restoreInterruptedReply,
  toProviderReplayContext,
  toToolTracePart
} from '@mico/agent-runtime'
import type { ChatMessage } from '@mico/protocol'
import {
  assertDigestMatches,
  buildAgentStepDigestPayload,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolLedgerDigestPayload,
  buildToolTraceDigestPayload,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type {
  ProviderUserMessage,
  RecordedToolResultRow,
  RunRow,
  RunTranscriptRow,
  StoredStepRow,
  StoredToolTraceRow,
  TurnTranscriptRow
} from './event-log-types'
import {
  type AgentStep,
  assembleReplaySteps,
  hydrateToolTraceRecord,
  parseVisibleMessage,
  type VisibleMessage,
  visibleMessage
} from './transcript'

function readSessionTranscript(
  database: SessionDatabase,
  blobs: CasBlobStore,
  sessionId: string
): VisibleMessage[] {
  const db = database.connection
  const turns = prepareCached<[string], TurnTranscriptRow>(
    db,
    `SELECT id, ordinal, user_message_blob_digest, user_message_digest
     FROM turns
     WHERE id IN (SELECT turn_id FROM runs WHERE id IN (${visibleRuns}))
     ORDER BY ordinal ASC`
  ).all(sessionId)
  if (turns.length === 0) return []

  const runs = prepareCached<[string], RunTranscriptRow>(
    db,
    `SELECT id, turn_id, attempt, status,
            final_message_blob_digest, final_message_digest, final_message_kind
     FROM runs
     WHERE id IN (${visibleRuns})
     ORDER BY attempt ASC`
  ).all(sessionId)
  const runsByTurn = new Map<string, RunTranscriptRow[]>()
  for (const run of runs) {
    const list = runsByTurn.get(run.turn_id) ?? []
    list.push(run)
    runsByTurn.set(run.turn_id, list)
  }

  const selectAppliedSteering = prepareCached<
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
    db,
    `SELECT session_id, id, request_id, text, applied_seq, payload_digest
     FROM turn_steering
     WHERE run_id = ? AND status = 'applied' AND applied_seq IS NOT NULL
     ORDER BY applied_seq ASC`
  )
  const selectRunSteps = prepareCached<[string], StoredStepRow>(
    db,
    `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
            input_tokens, output_tokens, reasoning_tokens,
            cached_input_tokens, cache_write_tokens, total_tokens,
            continuation_prompt, payload_digest
     FROM model_steps
     WHERE run_id = ?
     ORDER BY session_sequence ASC`
  )
  const selectRunTraces = prepareCached<[string], StoredToolTraceRow>(
    db,
    `SELECT step_index, session_sequence, tool_name, status,
            trace_meta_json, presentation_ref_json, payload_digest
     FROM tool_traces
     WHERE run_id = ?
     ORDER BY session_sequence ASC`
  )

  let runIdsWithFallbackActivity: Set<string> | undefined
  const getRunIdsWithFallbackActivity = (): Set<string> => {
    if (!runIdsWithFallbackActivity) {
      const rows = prepareCached<[string, string], { run_id: string }>(
        db,
        `SELECT DISTINCT run_id FROM tool_traces WHERE run_id IN (${visibleRuns})
         UNION
         SELECT DISTINCT run_id FROM model_steps WHERE run_id IN (${visibleRuns}) AND source_kind = 'agent_step'`
      ).all(sessionId, sessionId)
      runIdsWithFallbackActivity = new Set(rows.map((row) => row.run_id))
    }
    return runIdsWithFallbackActivity
  }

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
      const appliedSteering = run.status === 'interrupted' ? selectAppliedSteering.all(run.id) : []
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

      // Fast path: finalized/snapshot messages that already embed `tool-trace` parts carry exact
      // stream order and never consume `model_steps` or `tool_traces` rows. For pure-text Q&A runs,
      // one session-scoped activity check skips `2 * R` empty per-run SQLite queries.
      let parsedFinalMessage: VisibleMessage | undefined
      if (run.final_message_blob_digest && run.final_message_digest) {
        const rawFinal = readVerifiedBlob(
          blobs,
          run.final_message_blob_digest,
          run.final_message_digest
        )
        parsedFinalMessage = parseVisibleMessage(rawFinal)
        if (parsedFinalMessage.parts.some((part) => part.type === 'tool-trace')) {
          transcript.push(parsedFinalMessage)
          continue
        }
      }

      if (!getRunIdsWithFallbackActivity().has(run.id)) {
        if (parsedFinalMessage) {
          transcript.push(parsedFinalMessage)
        }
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

      if (parsedFinalMessage) {
        if (activityParts.length === 0) {
          transcript.push(parsedFinalMessage)
        } else {
          transcript.push({
            ...parsedFinalMessage,
            parts: [...activityParts, ...parsedFinalMessage.parts]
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

function readRunReplaySteps(
  database: SessionDatabase,
  blobs: CasBlobStore,
  runId: string
): ChatProviderMessage[] {
  const db = database.connection
  const stepRows = prepareCached<[string], StoredStepRow>(
    db,
    `SELECT step_index, source_kind, session_sequence, assistant_blob_digest,
            input_tokens, output_tokens, reasoning_tokens,
            cached_input_tokens, cache_write_tokens, total_tokens,
            continuation_prompt, payload_digest
     FROM model_steps
     WHERE run_id = ? AND source_kind = 'agent_step'
     ORDER BY session_sequence ASC`
  ).all(runId)
  const resultRows = prepareCached<[string], RecordedToolResultRow>(
    db,
    `SELECT step_index, tool_call_id, tool_name, is_error,
            result_blob_digest, result_handle, trace_meta_json, payload_digest
     FROM tool_ledger
     WHERE run_id = ? AND state = 'recorded'
     ORDER BY step_index ASC, call_ordinal ASC`
  ).all(runId)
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

  const finalRow = prepareCached<
    [string],
    {
      final_message_blob_digest: string | null
      final_message_digest: string | null
      final_message_kind: 'finalized' | 'snapshot' | null
    }
  >(
    db,
    'SELECT final_message_blob_digest, final_message_digest, final_message_kind FROM runs WHERE id = ?'
  ).get(runId)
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

function readLegacyReplayMessages(
  database: SessionDatabase,
  blobs: CasBlobStore,
  readers: {
    getTurnUserMessage(turnId: string): VisibleMessage
    getTurnContext(turnId: string): ProviderUserMessage[] | undefined
  },
  target: RunRow | { sessionId: string; userMessage: ChatMessage }
) {
  const run = 'id' in target ? target : undefined
  const runId = run?.id ?? null
  const sessionId = 'id' in target ? target.session_id : target.sessionId
  // Checkpoint-pinned replay is assembled by replay.ts; this legacy assembly
  // replays the full raw history from session start ordered by terminal completion.
  const priorRuns = prepareCached<
    [string, string | null, string | null, string | null],
    { id: string; turn_id: string }
  >(
    database.connection,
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
  ).all(sessionId, runId, runId, runId)
  const messages: ChatProviderMessage[] = []
  for (const prior of priorRuns) {
    messages.push(toProviderReplayContext(readers.getTurnUserMessage(prior.turn_id)))
    messages.push(...(readers.getTurnContext(prior.turn_id) ?? []))
    messages.push(...readRunReplaySteps(database, blobs, prior.id))
  }
  if (!run) {
    if (!('userMessage' in target)) throw new Error('Pending replay requires a user message.')
    messages.push(toProviderReplayContext(target.userMessage))
    return { messages, turnContextEnd: messages.length }
  }
  messages.push(toProviderReplayContext(readers.getTurnUserMessage(run.turn_id)))
  messages.push(...(readers.getTurnContext(run.turn_id) ?? []))
  const turnContextEnd = messages.length
  const retryRuns = prepareCached<[string, number], { id: string }>(
    database.connection,
    'SELECT id FROM runs WHERE turn_id = ? AND attempt < ? ORDER BY attempt'
  ).all(run.turn_id, run.attempt)
  for (const retry of retryRuns) messages.push(...readRunReplaySteps(database, blobs, retry.id))
  return { messages, turnContextEnd }
}

export { readLegacyReplayMessages, readRunReplaySteps, readSessionTranscript }
