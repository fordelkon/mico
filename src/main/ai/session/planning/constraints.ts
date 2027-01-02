import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type { SessionEventLog } from '../persistence/event-log'
import { findSessionRow } from '../persistence/primitives'

type SessionConstraintStatus = 'active' | 'superseded' | 'revoked'

type RecordSessionConstraintInput = {
  sessionId: string
  branchId?: string
  kind?: string
  scope?: string
  content: string
  sourceRunId?: string | null
  sourceNodeId?: string | null
  priority?: number
  actor?: string
}

type ReplaceSessionConstraintInput = {
  kind?: string
  scope?: string
  content: string
  sourceRunId?: string | null
  sourceNodeId?: string | null
  priority?: number
  actor?: string
}

type ListSessionConstraintsOptions = {
  branchId?: string
  includeInactive?: boolean
}

type SessionConstraintRecord = {
  id: string
  sessionId: string
  branchId: string
  kind: string
  scope: string
  content: string
  sourceRunId: string | null
  sourceNodeId: string | null
  priority: number
  status: SessionConstraintStatus
  supersededBy: string | null
  createdTx: number
  updatedTx: number
  createdAt: number
  updatedAt: number
}

type SessionConstraintRow = {
  id: string
  session_id: string
  branch_id: string
  kind: string
  scope: string
  content: string
  source_run_id: string | null
  source_node_id: string | null
  priority: number
  status: SessionConstraintStatus
  superseded_by: string | null
  created_tx: number
  updated_tx: number
  created_at: number
  updated_at: number
}

function toConstraintRecord(row: SessionConstraintRow): SessionConstraintRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    branchId: row.branch_id,
    kind: row.kind,
    scope: row.scope,
    content: row.content,
    sourceRunId: row.source_run_id,
    sourceNodeId: row.source_node_id,
    priority: row.priority,
    status: row.status,
    supersededBy: row.superseded_by,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

interface ConstraintsRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
}

/** Owns branch-scoped quarantined non-FIFO `session_constraints` persistence. */
class ConstraintsRepo {
  constructor(private readonly deps: ConstraintsRepoDependencies) {}

  recordConstraint(input: RecordSessionConstraintInput): SessionConstraintRecord {
    const content = input.content.trim()
    if (!content) throw new Error('Constraint content cannot be empty.')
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
        op: 'record_constraint',
        now
      })
      const kind = input.kind ?? 'user_constraint'
      const scope = input.scope ?? 'session'
      const priority = input.priority ?? 100
      prepareCached(
        db,
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        branchId,
        kind,
        scope,
        content,
        input.sourceRunId ?? null,
        input.sourceNodeId ?? null,
        priority,
        txId,
        txId,
        now,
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
        runId: input.sourceRunId ?? null,
        actor,
        action: 'constraint_recorded',
        targetKind: 'session_constraint',
        targetId: id,
        details: { kind, scope, priority },
        now
      })
      return {
        id,
        sessionId: input.sessionId,
        branchId,
        kind,
        scope,
        content,
        sourceRunId: input.sourceRunId ?? null,
        sourceNodeId: input.sourceNodeId ?? null,
        priority,
        status: 'active',
        supersededBy: null,
        createdTx: txId,
        updatedTx: txId,
        createdAt: now,
        updatedAt: now
      }
    })
  }

  listConstraints(
    sessionId: string,
    options: ListSessionConstraintsOptions = {}
  ): SessionConstraintRecord[] {
    const db = this.deps.database.connection
    const session = findSessionRow(db, sessionId)
    const branchId = options.branchId ?? session.active_branch_id
    const sql = options.includeInactive
      ? `SELECT * FROM session_constraints
         WHERE session_id = ? AND branch_id = ?
         ORDER BY priority DESC, created_at ASC, id ASC`
      : `SELECT * FROM session_constraints
         WHERE session_id = ? AND branch_id = ? AND status = 'active'
         ORDER BY priority DESC, created_at ASC, id ASC`
    const rows = prepareCached<[string, string], SessionConstraintRow>(db, sql).all(
      sessionId,
      branchId
    )
    return rows.map(toConstraintRecord)
  }

  supersedeConstraint(
    sessionId: string,
    constraintId: string,
    replacement: ReplaceSessionConstraintInput
  ): SessionConstraintRecord {
    const content = replacement.content.trim()
    if (!content) throw new Error('Constraint content cannot be empty.')
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      findSessionRow(db, sessionId)
      const existing = prepareCached<[string, string], SessionConstraintRow>(
        db,
        'SELECT * FROM session_constraints WHERE session_id = ? AND id = ?'
      ).get(sessionId, constraintId)
      if (!existing) throw new Error('Constraint does not exist.')
      if (existing.status !== 'active') throw new Error('Constraint is no longer active.')

      const newId = this.deps.createId()
      const now = this.deps.now()
      const actor = replacement.actor ?? this.deps.ownerId
      const txId = beginTx(db, {
        sessionId,
        actor,
        op: 'supersede_constraint',
        now
      })
      const kind = replacement.kind ?? existing.kind
      const scope = replacement.scope ?? existing.scope
      const priority = replacement.priority ?? existing.priority
      prepareCached<[string, number, number, string, string]>(
        db,
        `UPDATE session_constraints
         SET status = 'superseded', superseded_by = ?, updated_tx = ?, updated_at = ?
         WHERE session_id = ? AND id = ?`
      ).run(newId, txId, now, sessionId, constraintId)
      prepareCached(
        db,
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      ).run(
        newId,
        sessionId,
        existing.branch_id,
        kind,
        scope,
        content,
        replacement.sourceRunId ?? existing.source_run_id,
        replacement.sourceNodeId ?? existing.source_node_id,
        priority,
        txId,
        txId,
        now,
        now
      )
      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, sessionId)
      return {
        id: newId,
        sessionId,
        branchId: existing.branch_id,
        kind,
        scope,
        content,
        sourceRunId: replacement.sourceRunId ?? existing.source_run_id,
        sourceNodeId: replacement.sourceNodeId ?? existing.source_node_id,
        priority,
        status: 'active',
        supersededBy: null,
        createdTx: txId,
        updatedTx: txId,
        createdAt: now,
        updatedAt: now
      }
    })
  }

  revokeConstraint(sessionId: string, constraintId: string): boolean {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      findSessionRow(db, sessionId)
      const now = this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'revoke_constraint',
        now
      })
      const result = prepareCached<[number, number, string, string]>(
        db,
        `UPDATE session_constraints
         SET status = 'revoked', updated_tx = ?, updated_at = ?
         WHERE session_id = ? AND id = ? AND status = 'active'`
      ).run(txId, now, sessionId, constraintId)
      if (result.changes > 0) {
        prepareCached<[number, number, string]>(
          db,
          'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
        ).run(txId, now, sessionId)
      }
      return result.changes > 0
    })
  }

  /** Copies active constraints onto `toBranchId` inside an active caller transaction. */
  cloneBranchInTx(input: {
    sessionId: string
    fromBranchId: string
    toBranchId: string
    txId: number
    now: number
  }): void {
    const db = this.deps.database.connection
    const inheritedConstraints = prepareCached<
      [string, string],
      {
        kind: string
        scope: string
        content: string
        source_run_id: string | null
        source_node_id: string | null
        priority: number
      }
    >(
      db,
      `SELECT kind, scope, content, source_run_id, source_node_id, priority
       FROM session_constraints
       WHERE session_id = ? AND branch_id = ? AND status = 'active'
       ORDER BY priority DESC, created_at ASC`
    ).all(input.sessionId, input.fromBranchId)
    const copyConstraint = prepareCached(
      db,
      `INSERT INTO session_constraints (
         id, session_id, branch_id, kind, scope, content,
         source_run_id, source_node_id, priority, status, superseded_by,
         created_tx, updated_tx, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
    )
    for (const item of inheritedConstraints) {
      copyConstraint.run(
        this.deps.createId(),
        input.sessionId,
        input.toBranchId,
        item.kind,
        item.scope,
        item.content,
        item.source_run_id,
        item.source_node_id,
        item.priority,
        input.txId,
        input.txId,
        input.now,
        input.now
      )
    }
  }
}

export type {
  ConstraintsRepoDependencies,
  ListSessionConstraintsOptions,
  RecordSessionConstraintInput,
  ReplaceSessionConstraintInput,
  SessionConstraintRecord,
  SessionConstraintStatus
}
export { ConstraintsRepo }
