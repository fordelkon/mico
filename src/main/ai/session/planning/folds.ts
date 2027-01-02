import { canonicalJson } from '@main/data/canonical-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type { SessionEventLog } from '../persistence/event-log'
import { findSessionRow, StringArraySchema } from '../persistence/primitives'

type ContextFoldStatus = 'active' | 'superseded' | 'reverted'

type RecordContextFoldInput = {
  sessionId: string
  branchId?: string
  runId?: string | null
  startSequence: number
  endSequence: number
  summary: string
  retainedHandles?: readonly string[]
  estimatedSavedTokens?: number
  actor?: string
}

type ListContextFoldsOptions = {
  branchId?: string
  includeInactive?: boolean
}

type ContextFoldRecord = {
  id: string
  sessionId: string
  branchId: string
  runId: string | null
  startSequence: number
  endSequence: number
  summary: string
  summaryBlobDigest: string | null
  retainedHandles: string[]
  estimatedSavedTokens: number
  status: ContextFoldStatus
  createdTx: number
  updatedTx: number
  createdAt: number
}

type ContextFoldRow = {
  id: string
  session_id: string
  branch_id: string
  run_id: string | null
  start_sequence: number
  end_sequence: number
  summary: string
  summary_blob_digest: string | null
  retained_handles_json: string
  estimated_saved_tokens: number
  status: ContextFoldStatus
  created_tx: number
  updated_tx: number
  created_at: number
}

function toContextFoldRecord(row: ContextFoldRow): ContextFoldRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    branchId: row.branch_id,
    runId: row.run_id,
    startSequence: row.start_sequence,
    endSequence: row.end_sequence,
    summary: row.summary,
    summaryBlobDigest: row.summary_blob_digest,
    retainedHandles: StringArraySchema.parse(JSON.parse(row.retained_handles_json)),
    estimatedSavedTokens: row.estimated_saved_tokens,
    status: row.status,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at
  }
}

interface FoldsRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly getLatestCheckpointCoverage: (sessionId: string) => number
}

/** Owns branch-scoped `context_folds` persistence and sequence-range resolution. */
class FoldsRepo {
  constructor(private readonly deps: FoldsRepoDependencies) {}

  resolveFoldSequenceRange(
    sessionId: string,
    coveredToolCallIds?: readonly string[]
  ): { startSequence: number; endSequence: number } | null {
    const db = this.deps.database.connection
    if (coveredToolCallIds && coveredToolCallIds.length > 0) {
      const placeholders = coveredToolCallIds.map(() => '?').join(', ')
      const params: string[] = [sessionId, ...coveredToolCallIds]
      const row = db
        .prepare<string[], { minSeq: number | null; maxSeq: number | null }>(
          `SELECT MIN(COALESCE(started_seq, settled_seq)) AS minSeq,
                  MAX(COALESCE(settled_seq, started_seq)) AS maxSeq
           FROM tool_ledger
           WHERE session_id = ? AND tool_call_id IN (${placeholders})`
        )
        .get(...params)
      if (
        row &&
        row.minSeq !== null &&
        row.maxSeq !== null &&
        row.minSeq >= 1 &&
        row.maxSeq >= row.minSeq
      ) {
        return { startSequence: row.minSeq, endSequence: row.maxSeq }
      }
    }
    const maxRow = prepareCached<[string], { maxSeq: number | null }>(
      db,
      'SELECT MAX(session_sequence) AS maxSeq FROM session_nodes WHERE session_id = ?'
    ).get(sessionId)
    if (!maxRow || maxRow.maxSeq === null || maxRow.maxSeq < 1) return null
    const checkpointSeq = this.deps.getLatestCheckpointCoverage(sessionId)
    const startSequence = Math.min(maxRow.maxSeq, Math.max(1, checkpointSeq + 1))
    return { startSequence, endSequence: maxRow.maxSeq }
  }

  recordContextFold(input: RecordContextFoldInput): ContextFoldRecord {
    const summary = input.summary.trim()
    if (!summary) throw new Error('Context fold summary cannot be empty.')
    if (
      !Number.isInteger(input.startSequence) ||
      !Number.isInteger(input.endSequence) ||
      input.startSequence < 1 ||
      input.endSequence < input.startSequence
    ) {
      throw new Error('Context fold requires a valid non-empty sequence range.')
    }
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const session = findSessionRow(db, input.sessionId)
      const branchId = input.branchId ?? session.active_branch_id
      const id = this.deps.createId()
      const now = this.deps.now()
      const actor = input.actor ?? this.deps.ownerId
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor,
        op: 'record_context_fold',
        now
      })
      const summaryBlob = this.deps.eventLog.blobs.putText(summary, {
        encoding: 'utf-8',
        txId,
        now
      })
      const retainedHandles = [...(input.retainedHandles ?? [])]
      const estimatedSavedTokens = Math.max(0, Math.trunc(input.estimatedSavedTokens ?? 0))
      prepareCached(
        db,
        `INSERT INTO context_folds (
           id, session_id, branch_id, run_id, start_sequence, end_sequence,
           summary, summary_blob_digest, retained_handles_json, estimated_saved_tokens,
           status, created_tx, updated_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        branchId,
        input.runId ?? null,
        input.startSequence,
        input.endSequence,
        summary,
        summaryBlob.digest,
        canonicalJson(retainedHandles),
        estimatedSavedTokens,
        txId,
        txId,
        now
      )
      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, input.sessionId)
      this.deps.eventLog.recordAudit({
        txId,
        sessionId: input.sessionId,
        branchId,
        runId: input.runId ?? null,
        actor,
        action: 'context_fold_recorded',
        targetKind: 'context_fold',
        targetId: id,
        details: {
          startSequence: input.startSequence,
          endSequence: input.endSequence,
          estimatedSavedTokens
        },
        now
      })
      return {
        id,
        sessionId: input.sessionId,
        branchId,
        runId: input.runId ?? null,
        startSequence: input.startSequence,
        endSequence: input.endSequence,
        summary,
        summaryBlobDigest: summaryBlob.digest,
        retainedHandles,
        estimatedSavedTokens,
        status: 'active',
        createdTx: txId,
        updatedTx: txId,
        createdAt: now
      }
    })
  }

  listContextFolds(sessionId: string, options: ListContextFoldsOptions = {}): ContextFoldRecord[] {
    const db = this.deps.database.connection
    const session = findSessionRow(db, sessionId)
    const branchId = options.branchId ?? session.active_branch_id
    const sql = options.includeInactive
      ? `SELECT * FROM context_folds
         WHERE session_id = ? AND branch_id = ?
         ORDER BY start_sequence ASC, end_sequence ASC, created_at ASC`
      : `SELECT * FROM context_folds
         WHERE session_id = ? AND branch_id = ? AND status = 'active'
         ORDER BY start_sequence ASC, end_sequence ASC, created_at ASC`
    const rows = prepareCached<[string, string], ContextFoldRow>(db, sql).all(sessionId, branchId)
    return rows.map(toContextFoldRecord)
  }

  revertContextFold(sessionId: string, foldId: string): boolean {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      findSessionRow(db, sessionId)
      const now = this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'revert_context_fold',
        now
      })
      const result = prepareCached<[number, string, string]>(
        db,
        `UPDATE context_folds
         SET status = 'reverted', updated_tx = ?
         WHERE session_id = ? AND id = ? AND status = 'active'`
      ).run(txId, sessionId, foldId)
      if (result.changes > 0) {
        prepareCached<[number, number, string]>(
          db,
          'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
        ).run(txId, now, sessionId)
      }
      return result.changes > 0
    })
  }
}

export type {
  ContextFoldRecord,
  ContextFoldStatus,
  FoldsRepoDependencies,
  ListContextFoldsOptions,
  RecordContextFoldInput
}
export { FoldsRepo }
