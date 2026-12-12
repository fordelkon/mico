import type { ChatMessage } from '@mico/coding-agent/contracts'
import type { SessionDatabase } from '@main/data/session-database'
import {
  FOLLOW_UP_LIMIT,
  FOLLOW_UP_PREFIX,
  FollowUpsSchema,
  type FollowUp,
  type FollowUpRequest
} from '@shared/ipc/schemas/follow-ups'
import type { SessionEventLog } from './journal/event-log'

class SessionFollowUps {
  constructor(
    private readonly database: SessionDatabase,
    private readonly events: SessionEventLog
  ) {}

  list(sessionId: string): FollowUp[] {
    return FollowUpsSchema.parse(
      this.database.connection
        .prepare('SELECT id, text FROM session_follow_ups WHERE session_id = ? ORDER BY position')
        .all(sessionId)
    )
  }

  update(input: FollowUpRequest): FollowUp[] {
    const { sessionId } = input
    return this.database.transaction(() => {
      const db = this.database.connection
      if (input.action === 'list') return this.list(sessionId)
      if (input.action === 'remove') this.remove(sessionId, input.id)
      else if (input.action === 'edit') {
        const result = db
          .prepare('UPDATE session_follow_ups SET text = ? WHERE session_id = ? AND id = ?')
          .run(input.text, sessionId, input.id)
        if (!result.changes)
          throw new Error(
            'This message has left the queue. Check the conversation before sending again.'
          )
      } else {
        const current = this.list(sessionId)
        // Repeating an unacknowledged add must never undo an edit or resend an accepted turn.
        if (
          current.some((item) => item.id === input.id) ||
          this.events.findRunByRequestId(sessionId, FOLLOW_UP_PREFIX + input.id)
        )
          return current
        if (current.length >= FOLLOW_UP_LIMIT)
          throw new Error('The queue is full. Remove a message and try again.')
        db.prepare('INSERT INTO session_follow_ups (session_id, id, text) VALUES (?, ?, ?)').run(
          sessionId,
          input.id,
          input.text
        )
      }
      return this.list(sessionId)
    })
  }

  checkHead(sessionId: string, requestId: string, message: ChatMessage): FollowUp {
    const head = this.list(sessionId)[0]
    const part = message.parts[0]
    if (
      !head ||
      requestId !== FOLLOW_UP_PREFIX + head.id ||
      message.role !== 'user' ||
      message.parts.length !== 1 ||
      part?.type !== 'text' ||
      part.text !== head.text
    )
      throw new Error('The queue changed. Check the next message before resuming.')
    return head
  }

  // Admission can yield while the model and context are prepared. Check again inside startTurn.
  consume(sessionId: string, requestId: string, message: ChatMessage): void {
    const head = this.checkHead(sessionId, requestId, message)
    this.remove(sessionId, head.id)
  }

  private remove(sessionId: string, id: string): void {
    this.database.connection
      .prepare('DELETE FROM session_follow_ups WHERE session_id = ? AND id = ?')
      .run(sessionId, id)
  }
}

export { SessionFollowUps }
