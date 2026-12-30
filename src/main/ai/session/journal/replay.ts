import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { toProviderCheckpointContext, toProviderReplayContext } from '@mico/agent-runtime'
import type { ChatMessage } from '@mico/protocol'
import type { ContextCheckpoint } from './checkpoints'
import { readVerifiedBlob } from './event-integrity'
import type { ProviderUserMessage, RunRow, SessionEventLog } from './event-log'
import { ContextPayloadSchema } from './event-log-types'
import type { SessionToolJournal } from './tool-journal'
import { parseVisibleMessage, type VisibleMessage } from './transcript'

type RelevantReplayRunRow = RunRow & {
  user_message_blob_digest: string | null
  user_message_digest: string | null
  turn_context_blob_digest: string | null
  turn_context_digest: string | null
  checkpoint_event_id: string | null
  has_accepted_steps: number
}

function hydrateTurnUserMessage(
  eventLog: SessionEventLog,
  blobDigest: string | null,
  expectedDigest: string | null
): VisibleMessage {
  if (!blobDigest || !expectedDigest) throw new Error('Turn has no user message.')
  const raw = readVerifiedBlob(eventLog.blobs, blobDigest, expectedDigest)
  return parseVisibleMessage(raw)
}

function hydrateTurnContext(
  eventLog: SessionEventLog,
  blobDigest: string | null,
  expectedDigest: string | null
): ProviderUserMessage[] | undefined {
  if (blobDigest === null) return undefined
  if (expectedDigest === null) {
    throw new Error('Runtime event payload digest does not match its stored value.')
  }
  const raw = readVerifiedBlob(eventLog.blobs, blobDigest, expectedDigest)
  return ContextPayloadSchema.parse(JSON.parse(raw)).messages
}

function getSessionReplay(
  database: SessionDatabase,
  eventLog: SessionEventLog,
  journal: SessionToolJournal,
  target:
    | RunRow
    | { sessionId: string; userMessage: ChatMessage }
    | { sessionId: string; throughSequence: number; checkpoint: ContextCheckpoint | undefined }
) {
  const run = 'id' in target ? target : undefined
  const sessionId = 'id' in target ? target.session_id : target.sessionId

  let targetCheckpointId: string | null = null
  let checkpoint: ContextCheckpoint | undefined
  if (run) {
    const turnRow = prepareCached<
      [string],
      { session_id: string; checkpoint_event_id: string | null }
    >(database.connection, 'SELECT session_id, checkpoint_event_id FROM turns WHERE id = ?').get(
      run.turn_id
    )
    if (!turnRow) throw new Error('Turn does not exist.')
    targetCheckpointId = turnRow.checkpoint_event_id
    checkpoint = eventLog.checkpoints.forCheckpointId(targetCheckpointId, turnRow.session_id)
  } else if ('throughSequence' in target) {
    checkpoint = target.checkpoint
  } else {
    targetCheckpointId = eventLog.checkpoints.latestId(sessionId)
    checkpoint = eventLog.checkpoints.forCheckpointId(targetCheckpointId, sessionId)
  }

  const throughSequence = checkpoint?.coverage.throughSequence ?? 0
  const summary: ChatProviderMessage[] = checkpoint
    ? [toProviderCheckpointContext(checkpoint.summary)]
    : []
  const relevant = prepareCached<
    [string, string | null, number, number, number | null, string | null],
    RelevantReplayRunRow
  >(
    database.connection,
    `SELECT r.id, r.session_id, r.turn_id, r.attempt, r.status,
            t.user_message_blob_digest, t.user_message_digest,
            t.turn_context_blob_digest, t.turn_context_digest,
            t.checkpoint_event_id,
            EXISTS (
              SELECT 1 FROM model_steps ms
              WHERE ms.run_id = r.id AND ms.source_kind = 'model_step'
              LIMIT 1
            ) AS has_accepted_steps
     FROM runs r
     JOIN turns t ON t.id = r.turn_id
     WHERE r.id IN (${visibleRuns})
       AND r.started_seq IS NOT NULL
       AND (
         (r.turn_id = ? AND r.attempt < ?)
         OR EXISTS (
           SELECT 1
           FROM runs accepted
           WHERE accepted.turn_id = r.turn_id
             AND accepted.status IN ('completed', 'cancelled')
             AND accepted.terminal_seq IS NOT NULL
             AND r.attempt <= accepted.attempt
             AND accepted.terminal_seq > ?
             AND accepted.terminal_seq < COALESCE(
               ?,
               (SELECT started_seq FROM runs WHERE id = ?),
               9007199254740991
             )
         )
       )
     ORDER BY r.started_seq`
  ).all(
    sessionId,
    run?.turn_id ?? null,
    run?.attempt ?? 1,
    throughSequence,
    'throughSequence' in target ? target.throughSequence + 1 : null,
    run?.id ?? null
  )
  // Legacy assembly remains authoritative unless a checkpoint requires per-run
  // continuation ownership or this history contains accepted model steps.
  if (
    !checkpoint &&
    !('throughSequence' in target) &&
    !relevant.some((prior) => prior.has_accepted_steps === 1)
  )
    return { ...eventLog.getReplayMessages(target), checkpointCoverage: 0 }

  const verifiedCheckpointsById = new Map<string, ContextCheckpoint>()
  if (targetCheckpointId !== null && checkpoint !== undefined) {
    verifiedCheckpointsById.set(targetCheckpointId, checkpoint)
  }

  const messages: ChatProviderMessage[] = []
  let turnContextEnd: number | undefined
  const seenTurns = new Map<string, boolean>()
  for (const prior of relevant) {
    if (!seenTurns.has(prior.turn_id)) {
      messages.push(
        toProviderReplayContext(
          hydrateTurnUserMessage(
            eventLog,
            prior.user_message_blob_digest,
            prior.user_message_digest
          )
        ),
        ...(hydrateTurnContext(
          eventLog,
          prior.turn_context_blob_digest,
          prior.turn_context_digest
        ) ?? [])
      )
      if (prior.turn_id === run?.turn_id) turnContextEnd = summary.length + messages.length

      let priorCheckpoint: ContextCheckpoint | undefined
      if (checkpoint && prior.checkpoint_event_id !== null) {
        priorCheckpoint = verifiedCheckpointsById.get(prior.checkpoint_event_id)
        if (!priorCheckpoint) {
          priorCheckpoint = eventLog.checkpoints.forCheckpointId(
            prior.checkpoint_event_id,
            sessionId
          )
          if (priorCheckpoint) {
            verifiedCheckpointsById.set(prior.checkpoint_event_id, priorCheckpoint)
          }
        }
      }
      seenTurns.set(
        prior.turn_id,
        !checkpoint || priorCheckpoint?.coverage.throughSequence === throughSequence
      )
    }
    const sharesCheckpoint = seenTurns.get(prior.turn_id)
    // Responses continuation IDs inherit the entire provider chain, including any covered prefix.
    // Only IDs generated under this pin can trim its summary from subsequent requests.
    messages.push(
      ...journal.replay(prior.id).map((message) => {
        if (
          sharesCheckpoint ||
          message.role !== 'assistant' ||
          message.replay?.provider !== 'openai-responses'
        )
          return message
        const { replay: _continuation, ...retained } = message
        return retained
      })
    )
  }
  if (run) {
    if (!seenTurns.has(run.turn_id))
      messages.push(
        toProviderReplayContext(eventLog.getTurnUserMessage(run.turn_id)),
        ...(eventLog.getTurnContext(run.turn_id) ?? [])
      )
  } else if ('userMessage' in target) {
    messages.push(toProviderReplayContext(target.userMessage))
  }
  return {
    messages: [...summary, ...messages],
    checkpointCoverage: throughSequence,
    turnContextEnd: turnContextEnd ?? summary.length + messages.length
  }
}

export { getSessionReplay }
