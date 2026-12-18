import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ChatMessage } from '@mico/coding-agent/contracts'
import type { SessionDatabase } from '@main/data/sessions/database'
import { toProviderCheckpointContext, toProviderReplayContext } from '@mico/coding-agent'
import type { ContextCheckpoint } from './checkpoints'
import type { RunRow, SessionEventLog } from './event-log'
import type { SessionToolJournal } from './tool-journal'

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
  const checkpoint = run
    ? eventLog.checkpoints.forTurn(run.turn_id)
    : 'throughSequence' in target
      ? target.checkpoint
      : eventLog.checkpoints.latest(sessionId)
  const throughSequence = checkpoint?.coverage.throughSequence ?? 0
  const summary: ChatProviderMessage[] = checkpoint
    ? [toProviderCheckpointContext(checkpoint.summary)]
    : []
  // SAFETY: the column list matches the declared RunRow fields exactly.
  const relevant = database.connection
    .prepare(
      `SELECT runs.id, runs.session_id, runs.turn_id, runs.attempt, runs.status FROM runs JOIN runtime_events e ON e.run_id = runs.id AND e.kind = 'run_started' WHERE runs.session_id = ? AND (runs.turn_id = ? AND runs.attempt < ? OR EXISTS (SELECT 1 FROM runs accepted JOIN runtime_events terminal ON terminal.run_id = accepted.id AND terminal.kind IN ('run_completed','run_cancelled') WHERE accepted.turn_id = runs.turn_id AND runs.attempt <= accepted.attempt AND terminal.session_sequence > ? AND terminal.session_sequence < COALESCE(?, (SELECT session_sequence FROM runtime_events WHERE run_id = ? AND kind = 'run_started'), 9007199254740991))) ORDER BY e.session_sequence`
    )
    .all(
      sessionId,
      run?.turn_id ?? null,
      run?.attempt ?? 1,
      throughSequence,
      'throughSequence' in target ? target.throughSequence + 1 : null,
      run?.id ?? null
    ) as RunRow[]
  // Legacy assembly remains authoritative unless a checkpoint requires per-run
  // continuation ownership or this history contains the new journal.
  // SAFETY: reachable histories order run_started after the prior terminal event,
  // because the runtime blocks retrying an earlier failure once a later turn completes.
  if (
    !checkpoint &&
    !('throughSequence' in target) &&
    !relevant.some((prior) => journal.hasAcceptedSteps(prior.id))
  )
    return { ...eventLog.getReplayMessages(target), checkpointCoverage: 0 }
  const messages: ChatProviderMessage[] = []
  let turnContextEnd: number | undefined
  const seenTurns = new Map<string, boolean>()
  for (const prior of relevant) {
    if (!seenTurns.has(prior.turn_id)) {
      messages.push(
        toProviderReplayContext(eventLog.getTurnUserMessage(prior.turn_id)),
        ...(eventLog.getTurnContext(prior.turn_id) ?? [])
      )
      if (prior.turn_id === run?.turn_id) turnContextEnd = summary.length + messages.length
      const priorCheckpoint = checkpoint ? eventLog.checkpoints.forTurn(prior.turn_id) : undefined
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
