import type { CasBlobStore } from '@main/data/cas-blob-store'
import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  type InterruptedDisplayEntry,
  restoreInterruptedReply,
  toToolTracePart
} from '@mico/coding-agent'
import {
  assertDigestMatches,
  buildModelStepDigestPayload,
  buildSteeringDigestPayload,
  buildToolTraceDigestPayload,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './event-integrity'
import type {
  RunTranscriptRow,
  StoredStepRow,
  StoredToolTraceRow,
  TurnTranscriptRow
} from './event-log-types'
import {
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
    `SELECT step_index, session_sequence, assistant_blob_digest,
            input_tokens, output_tokens, reasoning_tokens,
            cached_input_tokens, cache_write_tokens, total_tokens,
            payload_digest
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
      const rows = prepareCached<[string], { run_id: string }>(
        db,
        `SELECT DISTINCT run_id FROM tool_traces WHERE run_id IN (${visibleRuns})`
      ).all(sessionId)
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
      const activityParts: VisibleMessage['parts'] = []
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
        activityParts.push(toToolTracePart(hydrated))
      }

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

export { readSessionTranscript }
