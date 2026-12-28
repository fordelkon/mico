import type { SubagentIsolationMode, SubagentRoleId } from './subagent'

const READ_TASK_GRAPH = 'ReadTaskGraph'
const UPDATE_TASK_GRAPH = 'UpdateTaskGraph'

const MAX_TASK_GRAPH_NODES = 64
const MAX_TASK_GRAPH_NODE_ID_CHARS = 64
const MAX_TASK_GRAPH_TITLE_CHARS = 240
const MAX_TASK_GRAPH_SCOPE_FILES = 32
const MAX_TASK_GRAPH_DEPENDS_ON = 32
const MAX_TASK_GRAPH_NOTES_CHARS = 1_000
const MAX_TASK_GRAPH_ACCEPTANCE_CHARS = 400
const MAX_TASK_GRAPH_RECEIPT_ID_CHARS = 128

const TASK_GRAPH_NODE_STATUSES = [
  'pending',
  'in_progress',
  'blocked',
  'verified',
  'failed',
  'superseded'
] as const

type TaskGraphNodeStatus = (typeof TASK_GRAPH_NODE_STATUSES)[number]

type TaskGraphNode = {
  nodeId: string
  title: string
  status: TaskGraphNodeStatus
  dependsOn: string[]
  scopeFiles: string[]
  role?: SubagentRoleId
  assignedRunId?: string
  isolationMode?: SubagentIsolationMode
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
  role?: SubagentRoleId
  assignedRunId?: string
  isolationMode?: SubagentIsolationMode
  acceptanceCheck?: string
  evidenceReceiptId?: string
  attemptCount?: number
  notes?: string
}

type TaskGraphSnapshot = {
  graphRevision: number
  nodes: TaskGraphNode[]
}

/** The host checks the receipt against its current branch, goal, inputs and tested artifact. */
type TaskGraphEvidenceVerifier = (node: Readonly<TaskGraphNode>) => boolean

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
  if (node.role !== undefined) copy.role = node.role
  if (node.assignedRunId !== undefined) copy.assignedRunId = node.assignedRunId
  if (node.isolationMode !== undefined) copy.isolationMode = node.isolationMode
  if (node.acceptanceCheck !== undefined) copy.acceptanceCheck = node.acceptanceCheck
  if (node.evidenceReceiptId !== undefined) copy.evidenceReceiptId = node.evidenceReceiptId
  if (node.notes !== undefined) copy.notes = node.notes
  return copy
}

function createEmptyTaskGraphSnapshot(): TaskGraphSnapshot {
  return { graphRevision: 0, nodes: [] }
}

// Graph edges and paths are deduplicated. SQLite can return them in a different order.
function sameReferences(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item))
}

function nodesEqual(left: TaskGraphNode, right: TaskGraphNode): boolean {
  return (
    left.nodeId === right.nodeId &&
    left.title === right.title &&
    left.status === right.status &&
    left.role === right.role &&
    left.assignedRunId === right.assignedRunId &&
    left.isolationMode === right.isolationMode &&
    left.attemptCount === right.attemptCount &&
    left.acceptanceCheck === right.acceptanceCheck &&
    left.evidenceReceiptId === right.evidenceReceiptId &&
    left.notes === right.notes &&
    sameReferences(left.dependsOn, right.dependsOn) &&
    sameReferences(left.scopeFiles, right.scopeFiles)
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

  const role = upsert.role ?? base?.role
  if (role !== undefined) merged.role = role

  const assignedRunId = upsert.assignedRunId ?? base?.assignedRunId
  if (assignedRunId !== undefined) merged.assignedRunId = assignedRunId

  const isolationMode = upsert.isolationMode ?? base?.isolationMode
  if (isolationMode !== undefined) merged.isolationMode = isolationMode

  const acceptanceCheck = upsert.acceptanceCheck ?? base?.acceptanceCheck
  if (acceptanceCheck !== undefined) merged.acceptanceCheck = acceptanceCheck

  const evidenceReceiptId = upsert.evidenceReceiptId ?? base?.evidenceReceiptId
  if (evidenceReceiptId !== undefined) merged.evidenceReceiptId = evidenceReceiptId

  const notes = upsert.notes ?? base?.notes
  if (notes !== undefined) merged.notes = notes

  return merged
}

/** Planning readiness reflects reported statuses only. */
function getReadyTaskNodes(snapshot: TaskGraphSnapshot): TaskGraphNode[] {
  const byId = new Map<string, TaskGraphNode>()
  for (const node of snapshot.nodes) {
    byId.set(node.nodeId, node)
  }

  const ready: TaskGraphNode[] = []
  for (const node of snapshot.nodes) {
    if (node.status !== 'pending') continue
    const allDependenciesVerified = node.dependsOn.every(
      (depId) => byId.get(depId)?.status === 'verified'
    )
    if (allDependenciesVerified) ready.push(cloneNode(node))
  }
  return ready
}

/** Recheck the entire dependency chain at dispatch. A plan alone cannot attest to any check. */
function getDispatchableTaskNodes(
  snapshot: TaskGraphSnapshot,
  verifyEvidence?: TaskGraphEvidenceVerifier
): TaskGraphNode[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.nodeId, node]))
  if (byId.size !== snapshot.nodes.length) return []
  const sorted = sortTaskGraphNodes(byId)
  if (!sorted.ok) return []

  const accepted = new Set<string>()
  const dispatchable: TaskGraphNode[] = []
  for (const node of sorted.ordered) {
    if (!node.dependsOn.every((id) => accepted.has(id))) continue
    if (node.status === 'pending') {
      dispatchable.push(cloneNode(node))
    } else if (
      node.status === 'verified' &&
      node.acceptanceCheck?.trim() &&
      node.evidenceReceiptId?.trim() &&
      verifyEvidence?.(node) === true
    ) {
      accepted.add(node.nodeId)
    }
  }
  return dispatchable
}

/** Walk the new graph in dependency order so changes propagate only along affected edges. */
function invalidateStaleEvidence(current: TaskGraphSnapshot, ordered: TaskGraphNode[]): void {
  const prior = new Map(current.nodes.map((node) => [node.nodeId, node]))
  const changed = new Set<string>()
  for (const node of ordered) {
    const base = prior.get(node.nodeId)
    if (!base) continue
    const changedInputs =
      base.title !== node.title ||
      base.attemptCount !== node.attemptCount ||
      base.role !== node.role ||
      base.isolationMode !== node.isolationMode ||
      base.acceptanceCheck !== node.acceptanceCheck ||
      !sameReferences(base.scopeFiles, node.scopeFiles) ||
      !sameReferences(base.dependsOn, node.dependsOn) ||
      node.dependsOn.some((id) => changed.has(id))
    const reopened = base.status === 'verified' && node.status !== 'verified'
    const replaced = base.evidenceReceiptId !== node.evidenceReceiptId
    if (!changedInputs && !reopened && !replaced) continue
    changed.add(node.nodeId)
    if (replaced) continue
    if (base.status === 'verified' && node.status === 'verified') node.status = 'pending'
    delete node.evidenceReceiptId
  }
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
      // TDP localized replanning: keep verified (and retired superseded) nodes strictly frozen.
      if (child.status === 'verified' || child.status === 'superseded') continue
      visited.add(childId)
      affected.push(childId)
      queue.push(childId)
    }
  }

  return affected
}

function sortTaskGraphNodes(nodeMap: ReadonlyMap<string, TaskGraphNode>):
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
          message: `Task node "${node.nodeId}" references unknown dependency "${depId}". Add "${depId}" in the same update or remove it from dependsOn.`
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

    const children = dependents.get(nextId) ?? []
    for (const childId of children) {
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
      message: `Task graph contains a dependency cycle involving: ${cycleNodes.join(', ')}. Break the cycle so dependencies form a DAG.`
    }
  }

  return { ok: true, ordered }
}

/**
 * Pure deterministic validator and state transition for the structured Task DAG.
 *
 * Enforces:
 * 1. Compare-and-swap optimistic concurrency on `expectedGraphRevision`.
 * 2. DAG acyclicity and dependency referential integrity via Kahn's topological sort.
 * 3. Verification Gate Invariant: nodes declaring an `acceptanceCheck` cannot transition
 *    to `'verified'` without a non-empty `evidenceReceiptId`.
 * 4. TDP Localized Replanning: `replanFailedNodeId` resets only the failed node and its
 *    transitive unverified dependents back to `'pending'`, keeping `'verified'` nodes frozen.
 */
function validateAndApplyTaskGraphUpdate(
  current: TaskGraphSnapshot,
  update: TaskGraphUpdateInput
): TaskGraphUpdateResult {
  if (update.expectedGraphRevision !== current.graphRevision) {
    return {
      ok: false,
      code: 'revision_conflict',
      message: `Task graph revision conflict: expected revision ${update.expectedGraphRevision}, current revision is ${current.graphRevision}. Call ReadTaskGraph and retry with expectedGraphRevision=${current.graphRevision}.`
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
        message: `Duplicate nodeId "${node.nodeId}" in upsertNodes. Each nodeId may appear at most once per update.`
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
        message: `Cannot replan node "${update.replanFailedNodeId}" with status "${target.status}". Only nodes in status "failed" can be replanned.`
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
      if (affected.role !== undefined) {
        resetNode.role = affected.role
      }
      if (affected.isolationMode !== undefined) {
        resetNode.isolationMode = affected.isolationMode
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
        message: `Cannot mutate verified node "${upsert.nodeId}" during localized replanning of "${update.replanFailedNodeId}". Verified upstream nodes stay frozen.`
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

  const sorted = sortTaskGraphNodes(nodeMap)
  if (!sorted.ok) return sorted
  invalidateStaleEvidence(current, sorted.ordered)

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

  const nextSnapshot: TaskGraphSnapshot = {
    graphRevision: current.graphRevision + 1,
    nodes: sorted.ordered
  }
  const readyNodeIds = getReadyTaskNodes(nextSnapshot).map((node) => node.nodeId)

  return {
    ok: true,
    snapshot: nextSnapshot,
    replannedNodeIds,
    readyNodeIds
  }
}

export type {
  TaskGraphErrorCode,
  TaskGraphEvidenceVerifier,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskGraphNodeUpsert,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult
}
export {
  createEmptyTaskGraphSnapshot,
  getDispatchableTaskNodes,
  getReadyTaskNodes,
  MAX_TASK_GRAPH_ACCEPTANCE_CHARS,
  MAX_TASK_GRAPH_DEPENDS_ON,
  MAX_TASK_GRAPH_NODE_ID_CHARS,
  MAX_TASK_GRAPH_NODES,
  MAX_TASK_GRAPH_NOTES_CHARS,
  MAX_TASK_GRAPH_RECEIPT_ID_CHARS,
  MAX_TASK_GRAPH_SCOPE_FILES,
  MAX_TASK_GRAPH_TITLE_CHARS,
  READ_TASK_GRAPH,
  sortTaskGraphNodes,
  TASK_GRAPH_NODE_STATUSES,
  UPDATE_TASK_GRAPH,
  validateAndApplyTaskGraphUpdate
}
