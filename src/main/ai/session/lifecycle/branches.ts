import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import type { SessionEventLog } from '../persistence/event-log'
import { findSessionRow } from '../persistence/primitives'
import type { SessionRuns } from './runs'

type BranchSessionOptions = {
  parentBranchId?: string
  name?: string
  activate?: boolean
  actor?: string
}

type SessionBranchRecord = {
  id: string
  sessionId: string
  parentBranchId: string | null
  forkNodeId: string | null
  headNodeId: string | null
  name: string
  createdTx: number
  createdAt: number
}

type SessionBranchRow = {
  id: string
  session_id: string
  parent_branch_id: string | null
  fork_node_id: string | null
  head_node_id: string | null
  name: string
  created_tx: number
  created_at: number
}

type BranchCloneInTxInput = {
  sessionId: string
  fromBranchId: string
  toBranchId: string
  txId: number
  now: number
}

function toBranchRecord(row: SessionBranchRow): SessionBranchRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    parentBranchId: row.parent_branch_id,
    forkNodeId: row.fork_node_id,
    headNodeId: row.head_node_id,
    name: row.name,
    createdTx: row.created_tx,
    createdAt: row.created_at
  }
}

interface BranchesRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly runs: SessionRuns
  readonly cloneConstraintsBranchInTx: (input: BranchCloneInTxInput) => void
  readonly cloneTaskGraphBranchInTx: (input: BranchCloneInTxInput) => void
}

/** Owns session branch creation, inheritance of constraints/task DAG, listing, and switching. */
class BranchesRepo {
  constructor(private readonly deps: BranchesRepoDependencies) {}

  activeBranchId(sessionId: string): string {
    return findSessionRow(this.deps.database.connection, sessionId).active_branch_id
  }

  branchSession(
    sessionId: string,
    targetNodeId: string,
    options: BranchSessionOptions = {}
  ): SessionBranchRecord {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      findSessionRow(db, sessionId)
      const activate = options.activate ?? true
      if (activate) this.deps.runs.assertIdle(sessionId)
      const targetNode = db
        .prepare<[string, string], { id: string; branch_id: string }>(
          'SELECT id, branch_id FROM session_nodes WHERE session_id = ? AND id = ?'
        )
        .get(sessionId, targetNodeId)
      if (!targetNode) throw new Error('Target node does not exist in this session.')
      // A new branch may still point to an ancestor's node until its first turn.
      const parentBranchId = options.parentBranchId ?? targetNode.branch_id
      if (
        options.parentBranchId &&
        !this.listBranches(sessionId).some(
          (branch) => branch.id === parentBranchId && branch.headNodeId === targetNode.id
        )
      ) {
        throw new Error('The branch changed. Refresh the conversation and try again.')
      }

      const now = this.deps.now()
      const actor = options.actor ?? this.deps.ownerId
      const branchId = this.deps.createId()
      const branchName = options.name?.trim() || `branch-${branchId.slice(0, 8)}`
      const txId = beginTx(db, {
        sessionId,
        actor,
        op: 'branch_session',
        now
      })

      db.prepare(
        `INSERT INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        branchId,
        sessionId,
        parentBranchId,
        targetNode.id,
        targetNode.id,
        branchName,
        txId,
        now
      )

      const cloneInput: BranchCloneInTxInput = {
        sessionId,
        fromBranchId: parentBranchId,
        toBranchId: branchId,
        txId,
        now
      }
      // Inherit active quarantined non-FIFO constraints and structured Task DAG independently.
      this.deps.cloneConstraintsBranchInTx(cloneInput)
      this.deps.cloneTaskGraphBranchInTx(cloneInput)

      if (activate) {
        db.prepare(
          'UPDATE sessions SET active_branch_id = ?, head_tx_id = ?, updated_at = ? WHERE id = ?'
        ).run(branchId, txId, now, sessionId)
      } else {
        db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
          txId,
          now,
          sessionId
        )
      }

      this.deps.eventLog.recordAudit({
        txId,
        sessionId,
        branchId,
        actor,
        action: 'branch_created',
        targetKind: 'session_node',
        targetId: targetNode.id,
        details: { parentBranchId, name: branchName, activated: activate },
        now
      })

      return {
        id: branchId,
        sessionId,
        parentBranchId,
        forkNodeId: targetNode.id,
        headNodeId: targetNode.id,
        name: branchName,
        createdTx: txId,
        createdAt: now
      }
    })
  }

  listBranches(sessionId: string): SessionBranchRecord[] {
    findSessionRow(this.deps.database.connection, sessionId)
    const rows = this.deps.database.connection
      .prepare<[string], SessionBranchRow>(
        `SELECT id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         FROM session_branches
         WHERE session_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(sessionId)
    return rows.map(toBranchRecord)
  }

  switchBranch(sessionId: string, branchId: string): SessionBranchRecord {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      findSessionRow(db, sessionId)
      this.deps.runs.assertIdle(sessionId)
      const branch = db
        .prepare<[string, string], SessionBranchRow>(
          `SELECT id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
           FROM session_branches
           WHERE session_id = ? AND id = ?`
        )
        .get(sessionId, branchId)
      if (!branch) throw new Error('Branch does not exist in this session.')
      const now = this.deps.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.deps.ownerId,
        op: 'switch_branch',
        now
      })
      db.prepare(
        'UPDATE sessions SET active_branch_id = ?, head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(branchId, txId, now, sessionId)
      return toBranchRecord(branch)
    })
  }
}

export type {
  BranchCloneInTxInput,
  BranchesRepoDependencies,
  BranchSessionOptions,
  SessionBranchRecord
}
export { BranchesRepo }
