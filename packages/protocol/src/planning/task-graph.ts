import type { SubagentIsolationMode, SubagentRoleId } from '../subagents/records'

const READ_TASK_GRAPH = 'ReadTaskGraph'
const UPDATE_TASK_GRAPH = 'UpdateTaskGraph'

const MAX_TASK_GRAPH_NODES = 64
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

export type {
  TaskGraphEvidenceVerifier,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskGraphNodeUpsert,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult
}
export {
  MAX_TASK_GRAPH_ACCEPTANCE_CHARS,
  MAX_TASK_GRAPH_DEPENDS_ON,
  MAX_TASK_GRAPH_NODES,
  MAX_TASK_GRAPH_NOTES_CHARS,
  MAX_TASK_GRAPH_RECEIPT_ID_CHARS,
  MAX_TASK_GRAPH_SCOPE_FILES,
  MAX_TASK_GRAPH_TITLE_CHARS,
  READ_TASK_GRAPH,
  TASK_GRAPH_NODE_STATUSES,
  UPDATE_TASK_GRAPH
}
