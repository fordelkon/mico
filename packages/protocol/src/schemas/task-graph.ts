import * as z from 'zod'
import { SUBAGENT_ISOLATION_MODES } from '../types/subagent'
import {
  MAX_TASK_GRAPH_ACCEPTANCE_CHARS,
  MAX_TASK_GRAPH_DEPENDS_ON,
  MAX_TASK_GRAPH_NODE_ID_CHARS,
  MAX_TASK_GRAPH_NODES,
  MAX_TASK_GRAPH_NOTES_CHARS,
  MAX_TASK_GRAPH_RECEIPT_ID_CHARS,
  MAX_TASK_GRAPH_SCOPE_FILES,
  MAX_TASK_GRAPH_TITLE_CHARS,
  TASK_GRAPH_NODE_STATUSES,
  type TaskGraphNode,
  type TaskGraphNodeUpsert,
  type TaskGraphSnapshot,
  type TaskGraphUpdateInput
} from '../types/task-graph'

const TaskGraphNodeStatusSchema = z.enum(TASK_GRAPH_NODE_STATUSES)

const TaskGraphNodeIdSchema = z.string().trim().min(1).max(MAX_TASK_GRAPH_NODE_ID_CHARS)

const TaskGraphScopeFileSchema = z.string().trim().min(1).max(400)

const TaskGraphNodeRoleSchema = z.string().trim().min(1).max(64)

const TaskGraphAssignedRunIdSchema = z.string().trim().min(1).max(128)

const TaskGraphIsolationModeSchema = z.enum(SUBAGENT_ISOLATION_MODES)

const TaskGraphNodeSchema = z.strictObject({
  nodeId: TaskGraphNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema,
  dependsOn: z.array(TaskGraphNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES),
  role: TaskGraphNodeRoleSchema.optional(),
  assignedRunId: TaskGraphAssignedRunIdSchema.optional(),
  isolationMode: TaskGraphIsolationModeSchema.optional(),
  acceptanceCheck: z.string().trim().min(1).max(MAX_TASK_GRAPH_ACCEPTANCE_CHARS).optional(),
  evidenceReceiptId: z.string().trim().min(1).max(MAX_TASK_GRAPH_RECEIPT_ID_CHARS).optional(),
  attemptCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  notes: z.string().trim().min(1).max(MAX_TASK_GRAPH_NOTES_CHARS).optional()
}) satisfies z.ZodType<TaskGraphNode>

const TaskGraphNodeUpsertSchema = z.strictObject({
  nodeId: TaskGraphNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema.optional(),
  dependsOn: z.array(TaskGraphNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON).optional(),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES).optional(),
  role: TaskGraphNodeRoleSchema.optional(),
  assignedRunId: TaskGraphAssignedRunIdSchema.optional(),
  isolationMode: TaskGraphIsolationModeSchema.optional(),
  acceptanceCheck: z.string().trim().min(1).max(MAX_TASK_GRAPH_ACCEPTANCE_CHARS).optional(),
  evidenceReceiptId: z.string().trim().min(1).max(MAX_TASK_GRAPH_RECEIPT_ID_CHARS).optional(),
  attemptCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  notes: z.string().trim().min(1).max(MAX_TASK_GRAPH_NOTES_CHARS).optional()
}) satisfies z.ZodType<TaskGraphNodeUpsert>

const TaskGraphSnapshotSchema = z.strictObject({
  graphRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  nodes: z.array(TaskGraphNodeSchema).max(MAX_TASK_GRAPH_NODES)
}) satisfies z.ZodType<TaskGraphSnapshot>

const TaskGraphUpdateInputSchema = z.strictObject({
  expectedGraphRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  upsertNodes: z.array(TaskGraphNodeUpsertSchema).max(MAX_TASK_GRAPH_NODES),
  replanFailedNodeId: TaskGraphNodeIdSchema.optional()
}) satisfies z.ZodType<TaskGraphUpdateInput>

export {
  TaskGraphNodeIdSchema,
  TaskGraphNodeSchema,
  TaskGraphNodeStatusSchema,
  TaskGraphNodeUpsertSchema,
  TaskGraphSnapshotSchema,
  TaskGraphUpdateInputSchema
}
