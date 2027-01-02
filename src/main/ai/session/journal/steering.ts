import { canonicalJson } from '@main/data/canonical-json'
import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import { MAX_STEERING_UPDATES, type SteeringReceipt, type TurnSteerRequest } from '@mico/protocol'
import { TurnSteerRequestSchema } from '@mico/protocol/schemas'
import type { SessionEventLog } from '../persistence/event-log'
import type { RunRow } from '../persistence/event-log-types'
import { assertDigestMatches, buildSteeringDigestPayload, digest } from '../persistence/integrity'

type SteeringRow = {
  session_id: string
  id: string
  run_id: string
  turn_id: string
  ordinal: number
  run_status: RunRow['status']
  request_id: string
  text: string
  status: 'pending' | 'applied' | 'expired'
  payload_digest: string
}

class SessionSteering {
  constructor(
    private readonly database: SessionDatabase,
    private readonly events: SessionEventLog
  ) {}

  list(sessionId: string, filter?: { id: string } | { runId: string }): SteeringReceipt[] {
    const rows = filter
      ? 'id' in filter
        ? this.database.connection
            .prepare<[string, string], SteeringRow>(
              `SELECT ts.session_id, ts.id, ts.run_id, ts.turn_id, t.ordinal,
                      r.status AS run_status, ts.request_id, ts.text, ts.status, ts.payload_digest
               FROM turn_steering ts
               JOIN runs r ON r.id = ts.run_id
               JOIN turns t ON t.id = ts.turn_id
               WHERE ts.session_id = ? AND ts.id = ?
               ORDER BY ts.received_seq`
            )
            .all(sessionId, filter.id)
        : this.database.connection
            .prepare<[string, string], SteeringRow>(
              `SELECT ts.session_id, ts.id, ts.run_id, ts.turn_id, t.ordinal,
                      r.status AS run_status, ts.request_id, ts.text, ts.status, ts.payload_digest
               FROM turn_steering ts
               JOIN runs r ON r.id = ts.run_id
               JOIN turns t ON t.id = ts.turn_id
               WHERE ts.session_id = ? AND ts.run_id = ?
               ORDER BY ts.received_seq`
            )
            .all(sessionId, filter.runId)
      : this.database.connection
          .prepare<[string], SteeringRow>(
            `SELECT ts.session_id, ts.id, ts.run_id, ts.turn_id, t.ordinal,
                    r.status AS run_status, ts.request_id, ts.text, ts.status, ts.payload_digest
             FROM turn_steering ts
             JOIN runs r ON r.id = ts.run_id
             JOIN turns t ON t.id = ts.turn_id
             WHERE ts.run_id IN (${visibleRuns})
             ORDER BY ts.received_seq`
          )
          .all(sessionId)

    return rows.map((row) => {
      const request = TurnSteerRequestSchema.parse({
        sessionId: row.session_id,
        requestId: row.request_id,
        id: row.id,
        text: row.text
      })
      assertDigestMatches(buildSteeringDigestPayload(request), row.payload_digest)
      // A cancelled or interrupted attempt can never deliver its remaining updates.
      const status: SteeringReceipt['status'] =
        row.status === 'applied' ? 'applied' : row.run_status === 'running' ? 'pending' : 'expired'
      return {
        ...request,
        turnId: row.turn_id,
        turnOrdinal: row.ordinal,
        status
      }
    })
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
      const turn = this.database.connection
        .prepare<[string, string], { ordinal: number; received: number }>(
          `SELECT ordinal, (SELECT count(*) FROM turn_steering WHERE run_id = ?) AS received
           FROM turns WHERE id = ?`
        )
        .get(runId, run.turn_id)
      if (!turn) throw new Error('Turn does not exist.')
      if (turn.received >= MAX_STEERING_UPDATES)
        throw new Error('This reply has reached its update limit. Queue a follow-up instead.')

      const payloadDigest = digest(buildSteeringDigestPayload(request))
      const appended = this.events.appendNode({
        sessionId: run.session_id,
        runId: run.id,
        turnId: run.turn_id,
        kind: 'steering_received',
        payloadDigest,
        meta: { id: request.id }
      })
      this.database.connection
        .prepare(
          `INSERT INTO turn_steering (
             session_id, id, run_id, turn_id, request_id, text, status,
             received_seq, applied_seq, applied_step, payload_digest,
             created_tx, updated_tx, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, ?, ?)`
        )
        .run(
          run.session_id,
          request.id,
          run.id,
          run.turn_id,
          request.requestId,
          request.text,
          appended.sessionSequence,
          payloadDigest,
          appended.txId,
          appended.txId,
          appended.createdAt
        )
      return { ...request, turnId: run.turn_id, turnOrdinal: turn.ordinal, status: 'pending' }
    })
  }

  apply(run: RunRow, ids: string[]): void {
    this.database.transaction(() => {
      const pending = this.list(run.session_id, { runId: run.id }).filter(
        (item) => item.status === 'pending'
      )
      const latestStep = this.database.connection
        .prepare<[string], { step_index: number | null }>(
          'SELECT MAX(step_index) AS step_index FROM model_steps WHERE run_id = ?'
        )
        .get(run.id)
      const appliedStep = latestStep?.step_index ?? null
      for (const [index, id] of ids.entries()) {
        if (pending[index]?.id !== id)
          throw new Error('The pending updates changed. Review the conversation before continuing.')
        const appended = this.events.appendNode({
          sessionId: run.session_id,
          runId: run.id,
          turnId: run.turn_id,
          kind: 'steering_applied',
          payloadDigest: digest(canonicalJson({ id })),
          meta: { id }
        })
        this.database.connection
          .prepare(
            `UPDATE turn_steering
             SET status = 'applied', applied_seq = ?, applied_step = ?, updated_tx = ?
             WHERE session_id = ? AND id = ?`
          )
          .run(appended.sessionSequence, appliedStep, appended.txId, run.session_id, id)
      }
    })
  }

  expirePending(runId: string, txId: number): void {
    this.database.connection
      .prepare(
        "UPDATE turn_steering SET status = 'expired', updated_tx = ? WHERE run_id = ? AND status = 'pending'"
      )
      .run(txId, runId)
  }
}

export { SessionSteering }
