import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import * as z from 'zod'

const DEFAULT_BRANCH_ID = 'main'
const MAX_TASK_GRAPH_NODES = 64

const TaskGraphNodeStatusSchema = z.enum([
  'pending',
  'in_progress',
  'blocked',
  'verified',
  'failed',
  'superseded'
])

const ScopeFilesSchema = z.array(z.string())

type TaskGraphNodeStatus = z.infer<typeof TaskGraphNodeStatusSchema>

type TaskGraphNode = {
  nodeId: string
  title: string
  status: TaskGraphNodeStatus
  dependsOn: string[]
  scopeFiles: string[]
  acceptanceCheck?: string
  evidenceReceiptId?: string
  attemptCount: number
  notes?: string
}

type TaskGraphNodeUpsert = {
  nodeId: string
  title: string
  status?: TaskGraphNodeStatus
  dependsOn?: string[]
  scopeFiles?: string[]
  acceptanceCheck?: string
  evidenceReceiptId?: string
  attemptCount?: number
  notes?: string
}

type TaskGraphSnapshot = {
  graphRevision: number
  nodes: TaskGraphNode[]
}

type TaskGraphUpdateInput = {
  expectedGraphRevision: number
  upsertNodes: TaskGraphNodeUpsert[]
  replanFailedNodeId?: string
}

type TaskGraphErrorCode =
  | 'revision_conflict'
  | 'empty_update'
  | 'duplicate_node_id'
  | 'node_limit_exceeded'
  | 'unknown_dependency'
  | 'self_dependency'
  | 'cycle_detected'
  | 'missing_verification_evidence'
  | 'replan_target_not_found'
  | 'replan_target_not_failed'
  | 'verified_node_frozen'

type TaskGraphUpdateResult =
  | {
      readonly ok: true
      readonly snapshot: TaskGraphSnapshot
      readonly replannedNodeIds: readonly string[]
      readonly readyNodeIds: readonly string[]
    }
  | {
      readonly ok: false
      readonly code: TaskGraphErrorCode
      readonly message: string
    }

type TaskNodeRow = {
  node_id: string
  graph_revision: number
  title: string
  status: TaskGraphNodeStatus
  scope_files_json: string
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

interface BoundSessionTaskGraphStore {
  read(): TaskGraphSnapshot
  update(input: TaskGraphUpdateInput): TaskGraphUpdateResult
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function cloneNode(node: TaskGraphNode): TaskGraphNode {
  const copy: TaskGraphNode = {
    nodeId: node.nodeId,
    title: node.title,
    status: node.status,
    dependsOn: [...node.dependsOn],
    scopeFiles: [...node.scopeFiles],
    attemptCount: node.attemptCount
  }
  if (node.acceptanceCheck !== undefined) copy.acceptanceCheck = node.acceptanceCheck
  if (node.evidenceReceiptId !== undefined) copy.evidenceReceiptId = node.evidenceReceiptId
  if (node.notes !== undefined) copy.notes = node.notes
  return copy
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function nodesEqual(left: TaskGraphNode, right: TaskGraphNode): boolean {
  return (
    left.nodeId === right.nodeId &&
    left.title === right.title &&
    left.status === right.status &&
    left.attemptCount === right.attemptCount &&
    left.acceptanceCheck === right.acceptanceCheck &&
    left.evidenceReceiptId === right.evidenceReceiptId &&
    left.notes === right.notes &&
    sameStringArray(left.dependsOn, right.dependsOn) &&
    sameStringArray(left.scopeFiles, right.scopeFiles)
  )
}

function mergeUpsertNode(
  base: TaskGraphNode | undefined,
  upsert: TaskGraphNodeUpsert
): TaskGraphNode {
  const merged: TaskGraphNode = {
    nodeId: upsert.nodeId,
    title: upsert.title,
    status: upsert.status ?? base?.status ?? 'pending',
    dependsOn:
      upsert.dependsOn !== undefined
        ? dedupeStrings(upsert.dependsOn)
        : base
          ? [...base.dependsOn]
          : [],
    scopeFiles:
      upsert.scopeFiles !== undefined
        ? dedupeStrings(upsert.scopeFiles)
        : base
          ? [...base.scopeFiles]
          : [],
    attemptCount: upsert.attemptCount ?? base?.attemptCount ?? 0
  }
  const acceptanceCheck = upsert.acceptanceCheck ?? base?.acceptanceCheck
  if (acceptanceCheck !== undefined) merged.acceptanceCheck = acceptanceCheck
  const evidenceReceiptId = upsert.evidenceReceiptId ?? base?.evidenceReceiptId
  if (evidenceReceiptId !== undefined) merged.evidenceReceiptId = evidenceReceiptId
  const notes = upsert.notes ?? base?.notes
  if (notes !== undefined) merged.notes = notes
  return merged
}

function getReadyNodeIds(snapshot: TaskGraphSnapshot): string[] {
  const byId = new Map<string, TaskGraphNode>()
  for (const node of snapshot.nodes) {
    byId.set(node.nodeId, node)
  }
  const ready: string[] = []
  for (const node of snapshot.nodes) {
    if (node.status !== 'pending') continue
    if (node.dependsOn.every((depId) => byId.get(depId)?.status === 'verified')) {
      ready.push(node.nodeId)
    }
  }
  return ready
}

function computeTransitiveUnverifiedDependents(
  nodeMap: ReadonlyMap<string, TaskGraphNode>,
  failedNodeId: string
): string[] {
  const dependentsByParent = new Map<string, string[]>()
  for (const node of nodeMap.values()) {
    for (const parentId of node.dependsOn) {
      const list = dependentsByParent.get(parentId)
      if (list) list.push(node.nodeId)
      else dependentsByParent.set(parentId, [node.nodeId])
    }
  }
  for (const list of dependentsByParent.values()) {
    list.sort((left, right) => left.localeCompare(right))
  }

  const affected: string[] = [failedNodeId]
  const visited = new Set<string>([failedNodeId])
  const queue: string[] = [failedNodeId]
  while (queue.length > 0) {
    const currentId = queue.shift()
    if (currentId === undefined) break
    const children = dependentsByParent.get(currentId) ?? []
    for (const childId of children) {
      if (visited.has(childId)) continue
      const child = nodeMap.get(childId)
      if (!child) continue
      if (child.status === 'verified' || child.status === 'superseded') continue
      visited.add(childId)
      affected.push(childId)
      queue.push(childId)
    }
  }
  return affected
}

function topologicalSortNodes(nodeMap: ReadonlyMap<string, TaskGraphNode>):
  | { readonly ok: true; readonly ordered: TaskGraphNode[] }
  | {
      readonly ok: false
      readonly code: 'self_dependency' | 'unknown_dependency' | 'cycle_detected'
      readonly message: string
    } {
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()

  for (const node of nodeMap.values()) {
    inDegree.set(node.nodeId, 0)
    dependents.set(node.nodeId, [])
  }

  for (const node of nodeMap.values()) {
    for (const depId of node.dependsOn) {
      if (depId === node.nodeId) {
        return {
          ok: false,
          code: 'self_dependency',
          message: `Task node "${node.nodeId}" cannot depend on itself.`
        }
      }
      if (!nodeMap.has(depId)) {
        return {
          ok: false,
          code: 'unknown_dependency',
          message: `Task node "${node.nodeId}" references unknown dependency "${depId}".`
        }
      }
      inDegree.set(node.nodeId, (inDegree.get(node.nodeId) ?? 0) + 1)
      dependents.get(depId)?.push(node.nodeId)
    }
  }

  const readyQueue: string[] = []
  for (const [nodeId, degree] of inDegree.entries()) {
    if (degree === 0) readyQueue.push(nodeId)
  }
  readyQueue.sort((left, right) => left.localeCompare(right))

  const ordered: TaskGraphNode[] = []
  while (readyQueue.length > 0) {
    const nextId = readyQueue.shift()
    if (nextId === undefined) break
    const node = nodeMap.get(nextId)
    if (node) ordered.push(node)

    for (const childId of dependents.get(nextId) ?? []) {
      const nextDegree = (inDegree.get(childId) ?? 0) - 1
      inDegree.set(childId, nextDegree)
      if (nextDegree === 0) {
        readyQueue.push(childId)
        readyQueue.sort((left, right) => left.localeCompare(right))
      }
    }
  }

  if (ordered.length !== nodeMap.size) {
    const cycleNodes = [...inDegree.entries()]
      .filter(([, degree]) => degree > 0)
      .map(([nodeId]) => nodeId)
      .sort((left, right) => left.localeCompare(right))
    return {
      ok: false,
      code: 'cycle_detected',
      message: `Task graph contains a dependency cycle involving: ${cycleNodes.join(', ')}.`
    }
  }

  return { ok: true, ordered }
}

function validateAndApplySnapshotUpdate(
  current: TaskGraphSnapshot,
  update: TaskGraphUpdateInput
): TaskGraphUpdateResult {
  if (update.expectedGraphRevision !== current.graphRevision) {
    return {
      ok: false,
      code: 'revision_conflict',
      message: `Task graph revision conflict: expected revision ${update.expectedGraphRevision}, current revision is ${current.graphRevision}.`
    }
  }

  if (update.upsertNodes.length === 0 && update.replanFailedNodeId === undefined) {
    return {
      ok: false,
      code: 'empty_update',
      message:
        'Task graph update must include at least one node in upsertNodes or specify replanFailedNodeId.'
    }
  }

  const seenUpsertIds = new Set<string>()
  for (const node of update.upsertNodes) {
    if (seenUpsertIds.has(node.nodeId)) {
      return {
        ok: false,
        code: 'duplicate_node_id',
        message: `Duplicate nodeId "${node.nodeId}" in upsertNodes.`
      }
    }
    seenUpsertIds.add(node.nodeId)
  }

  const nodeMap = new Map<string, TaskGraphNode>()
  const frozenVerifiedIds = new Set<string>()
  for (const existing of current.nodes) {
    const cloned = cloneNode(existing)
    nodeMap.set(cloned.nodeId, cloned)
    if (cloned.status === 'verified') {
      frozenVerifiedIds.add(cloned.nodeId)
    }
  }

  let replannedNodeIds: string[] = []
  if (update.replanFailedNodeId !== undefined) {
    const target = nodeMap.get(update.replanFailedNodeId)
    if (!target) {
      return {
        ok: false,
        code: 'replan_target_not_found',
        message: `Cannot replan unknown node "${update.replanFailedNodeId}".`
      }
    }
    if (target.status !== 'failed') {
      return {
        ok: false,
        code: 'replan_target_not_failed',
        message: `Cannot replan node "${update.replanFailedNodeId}" with status "${target.status}".`
      }
    }

    replannedNodeIds = computeTransitiveUnverifiedDependents(nodeMap, update.replanFailedNodeId)
    for (const affectedId of replannedNodeIds) {
      const affected = nodeMap.get(affectedId)
      if (!affected) continue
      const resetNode: TaskGraphNode = {
        nodeId: affected.nodeId,
        title: affected.title,
        status: 'pending',
        dependsOn: [...affected.dependsOn],
        scopeFiles: [...affected.scopeFiles],
        attemptCount: affected.attemptCount
      }
      if (affected.acceptanceCheck !== undefined) {
        resetNode.acceptanceCheck = affected.acceptanceCheck
      }
      if (affected.notes !== undefined) {
        resetNode.notes = affected.notes
      }
      nodeMap.set(affectedId, resetNode)
    }
  }

  for (const upsert of update.upsertNodes) {
    const base = nodeMap.get(upsert.nodeId)
    const merged = mergeUpsertNode(base, upsert)
    if (
      update.replanFailedNodeId !== undefined &&
      frozenVerifiedIds.has(upsert.nodeId) &&
      base &&
      !nodesEqual(base, merged)
    ) {
      return {
        ok: false,
        code: 'verified_node_frozen',
        message: `Cannot mutate verified node "${upsert.nodeId}" during localized replanning of "${update.replanFailedNodeId}".`
      }
    }
    nodeMap.set(merged.nodeId, merged)
  }

  if (nodeMap.size > MAX_TASK_GRAPH_NODES) {
    return {
      ok: false,
      code: 'node_limit_exceeded',
      message: `Task graph cannot exceed ${MAX_TASK_GRAPH_NODES} nodes (requested ${nodeMap.size}).`
    }
  }

  for (const node of nodeMap.values()) {
    if (
      node.status === 'verified' &&
      node.acceptanceCheck !== undefined &&
      node.acceptanceCheck.trim().length > 0 &&
      (node.evidenceReceiptId === undefined || node.evidenceReceiptId.trim().length === 0)
    ) {
      return {
        ok: false,
        code: 'missing_verification_evidence',
        message: `Task node "${node.nodeId}" declares acceptanceCheck "${node.acceptanceCheck}" and cannot be marked "verified" without a non-empty evidenceReceiptId.`
      }
    }
  }

  const sorted = topologicalSortNodes(nodeMap)
  if (!sorted.ok) return sorted

  const nextSnapshot: TaskGraphSnapshot = {
    graphRevision: current.graphRevision + 1,
    nodes: sorted.ordered
  }
  return {
    ok: true,
    snapshot: nextSnapshot,
    replannedNodeIds,
    readyNodeIds: getReadyNodeIds(nextSnapshot)
  }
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
    const nodeRows = db
      .prepare<[string, string], TaskNodeRow>(
        `SELECT node_id, graph_revision, title, status, scope_files_json,
                acceptance_check, evidence_receipt_id, attempt_count, notes
         FROM working_task_nodes
         WHERE session_id = ? AND branch_id = ?
         ORDER BY node_id ASC`
      )
      .all(sessionId, branchId)

    if (nodeRows.length === 0) {
      return { graphRevision: 0, nodes: [] }
    }

    const edgeRows = db
      .prepare<[string, string], TaskEdgeRow>(
        `SELECT node_id, depends_on_node_id
         FROM working_task_edges
         WHERE session_id = ? AND branch_id = ?
         ORDER BY node_id ASC, depends_on_node_id ASC`
      )
      .all(sessionId, branchId)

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
      const scopeFiles = ScopeFilesSchema.parse(JSON.parse(row.scope_files_json))
      const node: TaskGraphNode = {
        nodeId: row.node_id,
        title: row.title,
        status,
        dependsOn: depsByNode.get(row.node_id) ?? [],
        scopeFiles,
        attemptCount: row.attempt_count
      }
      if (row.acceptance_check !== null) node.acceptanceCheck = row.acceptance_check
      if (row.evidence_receipt_id !== null) node.evidenceReceiptId = row.evidence_receipt_id
      if (row.notes !== null) node.notes = row.notes
      nodeMap.set(node.nodeId, node)
    }

    const sorted = topologicalSortNodes(nodeMap)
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
      const result = validateAndApplySnapshotUpdate(current, input)
      if (!result.ok) return result

      const db = this.database.connection
      const now = options.now ?? this.now()
      const txId = beginTx(db, {
        sessionId,
        actor: options.actor ?? 'agent',
        op: 'task_graph_updated',
        now
      })

      const upsertNode = db.prepare(
        `INSERT INTO working_task_nodes (
           session_id, branch_id, node_id, graph_revision, title, status,
           scope_files_json, acceptance_check, evidence_receipt_id,
           attempt_count, notes, created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, branch_id, node_id) DO UPDATE SET
           graph_revision = excluded.graph_revision,
           title = excluded.title,
           status = excluded.status,
           scope_files_json = excluded.scope_files_json,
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

      db.prepare('DELETE FROM working_task_edges WHERE session_id = ? AND branch_id = ?').run(
        sessionId,
        branchId
      )

      const insertEdge = db.prepare(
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

      db.prepare('DELETE FROM working_task_edges WHERE session_id = ? AND branch_id = ?').run(
        sessionId,
        toBranchId
      )
      db.prepare('DELETE FROM working_task_nodes WHERE session_id = ? AND branch_id = ?').run(
        sessionId,
        toBranchId
      )

      db.prepare(
        `INSERT INTO working_task_nodes (
           session_id, branch_id, node_id, graph_revision, title, status,
           scope_files_json, acceptance_check, evidence_receipt_id,
           attempt_count, notes, created_tx, updated_tx, created_at, updated_at
         )
         SELECT session_id, ?, node_id, graph_revision, title, status,
                scope_files_json, acceptance_check, evidence_receipt_id,
                attempt_count, notes, ?, ?, ?, ?
         FROM working_task_nodes
         WHERE session_id = ? AND branch_id = ?`
      ).run(toBranchId, txId, txId, now, now, sessionId, fromBranchId)

      db.prepare(
        `INSERT INTO working_task_edges (
           session_id, branch_id, node_id, depends_on_node_id
         )
         SELECT session_id, ?, node_id, depends_on_node_id
         FROM working_task_edges
         WHERE session_id = ? AND branch_id = ?`
      ).run(toBranchId, sessionId, fromBranchId)

      return this.read(sessionId, toBranchId)
    })
  }

  bind(
    sessionId: string,
    branchId = DEFAULT_BRANCH_ID,
    options: SessionTaskGraphWriteOptions = {}
  ): BoundSessionTaskGraphStore {
    return {
      read: () => this.read(sessionId, branchId),
      update: (input) => this.update(sessionId, branchId, input, options)
    }
  }
}

export { SessionTaskGraphStore }
export type {
  BoundSessionTaskGraphStore,
  SessionTaskGraphStoreOptions,
  SessionTaskGraphWriteOptions,
  TaskGraphErrorCode,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskGraphNodeUpsert,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult
}
