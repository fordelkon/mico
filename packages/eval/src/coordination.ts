import {
  type JsonValue,
  SUBAGENT_MESSAGE_KINDS,
  SUBAGENT_SEND_INTENTS,
  type SubagentStreamEvent
} from '@mico/protocol'
import * as z from 'zod'
import type { EvalTrialMetrics } from './types'

const identifier = z.string().trim().min(1)

function isId(value: JsonValue | undefined): value is string {
  return value !== undefined && identifier.safeParse(value).success
}

function countMatches(sent: ReadonlySet<string>, received: ReadonlySet<string>): number {
  let matches = 0
  for (const id of sent) if (received.has(id)) matches++
  return matches
}

/** Keep identifiers only. A fan-out is one delivery per recipient, even on replay. */
export function createCoordinationTracker() {
  const assignments = new Map<string, string>()
  const workerMessages = new Set<string>()
  const questions = new Set<string>()
  const replies = new Map<string, string>()
  const asks = new Set<string>()
  const responses = new Set<string>()
  const parentMessages = new Set<string>()
  const peerFindings = new Set<string>()
  const included = new Set<string>()
  const deferred = new Set<string>()
  const resumed = new Set<string>()

  return {
    observe(event: SubagentStreamEvent) {
      if (event.type === 'run_snapshot') {
        const { runId, assignmentId, state } = event.run
        if (assignmentId) assignments.set(runId, assignmentId)
        if (state === 'needs_decision') {
          deferred.add(JSON.stringify([runId, assignments.get(runId)]))
        }
        return
      }
      if (event.type !== 'event') return
      const { runId, kind, payload } = event.event
      if (!payload || (kind !== 'progress' && kind !== 'message_sent')) return
      const assignment = isId(payload.assignmentId) ? payload.assignmentId : assignments.get(runId)
      const key = (id: string) => JSON.stringify([runId, assignment, id])

      // Resume starts another assignment directly, outside the live steering queue.
      if (kind === 'message_sent' && payload.intent === 'resume') {
        if (assignment) resumed.add(JSON.stringify([runId, assignment]))
        return
      }
      if (kind === 'progress' && payload.source === 'AgentCoordination') {
        if (payload.status === 'included' && Array.isArray(payload.messageIds)) {
          for (const id of payload.messageIds) if (isId(id)) included.add(key(id))
        } else if (
          payload.status === 'queued' &&
          payload.kind === 'finding' &&
          isId(payload.fromRunId) &&
          payload.fromRunId !== runId &&
          isId(payload.messageId)
        ) {
          peerFindings.add(key(payload.messageId))
        }
        return
      }
      if (!isId(payload.messageId)) return
      const id = key(payload.messageId)
      if (kind === 'message_sent') {
        if (!SUBAGENT_SEND_INTENTS.some((intent) => intent === payload.intent)) return
        if (payload.source !== 'user') {
          parentMessages.add(id)
          if (payload.intent === 'ask') asks.add(id)
        }
        if (payload.intent === 'reply' && isId(payload.replyTo)) {
          replies.set(id, key(payload.replyTo))
        }
      } else if (
        payload.source === 'MessageParent' &&
        SUBAGENT_MESSAGE_KINDS.some((value) => value === payload.kind)
      ) {
        workerMessages.add(id)
        if (
          payload.kind === 'question' ||
          payload.kind === 'blocked' ||
          payload.waitForReply === true
        ) {
          questions.add(id)
        } else if (payload.kind === 'finding' && isId(payload.replyTo)) {
          responses.add(key(payload.replyTo))
        }
      }
    },
    snapshot(): EvalTrialMetrics['coordination'] {
      if (
        !workerMessages.size &&
        !parentMessages.size &&
        !peerFindings.size &&
        !deferred.size &&
        !resumed.size
      ) {
        return undefined
      }
      const answered = new Set<string>()
      const answersIncluded = new Set<string>()
      for (const [reply, question] of replies) {
        if (!questions.has(question)) continue
        answered.add(question)
        if (included.has(reply)) answersIncluded.add(question)
      }
      return {
        workerMessages: workerMessages.size,
        questions: questions.size,
        questionsAnswered: answered.size,
        answersIncluded: answersIncluded.size,
        parentAsks: asks.size,
        parentAsksAnswered: countMatches(asks, responses),
        parentMessages: parentMessages.size,
        parentMessagesIncluded: countMatches(parentMessages, included),
        peerFindingsQueued: peerFindings.size,
        peerFindingsIncluded: countMatches(peerFindings, included),
        deferredDecisions: deferred.size,
        resumedAssignments: resumed.size
      }
    }
  }
}
