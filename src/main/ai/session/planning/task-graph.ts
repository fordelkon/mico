import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type { SessionTaskGraphPort } from '@mico/coding-agent'
import {
  sortTaskGraphNodes,
  type TaskGraphNode,
  type TaskGraphNodeStatus,
  type TaskGraphSnapshot,
  type TaskGraphUpdateInput,
  type TaskGraphUpdateResult,
  validateAndApplyTaskGraphUpdate
} from '@mico/protocol'
import { SubagentIsolationModeSchema, TaskGraphNodeStatusSchema } from '@mico/protocol/schemas'
import { DEFAULT_BRANCH_ID, StringArraySchema } from '../persistence/primitives'

type TaskNodeRow = {
  node_id: string
  graph_revision: number
  title: string
  status: TaskGraphNodeStatus
  scope_files_json: string
  role: string | null
  assigned_run_id: string | null
  isolation_mode: string | null
  acceptance_check: string | null
  evidence_receipt_id: string | null
  attempt_count: number
  notes: string | null
}

type TaskEdgeRow = {
  node_id: string
  depends_on_node_id: string
}

interface SessionTaskGraphStoreOptions {
  readonly database: SessionDatabase
  readonly now?: () => number
}

interface SessionTaskGraphWriteOptions {
  readonly actor?: string
  readonly now?: number
}

/**
 * SQLite-backed durable Task DAG store using `working_task_nodes` and `working_task_edges`.
 * Every write runs in a single atomic SQLite transaction fenced by `mvcc_tx` and CAS `graphRevision`.
 */
class SessionTaskGraphStore {
  private readonly database: SessionDatabase
  private readonly now: () => number

  constructor(options: SessionTaskGraphStoreOptions) {
    this.database = options.database
    this.now = options.now ?? (() => Date.now())
  }

  read(sessionId: string, branchId = DEFAULT_BRANCH_ID): TaskGraphSnapshot {
    const db = this.database.connection
    const nodeRows = prepareCached<[string, string], TaskNodeRow>(
      db,
      `SELECT node_id, graph_revision, title, status, scope_files_json,
              role, assigned_run_id, isolation_mode,
              acceptance_check, evidence_receipt_id, attempt_count, notes
       FROM working_task_nodes
       WHERE session_id = ? AND branch_id = ?
       ORDER BY node_id ASC`
    ).all(sessionId, branchId)

    if (nodeRows.length === 0) {
      return { graphRevision: 0, nodes: [] }
    }

    const edgeRows = prepareCached<[string, string], TaskEdgeRow>(
      db,
      `SELECT node_id, depends_on_node_id
       FROM working_task_edges
       WHERE session_id = ? AND branch_id = ?
       ORDER BY node_id ASC, depends_on_node_id ASC`
    ).all(sessionId, branchId)

    const depsByNode = new Map<string, string[]>()
    for (const edge of edgeRows) {
      const list = depsByNode.get(edge.node_id)
      if (list) list.push(edge.depends_on_node_id)
      else depsByNode.set(edge.node_id, [edge.depends_on_node_id])
    }

    let graphRevision = 0
    const nodeMap = new Map<string, TaskGraphNode>()
    for (const row of nodeRows) {
      if (row.graph_revision > graphRevision) {
        graphRevision = row.graph_revision
      }
      const status = TaskGraphNodeStatusSchema.parse(row.status)
      const scopeFiles = StringArraySchema.parse(JSON.parse(row.scope_files_json))
      const node: TaskGraphNode = {
        nodeId: row.node_id,
        title: row.title,
        status,
        dependsOn: depsByNode.get(row.node_id) ?? [],
        scopeFiles,
        attemptCount: row.attempt_count
      }
      if (row.role !== null) node.role = row.role
      if (row.assigned_run_id !== null) node.assignedRunId = row.assigned_run_id
      if (row.isolation_mode !== null) {
        node.isolationMode = SubagentIsolationModeSchema.parse(row.isolation_mode)
      }
      if (row.acceptance_check !== null) node.acceptanceCheck = row.acceptance_check
      if (row.evidence_receipt_id !== null) node.evidenceReceiptId = row.evidence_receipt_id
      if (row.notes !== null) node.notes = row.notes
      nodeMap.set(node.nodeId, node)
    }

    const sorted = sortTaskGraphNodes(nodeMap)
    const nodes = sorted.ok ? sorted.ordered : [...nodeMap.values()]
    return { graphRevision, nodes }
  }

  update(
    sessionId: string,
    branchId: string,
    input: TaskGraphUpdateInput,
    options: SessionTaskGraphWriteOptions = {}
  ): TaskGraphUpdateResult {
    return this.database.transaction(() => {
      const current = this.read(sessionId, branchId)
      const result = validateAndApplyTaskGraphUpdate(current, input)
      if (!result.ok) return result

      const db = this.database.connection
      const now = options.now ?? this.now()
      const txId = beginTx(db, {
        sessionId,
        actor: options.actor ?? 'agent',
        op: 'task_graph_updated',
        now
      })

      const upsertNode = prepareCached(
        db,
        `INSERT INTO working_task_nodes (
           session_id, branch_id, node_id, graph_revision, title, status,
           scope_files_json, role, assigned_run_id, isolation_mode,
           acceptance_check, evidence_receipt_id,
           attempt_count, notes, created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, branch_id, node_id) DO UPDATE SET
           graph_revision = excluded.graph_revision,
           title = excluded.title,
           status = excluded.status,
           scope_files_json = excluded.scope_files_json,
           role = excluded.role,
           assigned_run_id = excluded.assigned_run_id,
           isolation_mode = excluded.isolation_mode,
           acceptance_check = excluded.acceptance_check,
           evidence_receipt_id = excluded.evidence_receipt_id,
           attempt_count = excluded.attempt_count,
           notes = excluded.notes,
           updated_tx = excluded.updated_tx,
           updated_at = excluded.updated_at`
      )

      for (const node of result.snapshot.nodes) {
        upsertNode.run(
          sessionId,
          branchId,
          node.nodeId,
          result.snapshot.graphRevision,
          node.title,
          node.status,
          JSON.stringify(node.scopeFiles),
          node.role ?? null,
          node.assignedRunId ?? null,
          node.isolationMode ?? null,
          node.acceptanceCheck ?? null,
          node.evidenceReceiptId ?? null,
          node.attemptCount,
          node.notes ?? null,
          txId,
          txId,
          now,
          now
        )
      }

      prepareCached<[string, string]>(
        db,
        'DELETE FROM working_task_edges WHERE session_id = ? AND branch_id = ?'
      ).run(sessionId, branchId)

      const insertEdge = prepareCached<[string, string, string, string]>(
        db,
        `INSERT INTO working_task_edges (
           session_id, branch_id, node_id, depends_on_node_id
         ) VALUES (?, ?, ?, ?)`
      )

      for (const node of result.snapshot.nodes) {
        for (const depId of node.dependsOn) {
          insertEdge.run(sessionId, branchId, node.nodeId, depId)
        }
      }

      return result
    })
  }

  /** Clones task nodes and edges onto `toBranchId` inside an active caller transaction. */
  cloneBranchInTx(input: {
    sessionId: string
    fromBranchId: string
    toBranchId: string
    txId: number
    now: number
    replaceExisting?: boolean
  }): void {
    if (input.fromBranchId === input.toBranchId) return
    const db = this.database.connection
    if (input.replaceExisting) {
      prepareCached<[string, string]>(
        db,
        'DELETE FROM working_task_edges WHERE session_id = ? AND branch_id = ?'
      ).run(input.sessionId, input.toBranchId)
      prepareCached<[string, string]>(
        db,
        'DELETE FROM working_task_nodes WHERE session_id = ? AND branch_id = ?'
      ).run(input.sessionId, input.toBranchId)
    }

    prepareCached<[string, number, number, number, number, string, string]>(
      db,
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
    ).run(
      input.toBranchId,
      input.txId,
      input.txId,
      input.now,
      input.now,
      input.sessionId,
      input.fromBranchId
    )

    prepareCached<[string, string, string]>(
      db,
      `INSERT INTO working_task_edges (
         session_id, branch_id, node_id, depends_on_node_id
       )
       SELECT session_id, ?, node_id, depends_on_node_id
       FROM working_task_edges
       WHERE session_id = ? AND branch_id = ?`
    ).run(input.toBranchId, input.sessionId, input.fromBranchId)
  }

  cloneBranch(
    sessionId: string,
    fromBranchId: string,
    toBranchId: string,
    options: SessionTaskGraphWriteOptions = {}
  ): TaskGraphSnapshot {
    if (fromBranchId === toBranchId) {
      return this.read(sessionId, fromBranchId)
    }

    return this.database.transaction(() => {
      const db = this.database.connection
      const now = options.now ?? this.now()
      const txId = beginTx(db, {
        sessionId,
        actor: options.actor ?? 'system',
        op: 'task_graph_branch_cloned',
        now
      })

      this.cloneBranchInTx({
        sessionId,
        fromBranchId,
        toBranchId,
        txId,
        now,
        replaceExisting: true
      })

      return this.read(sessionId, toBranchId)
    })
  }

  bind(
    sessionId: string,
    branchId = DEFAULT_BRANCH_ID,
    options: SessionTaskGraphWriteOptions = {}
  ) {
    return {
      read: () => this.read(sessionId, branchId),
      update: (input: TaskGraphUpdateInput) => this.update(sessionId, branchId, input, options)
    } satisfies SessionTaskGraphPort
  }
}

export type { SessionTaskGraphStoreOptions, SessionTaskGraphWriteOptions }
export { SessionTaskGraphStore }
