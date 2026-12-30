import type { JsonObject } from '@mico/ai-providers'
import {
  createEmptyTaskGraphSnapshot,
  getDispatchableTaskNodes,
  getReadyTaskNodes,
  READ_TASK_GRAPH,
  type TaskGraphErrorCode,
  type TaskGraphEvidenceVerifier,
  type TaskGraphNode,
  TaskGraphNodeSchema,
  type TaskGraphNodeStatus,
  TaskGraphNodeStatusSchema,
  type TaskGraphNodeUpsert,
  TaskGraphNodeUpsertSchema,
  type TaskGraphSnapshot,
  TaskGraphSnapshotSchema,
  type TaskGraphUpdateInput,
  TaskGraphUpdateInputSchema,
  type TaskGraphUpdateResult,
  UPDATE_TASK_GRAPH,
  validateAndApplyTaskGraphUpdate
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type { SessionTaskGraphPort as TaskGraphStore } from '../ports/task-progress-store'
import { type AgentTool, defineAgentTool, ToolValidationError } from './contract'

const ReadTaskGraphInputSchema = z.strictObject({})
type ReadTaskGraphInput = z.infer<typeof ReadTaskGraphInputSchema>

const TaskGraphToolOutputSchema = z.object({
  graphRevision: z.number().int(),
  nodes: z.array(TaskGraphNodeSchema),
  readyNodeIds: z.array(z.string()),
  autoDispatchableNodeIds: z.array(z.string()),
  replannedNodeIds: z.array(z.string()).optional()
})

interface SyncTaskGraphStore extends TaskGraphStore {
  read(): TaskGraphSnapshot
  update(input: TaskGraphUpdateInput): TaskGraphUpdateResult
}

interface CreateTaskGraphToolsOptions {
  readonly verifyEvidence?: TaskGraphEvidenceVerifier
}

function serializeSnapshotDetails(
  snapshot: TaskGraphSnapshot,
  readyNodeIds: readonly string[],
  replannedNodeIds?: readonly string[],
  verifyEvidence?: TaskGraphEvidenceVerifier
): JsonObject {
  const details: JsonObject = {
    graphRevision: snapshot.graphRevision,
    nodes: snapshot.nodes.map((node) => {
      const entry: JsonObject = {
        nodeId: node.nodeId,
        title: node.title,
        status: node.status,
        dependsOn: [...node.dependsOn],
        scopeFiles: [...node.scopeFiles],
        attemptCount: node.attemptCount
      }
      if (node.role !== undefined) entry.role = node.role
      if (node.assignedRunId !== undefined) entry.assignedRunId = node.assignedRunId
      if (node.isolationMode !== undefined) entry.isolationMode = node.isolationMode
      if (node.acceptanceCheck !== undefined) entry.acceptanceCheck = node.acceptanceCheck
      if (node.evidenceReceiptId !== undefined) entry.evidenceReceiptId = node.evidenceReceiptId
      if (node.notes !== undefined) entry.notes = node.notes
      return entry
    }),
    readyNodeIds: [...readyNodeIds],
    autoDispatchableNodeIds: getDispatchableTaskNodes(snapshot, verifyEvidence).map(
      (node) => node.nodeId
    )
  }
  if (replannedNodeIds !== undefined) {
    details.replannedNodeIds = [...replannedNodeIds]
  }
  return details
}

/**
 * In-memory `TaskGraphStore` backed by the pure deterministic DAG validator.
 * Suitable for headless harnesses and isolated tests.
 */
function createInMemoryTaskGraphStore(
  initial: TaskGraphSnapshot = createEmptyTaskGraphSnapshot()
): SyncTaskGraphStore {
  let snapshot: TaskGraphSnapshot = {
    graphRevision: initial.graphRevision,
    nodes: initial.nodes.map((node) => ({
      ...node,
      dependsOn: [...node.dependsOn],
      scopeFiles: [...node.scopeFiles]
    }))
  }

  return {
    read(): TaskGraphSnapshot {
      return {
        graphRevision: snapshot.graphRevision,
        nodes: snapshot.nodes.map((node) => ({
          ...node,
          dependsOn: [...node.dependsOn],
          scopeFiles: [...node.scopeFiles]
        }))
      }
    },
    update(input: TaskGraphUpdateInput): TaskGraphUpdateResult {
      const result = validateAndApplyTaskGraphUpdate(snapshot, input)
      if (!result.ok) return result
      snapshot = result.snapshot
      return result
    }
  }
}

/**
 * Creates the paired `ReadTaskGraph` (read-only, concurrency-safe) and `UpdateTaskGraph`
 * (serialized, CAS + DAG + Verification Gate enforced) tools for long-horizon planning.
 */
function createTaskGraphTools(
  store: TaskGraphStore,
  options?: CreateTaskGraphToolsOptions
): [AgentTool<ReadTaskGraphInput>, AgentTool<TaskGraphUpdateInput>] {
  const verifyEvidence = options?.verifyEvidence
  const readTool = defineAgentTool({
    name: READ_TASK_GRAPH,
    description:
      'Read the branch task graph and graphRevision. readyNodeIds lists planned next steps. autoDispatchableNodeIds lists pending tasks with no dependencies or with all prerequisite checks confirmed by the host. Continue other ready tasks interactively after checking the evidence.',
    promptSnippet: 'Inspect planned next steps and eligibility for automatic dispatch.',
    inputSchema: ReadTaskGraphInputSchema,
    outputSchema: TaskGraphToolOutputSchema,
    codeMode: { namespace: 'tools', method: 'readTaskGraph', readOnly: true },
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute(_input, { signal }) {
      signal.throwIfAborted()
      const snapshot = await store.read()
      signal.throwIfAborted()
      const readyNodeIds = getReadyTaskNodes(snapshot).map((node) => node.nodeId)
      const details = serializeSnapshotDetails(snapshot, readyNodeIds, undefined, verifyEvidence)
      return {
        output: JSON.stringify(details),
        details,
        structuredContent: details
      }
    }
  })

  const updateTool = defineAgentTool({
    name: UPDATE_TASK_GRAPH,
    description:
      'Update the branch task graph using expectedGraphRevision. Changes to checks, scope, dependencies or attempts invalidate affected evidence. Use readyNodeIds for planning. Only autoDispatchableNodeIds are candidates for unattended execution.',
    promptSnippet:
      'Update Task DAG nodes, attach verification receipts, or locally replan a failed node.',
    promptGuidelines: [
      'Always read expectedGraphRevision via ReadTaskGraph before calling UpdateTaskGraph.',
      'For a node with acceptanceCheck, supply an evidenceReceiptId from the completed check before marking it verified. A recorded ID alone cannot authorize automatic dispatch.',
      'Use replanFailedNodeId to locally reset a failed node and its unverified downstream dependents without disturbing verified upstream nodes.'
    ],
    inputSchema: TaskGraphUpdateInputSchema,
    outputSchema: TaskGraphToolOutputSchema,
    codeMode: { namespace: 'tools', method: 'updateTaskGraph' },
    // Serialized so concurrent updates cannot interleave and following reads see committed state.
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async execute(input, { signal }) {
      signal.throwIfAborted()
      const current = await store.read()
      signal.throwIfAborted()

      const validated = validateAndApplyTaskGraphUpdate(current, input)
      if (!validated.ok) {
        throw new ToolValidationError(validated.message)
      }

      const applied = await store.update(input)
      signal.throwIfAborted()
      if (!applied.ok) {
        throw new ToolValidationError(applied.message)
      }

      const details = serializeSnapshotDetails(
        applied.snapshot,
        applied.readyNodeIds,
        applied.replannedNodeIds,
        verifyEvidence
      )
      return {
        output: JSON.stringify(details),
        details,
        structuredContent: details
      }
    }
  })

  return [readTool, updateTool]
}

export type {
  CreateTaskGraphToolsOptions,
  ReadTaskGraphInput,
  SyncTaskGraphStore,
  TaskGraphErrorCode,
  TaskGraphEvidenceVerifier,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskGraphNodeUpsert,
  TaskGraphSnapshot,
  TaskGraphStore,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult
}
export {
  createEmptyTaskGraphSnapshot,
  createInMemoryTaskGraphStore,
  createTaskGraphTools,
  getReadyTaskNodes,
  READ_TASK_GRAPH,
  ReadTaskGraphInputSchema,
  TaskGraphNodeSchema,
  TaskGraphNodeStatusSchema,
  TaskGraphNodeUpsertSchema,
  TaskGraphSnapshotSchema,
  TaskGraphUpdateInputSchema,
  UPDATE_TASK_GRAPH,
  validateAndApplyTaskGraphUpdate
}
