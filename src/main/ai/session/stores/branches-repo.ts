import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { SessionEventLog } from '../journal/event-log'
import type { SessionRuns } from '../runs'
import type { SessionRow } from './session-crud-repo'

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
  readonly findSession: (sessionId: string) => SessionRow
}

/** Owns session branch creation, inheritance of constraints/task DAG, listing, and switching. */
class BranchesRepo {
  constructor(private readonly deps: BranchesRepoDependencies) {}

  activeBranchId(sessionId: string): string {
    return this.deps.findSession(sessionId).active_branch_id
  }

  branchSession(
    sessionId: string,
    targetNodeId: string,
    options: BranchSessionOptions = {}
  ): SessionBranchRecord {
    return this.deps.database.transaction(() => {
      this.deps.findSession(sessionId)
      const activate = options.activate ?? true
      if (activate) this.deps.runs.assertIdle(sessionId)
      const db = this.deps.database.connection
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

      // Inherit active quarantined non-FIFO constraints onto the forked branch independently.
      const inheritedConstraints = db
        .prepare<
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
          `SELECT kind, scope, content, source_run_id, source_node_id, priority
           FROM session_constraints
           WHERE session_id = ? AND branch_id = ? AND status = 'active'
           ORDER BY priority DESC, created_at ASC`
        )
        .all(sessionId, parentBranchId)
      const copyConstraint = db.prepare(
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      )
      for (const item of inheritedConstraints) {
        copyConstraint.run(
          this.deps.createId(),
          sessionId,
          branchId,
          item.kind,
          item.scope,
          item.content,
          item.source_run_id,
          item.source_node_id,
          item.priority,
          txId,
          txId,
          now,
          now
        )
      }

      // Inherit the structured Task DAG independently onto the forked branch.
      db.prepare(
        `INSERT INTO working_task_nodes (
           session_id, branch_id, node_id, graph_revision, title, status,
           scope_files_json, role, assigned_run_id, isolation_mode,
           acceptance_check, evidence_receipt_id,
           attempt_count, notes, created_tx, updated_tx, created_at, updated_at
         )
         SELECT session_id, ?, node_id, graph_revision, title, status,
                scope_files_json, role, assigned_run_id, isolation_mode,
                acceptance_check, evidence_receipt_id,
                attempt_count, notes, ?, ?, ?, ?
         FROM working_task_nodes
         WHERE session_id = ? AND branch_id = ?`
      ).run(branchId, txId, txId, now, now, sessionId, parentBranchId)
      db.prepare(
        `INSERT INTO working_task_edges (
           session_id, branch_id, node_id, depends_on_node_id
         )
         SELECT session_id, ?, node_id, depends_on_node_id
         FROM working_task_edges
         WHERE session_id = ? AND branch_id = ?`
      ).run(branchId, sessionId, parentBranchId)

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
    this.deps.findSession(sessionId)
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
      this.deps.findSession(sessionId)
      this.deps.runs.assertIdle(sessionId)
      const db = this.deps.database.connection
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

export type { BranchesRepoDependencies, BranchSessionOptions, SessionBranchRecord }
export { BranchesRepo }
