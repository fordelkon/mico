import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type {
  ListSubagentEventsOptions,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot
} from '@mico/coding-agent'
import {
  isActiveSubagentState,
  type SubagentEventKind,
  type SubagentEventRecord,
  type SubagentRoleId,
  type SubagentRunState
} from '@mico/protocol'
import { readVerifiedBlob } from '../persistence/integrity'
import { JsonObjectSchema } from '../persistence/primitives'
import {
  EVENT_PAYLOAD_INLINE_MAX_BYTES,
  extractStepIndex,
  type SubagentEventRow,
  type SubagentRunsRepoDependencies,
  type SubagentSteeringRow,
  SubagentWorkerHistoryEnvelopeV2Schema,
  SubagentWorkerHistorySnapshotSchema,
  serializeSubagentCanonical
} from './types'

function appendSubagentEvent(deps: SubagentRunsRepoDependencies, event: SubagentEventRecord): void {
  deps.database.transaction(() => {
    const db = deps.database.connection
    const duplicate = prepareCached<[string]>(db, 'SELECT 1 FROM subagent_events WHERE id = ?').get(
      event.id
    )
    if (duplicate) return

    const seqRow = prepareCached<[string], { last_event_seq: number }>(
      db,
      `UPDATE subagent_runs
       SET last_event_seq = last_event_seq + 1
       WHERE id = ?
       RETURNING last_event_seq`
    ).get(event.runId)
    if (!seqRow) return

    let payloadJson: string | null = null
    let payloadBlobDigest: string | null = null
    if (event.payload !== undefined) {
      const serialized = serializeSubagentCanonical(event.payload)
      if (Buffer.byteLength(serialized, 'utf8') > EVENT_PAYLOAD_INLINE_MAX_BYTES) {
        payloadBlobDigest = deps.eventLog.blobs.putText(serialized, {
          encoding: 'json',
          now: event.timestamp
        }).digest
      } else {
        payloadJson = serialized
      }
    }

    prepareCached<
      [
        string,
        string,
        string,
        number,
        SubagentEventKind,
        SubagentRunState | null,
        SubagentRoleId,
        number | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        number
      ]
    >(
      db,
      `INSERT INTO subagent_events (
         id, subagent_run_id, session_id, seq, kind, state, role,
         step_index, tool_call_id, tool_name, approval_id, summary,
         payload_json, payload_blob_digest, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      event.id,
      event.runId,
      event.sessionId,
      seqRow.last_event_seq,
      event.kind,
      event.state ?? null,
      event.role,
      extractStepIndex(event.payload),
      event.toolCallId ?? null,
      event.toolName ?? null,
      event.approvalId ?? null,
      event.message ?? null,
      payloadJson,
      payloadBlobDigest,
      event.timestamp
    )
  })
}

function listSubagentEvents(
  deps: Pick<SubagentRunsRepoDependencies, 'database' | 'eventLog'>,
  runId: string,
  options: ListSubagentEventsOptions = {}
): readonly SubagentEventRecord[] {
  if (options.limit !== undefined && options.limit <= 0) return []

  const conditions = ['e.subagent_run_id = ?']
  const params: Array<string | number> = [runId]

  if (options.afterTimestamp !== undefined) {
    conditions.push('e.created_at > ?')
    params.push(options.afterTimestamp)
  }

  let limitClause = ''
  if (options.limit !== undefined) {
    limitClause = 'LIMIT ?'
    params.push(Math.floor(options.limit))
  }

  const rows = prepareCached<Array<string | number>, SubagentEventRow>(
    deps.database.connection,
    `SELECT e.id, e.subagent_run_id, e.session_id, e.seq, e.kind, e.state,
            e.role, r.role AS run_role,
            e.step_index, e.tool_call_id, e.tool_name, e.approval_id,
            e.summary, e.payload_json, e.payload_blob_digest, e.created_at
     FROM subagent_events AS e
     JOIN subagent_runs AS r ON r.id = e.subagent_run_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY e.seq ASC
     ${limitClause}`
  ).all(...params)

  const blobs = deps.eventLog.blobs
  return rows.map((row): SubagentEventRecord => {
    const record: SubagentEventRecord = {
      id: row.id,
      runId: row.subagent_run_id,
      sessionId: row.session_id,
      role: row.role ?? row.run_role,
      kind: row.kind,
      timestamp: row.created_at
    }
    if (row.state !== null) record.state = row.state
    if (row.summary !== null) record.message = row.summary
    if (row.tool_call_id !== null) record.toolCallId = row.tool_call_id
    if (row.tool_name !== null) record.toolName = row.tool_name
    if (row.approval_id !== null) record.approvalId = row.approval_id

    if (row.payload_blob_digest !== null) {
      const verified = readVerifiedBlob(blobs, row.payload_blob_digest)
      record.payload = JsonObjectSchema.parse(JSON.parse(verified))
    } else if (row.payload_json !== null) {
      record.payload = JsonObjectSchema.parse(JSON.parse(row.payload_json))
    }
    return record
  })
}

function enqueueSubagentSteering(
  deps: SubagentRunsRepoDependencies,
  entry: SubagentSteeringEntry
): void {
  deps.database.transaction(() => {
    const db = deps.database.connection
    const existing = prepareCached<[string]>(
      db,
      'SELECT 1 FROM subagent_steering WHERE id = ?'
    ).get(entry.id)
    if (existing) return

    const run = prepareCached<[string], { session_id: string; state: SubagentRunState }>(
      db,
      'SELECT session_id, state FROM subagent_runs WHERE id = ?'
    ).get(entry.runId)
    if (!run) {
      throw new Error(`Unknown subagent run "${entry.runId}".`)
    }
    if (!isActiveSubagentState(run.state)) {
      throw new Error(`Subagent run "${entry.runId}" is no longer active.`)
    }

    const txId = beginTx(db, {
      sessionId: run.session_id,
      actor: deps.ownerId,
      op: 'subagent_steering_enqueued',
      now: entry.createdAt
    })

    prepareCached<[string, string, string, string, number, number]>(
      db,
      `INSERT OR IGNORE INTO subagent_steering (
         id, subagent_run_id, session_id, text,
         status, created_tx, applied_tx, created_at
       ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?)`
    ).run(entry.id, entry.runId, run.session_id, entry.message, txId, entry.createdAt)
  })
}

function expirePendingSteering(database: SessionDatabase, runId: string): void {
  prepareCached<[string]>(
    database.connection,
    `UPDATE subagent_steering
     SET status = 'expired'
     WHERE subagent_run_id = ? AND status = 'pending'`
  ).run(runId)
}

function consumePendingSubagentSteering(
  deps: SubagentRunsRepoDependencies,
  runId: string,
  ids?: readonly string[]
): readonly SubagentSteeringEntry[] {
  if (ids?.length === 0) return []
  return deps.database.transaction(() => {
    const db = deps.database.connection
    const allPending = prepareCached<[string], SubagentSteeringRow>(
      db,
      `SELECT id, subagent_run_id, session_id, text, created_at
       FROM subagent_steering
       WHERE subagent_run_id = ? AND status = 'pending'
       ORDER BY created_at ASC, rowid ASC`
    ).all(runId)
    const idFilter = ids ? new Set(ids) : null
    const pending = idFilter ? allPending.filter((row) => idFilter.has(row.id)) : allPending
    if (pending.length === 0) return []

    const first = pending[0]
    const txId = beginTx(db, {
      sessionId: first.session_id,
      actor: deps.ownerId,
      op: 'subagent_steering_applied',
      now: deps.now()
    })

    const markApplied = prepareCached<[number, string, string]>(
      db,
      `UPDATE subagent_steering
       SET status = 'applied', applied_tx = ?
       WHERE subagent_run_id = ?
         AND status = 'pending'
         AND id = ?`
    )
    for (const row of pending) {
      markApplied.run(txId, runId, row.id)
    }

    return pending.map(
      (row): SubagentSteeringEntry => ({
        id: row.id,
        runId: row.subagent_run_id,
        message: row.text,
        createdAt: row.created_at
      })
    )
  })
}

function loadSubagentWorkerHistory(
  deps: Pick<SubagentRunsRepoDependencies, 'database' | 'eventLog'>,
  runId: string
): SubagentWorkerHistorySnapshot | null {
  const row = prepareCached<[string], { history_blob_digest: string | null }>(
    deps.database.connection,
    'SELECT history_blob_digest FROM subagent_runs WHERE id = ?'
  ).get(runId)
  if (!row || row.history_blob_digest === null) return null

  const blobs = deps.eventLog.blobs
  const verified = readVerifiedBlob(blobs, row.history_blob_digest)
  const {
    historyFormatVersion: _version,
    forkPrefixBlobDigest,
    forkToolsBlobDigest,
    ...history
  } = SubagentWorkerHistoryEnvelopeV2Schema.parse(JSON.parse(verified))
  if (forkPrefixBlobDigest) {
    history.forkPrefix = JSON.parse(readVerifiedBlob(blobs, forkPrefixBlobDigest))
  }
  if (forkToolsBlobDigest) {
    history.forkTools = JSON.parse(readVerifiedBlob(blobs, forkToolsBlobDigest))
  }
  return SubagentWorkerHistorySnapshotSchema.parse(history)
}

export {
  appendSubagentEvent,
  consumePendingSubagentSteering,
  enqueueSubagentSteering,
  expirePendingSteering,
  listSubagentEvents,
  loadSubagentWorkerHistory
}
