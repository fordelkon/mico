import * as z from 'zod'
import { TaskNodeIdSchema } from '../primitives/ids.schema'
import {
  SubagentIsolationModeSchema,
  SubagentRoleIdSchema,
  SubagentRunIdSchema
} from '../subagents/subagent.schema'
import {
  MAX_TASK_GRAPH_ACCEPTANCE_CHARS,
  MAX_TASK_GRAPH_DEPENDS_ON,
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
} from './task-graph'

const TaskGraphNodeStatusSchema = z.enum(TASK_GRAPH_NODE_STATUSES)

const TaskGraphScopeFileSchema = z.string().trim().min(1).max(400)

const TaskGraphNodeSchema = z.strictObject({
  nodeId: TaskNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema,
  dependsOn: z.array(TaskNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES),
  role: SubagentRoleIdSchema.optional(),
  assignedRunId: SubagentRunIdSchema.optional(),
  isolationMode: SubagentIsolationModeSchema.optional(),
  acceptanceCheck: z.string().trim().min(1).max(MAX_TASK_GRAPH_ACCEPTANCE_CHARS).optional(),
  evidenceReceiptId: z.string().trim().min(1).max(MAX_TASK_GRAPH_RECEIPT_ID_CHARS).optional(),
  attemptCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  notes: z.string().trim().min(1).max(MAX_TASK_GRAPH_NOTES_CHARS).optional()
}) satisfies z.ZodType<TaskGraphNode>

const TaskGraphNodeUpsertSchema = z.strictObject({
  nodeId: TaskNodeIdSchema,
  title: z.string().trim().min(1).max(MAX_TASK_GRAPH_TITLE_CHARS),
  status: TaskGraphNodeStatusSchema.optional(),
  dependsOn: z.array(TaskNodeIdSchema).max(MAX_TASK_GRAPH_DEPENDS_ON).optional(),
  scopeFiles: z.array(TaskGraphScopeFileSchema).max(MAX_TASK_GRAPH_SCOPE_FILES).optional(),
  role: SubagentRoleIdSchema.optional(),
  assignedRunId: SubagentRunIdSchema.optional(),
  isolationMode: SubagentIsolationModeSchema.optional(),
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
  replanFailedNodeId: TaskNodeIdSchema.optional()
}) satisfies z.ZodType<TaskGraphUpdateInput>

export { TaskGraphNodeStatusSchema, TaskGraphSnapshotSchema, TaskGraphUpdateInputSchema }
