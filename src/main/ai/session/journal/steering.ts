import {
  MAX_STEERING_UPDATES,
  type SteeringReceipt,
  type TurnSteerRequest,
  TurnSteerRequestSchema
} from '@mico/coding-agent/contracts'
import type { SessionDatabase } from '@main/data/sessions/database'
import { assertPayloadDigest } from './event-integrity'
import type { RunRow, SessionEventLog } from './event-log'

type ReceiptRow = {
  turn_id: string
  ordinal: number
  status: RunRow['status']
  kind: 'steering_received' | 'steering_applied'
  payload_json: string
  payload_digest: string
}

class SessionSteering {
  constructor(
    private readonly database: SessionDatabase,
    private readonly events: SessionEventLog
  ) {}

  // The partial index keeps conversations without updates independent of transcript size.
  list(sessionId: string, filter?: { id: string } | { runId: string }): SteeringReceipt[] {
    const conditions = filter
      ? 'id' in filter
        ? "AND json_extract(e.payload_json, '$.id') = ?"
        : 'AND e.run_id = ?'
      : ''
    const args = filter ? ['id' in filter ? filter.id : filter.runId] : []
    // SAFETY: the fixed joins select receipt events and their owning run and turn.
    const rows = this.database.connection
      .prepare(`
        SELECT runs.turn_id, turns.ordinal, runs.status, e.kind, e.payload_json, e.payload_digest
        FROM runtime_events e INDEXED BY runtime_events_steering
        JOIN runs ON runs.id = e.run_id JOIN turns ON turns.id = runs.turn_id
        WHERE e.session_id = ? AND e.kind IN ('steering_received', 'steering_applied')
          ${conditions}
        ORDER BY e.session_sequence`)
      .all(sessionId, ...args) as ReceiptRow[]
    const receipts = new Map<string, SteeringReceipt>()
    for (const row of rows) {
      assertPayloadDigest(row)
      if (row.kind === 'steering_received') {
        const request = TurnSteerRequestSchema.parse(JSON.parse(row.payload_json))
        // A cancelled or interrupted attempt can never deliver its remaining updates.
        receipts.set(request.id, {
          ...request,
          turnId: row.turn_id,
          turnOrdinal: row.ordinal,
          status: row.status === 'running' ? 'pending' : 'expired'
        })
      } else {
        const receipt = receipts.get(JSON.parse(row.payload_json).id)
        if (!receipt) throw new Error('Missing steering receipt for this reply.')
        receipt.status = 'applied'
      }
    }
    return [...receipts.values()]
  }

  receive(runId: string, input: TurnSteerRequest): SteeringReceipt {
    const request = TurnSteerRequestSchema.parse(input)
    return this.database.transaction(() => {
      const run = this.events.findRunByRequestId(request.sessionId, request.requestId)
      if (!run || run.id !== runId || run.status !== 'running')
        throw new Error('This reply is no longer active. Review it before sending again.')
      const duplicate = this.list(run.session_id, { id: request.id })[0]
      if (duplicate?.requestId === request.requestId && duplicate.text === request.text)
        return duplicate
      if (duplicate)
        throw new Error(
          'This update ID is already in use. Review previous updates before resending.'
        )
      // SAFETY: a running attempt references exactly one turn, and COUNT returns a number.
      const turn = this.database.connection
        .prepare(`
        SELECT ordinal, (SELECT count(*) FROM runtime_events
          WHERE run_id = ? AND kind = 'steering_received') AS received
        FROM turns WHERE id = ?`)
        .get(runId, run.turn_id) as { ordinal: number; received: number }
      if (turn.received >= MAX_STEERING_UPDATES)
        throw new Error('This reply has reached its update limit. Queue a follow-up instead.')
      this.events.appendEvent(run, 'steering_received', request)
      return { ...request, turnId: run.turn_id, turnOrdinal: turn.ordinal, status: 'pending' }
    })
  }

  apply(run: RunRow, ids: string[]): void {
    this.database.transaction(() => {
      const pending = this.list(run.session_id, { runId: run.id }).filter(
        (item) => item.status === 'pending'
      )
      for (const [index, id] of ids.entries()) {
        if (pending[index]?.id !== id)
          throw new Error('The pending updates changed. Review the conversation before continuing.')
        this.events.appendEvent(run, 'steering_applied', { id })
      }
    })
  }
}

export { SessionSteering }
