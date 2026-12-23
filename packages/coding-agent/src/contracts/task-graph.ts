import * as z from 'zod'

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

const TaskGraphNodeStatusSchema = z.enum([
  'pending',
  'in_progress',
  'blocked',
  'verified',
  'failed',
  'superseded'
])

const TaskGraphNodeIdSchema = z.string().trim().min(1).max(MAX_TASK_GRAPH_NODE_ID_CHARS)

const TaskGraphScopeFileSchema = z.string().trim().min(1).max(400)

const TaskGraphNodeSchema = z.strictObject({
  nodeId: TaskGraphNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema,
  dependsOn: z.array(TaskGraphNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES),
  acceptanceCheck: z.string().trim().min(1).max(MAX_TASK_GRAPH_ACCEPTANCE_CHARS).optional(),
  evidenceReceiptId: z.string().trim().min(1).max(MAX_TASK_GRAPH_RECEIPT_ID_CHARS).optional(),
  attemptCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  notes: z.string().trim().min(1).max(MAX_TASK_GRAPH_NOTES_CHARS).optional()
})

const TaskGraphNodeUpsertSchema = z.strictObject({
  nodeId: TaskGraphNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema.optional(),
  dependsOn: z.array(TaskGraphNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON).optional(),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES).optional(),
  acceptanceCheck: z.string().trim().min(1).max(MAX_TASK_GRAPH_ACCEPTANCE_CHARS).optional(),
  evidenceReceiptId: z.string().trim().min(1).max(MAX_TASK_GRAPH_RECEIPT_ID_CHARS).optional(),
  attemptCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  notes: z.string().trim().min(1).max(MAX_TASK_GRAPH_NOTES_CHARS).optional()
})

const TaskGraphSnapshotSchema = z.strictObject({
  graphRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  nodes: z.array(TaskGraphNodeSchema).max(MAX_TASK_GRAPH_NODES)
})

const TaskGraphUpdateInputSchema = z.strictObject({
  expectedGraphRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  upsertNodes: z.array(TaskGraphNodeUpsertSchema).max(MAX_TASK_GRAPH_NODES),
  replanFailedNodeId: TaskGraphNodeIdSchema.optional()
})

type TaskGraphNodeStatus = z.infer<typeof TaskGraphNodeStatusSchema>
type TaskGraphNode = z.infer<typeof TaskGraphNodeSchema>
type TaskGraphNodeUpsert = z.infer<typeof TaskGraphNodeUpsertSchema>
type TaskGraphSnapshot = z.infer<typeof TaskGraphSnapshotSchema>
type TaskGraphUpdateInput = z.infer<typeof TaskGraphUpdateInputSchema>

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
  if (node.acceptanceCheck !== undefined) copy.acceptanceCheck = node.acceptanceCheck
  if (node.evidenceReceiptId !== undefined) copy.evidenceReceiptId = node.evidenceReceiptId
  if (node.notes !== undefined) copy.notes = node.notes
  return copy
}

function createEmptyTaskGraphSnapshot(): TaskGraphSnapshot {
  return { graphRevision: 0, nodes: [] }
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

/**
 * Returns pending task nodes whose dependencies are all strictly `'verified'`.
 */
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
  if (!sorted.ok) {
    return sorted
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

export {
  MAX_TASK_GRAPH_ACCEPTANCE_CHARS,
  MAX_TASK_GRAPH_DEPENDS_ON,
  MAX_TASK_GRAPH_NODE_ID_CHARS,
  MAX_TASK_GRAPH_NODES,
  MAX_TASK_GRAPH_NOTES_CHARS,
  MAX_TASK_GRAPH_RECEIPT_ID_CHARS,
  MAX_TASK_GRAPH_SCOPE_FILES,
  MAX_TASK_GRAPH_TITLE_CHARS,
  READ_TASK_GRAPH,
  TaskGraphNodeIdSchema,
  TaskGraphNodeSchema,
  TaskGraphNodeStatusSchema,
  TaskGraphNodeUpsertSchema,
  TaskGraphSnapshotSchema,
  TaskGraphUpdateInputSchema,
  UPDATE_TASK_GRAPH,
  createEmptyTaskGraphSnapshot,
  getReadyTaskNodes,
  validateAndApplyTaskGraphUpdate
}
export type {
  TaskGraphErrorCode,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskGraphNodeUpsert,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult
}
