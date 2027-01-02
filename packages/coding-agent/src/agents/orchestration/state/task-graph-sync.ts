import type {
  SpawnAgentSpec,
  SubagentRunRecord,
  TaskGraphNode,
  TaskGraphNodeUpsert
} from '@mico/protocol'
import { redactSecrets } from '../../../governance/security/secret-redactor'
import type { SubagentRunStorePort } from '../../../ports/subagent-store'
import { ToolValidationError } from '../../../tools/contract/contract'
import type { SharedOrchestrationTreeState, SubagentCoordinatorOptions } from '../types'

const SUBAGENT_RECEIPT_PREFIX = 'subagent:'
const MAX_TASK_GRAPH_CAS_RETRIES = 3
const MAX_TASK_GRAPH_SYNC_NOTES_CHARS = 300

type TaskBinding = Pick<SpawnAgentSpec, 'role' | 'isolationMode' | 'taskNodeId'>
interface ReceiptCache {
  readonly nodes: Map<string, string | undefined>
  hydrated: boolean
}

// All turns and descendants in a session share host-verified subagent task receipts.
const receiptsByTree = new WeakMap<SharedOrchestrationTreeState, ReceiptCache>()

function formatTaskNodeFailureNote(
  run: Pick<SubagentRunRecord, 'state' | 'error' | 'summary'>
): string {
  const raw = run.error?.trim() || run.summary?.trim() || `Subagent ended in state "${run.state}".`
  const redacted = redactSecrets(raw).text.replace(/\s+/g, ' ').trim()
  if (!redacted) return `Subagent ended in state "${run.state}".`
  if (redacted.length <= MAX_TASK_GRAPH_SYNC_NOTES_CHARS) return redacted
  return `${redacted.slice(0, MAX_TASK_GRAPH_SYNC_NOTES_CHARS - 1).trimEnd()}…`
}

function verified(state: SubagentRunRecord['state']): boolean {
  return state === 'completed' || state === 'merged'
}

function parseSubagentReceiptRunId(receiptId: string | undefined): string | undefined {
  const trimmed = receiptId?.trim()
  if (!trimmed?.startsWith(SUBAGENT_RECEIPT_PREFIX)) return undefined
  const runId = trimmed.slice(SUBAGENT_RECEIPT_PREFIX.length)
  return runId || undefined
}

function lookupVerifiedStoredSubagentRun(
  runStore: Pick<SubagentRunStorePort, 'getRun'>,
  sessionId: string,
  runId: string
): SubagentRunRecord | undefined {
  try {
    const run = runStore.getRun(runId)
    if (!run || 'then' in run) return undefined
    if (run.sessionId !== sessionId || !verified(run.state)) return undefined
    return run
  } catch {
    return undefined
  }
}

function matchesExpectedTaskNode(
  taskNodeId: string | undefined,
  expectedNodeId: string | undefined
): boolean {
  return expectedNodeId === undefined || taskNodeId === undefined || taskNodeId === expectedNodeId
}

/** Synchronously verify a stored `subagent:<runId>` receipt against the session and optional node. */
function verifyStoredSubagentTaskReceipt(
  runStore: Pick<SubagentRunStorePort, 'getRun'>,
  sessionId: string,
  receiptId: string | undefined,
  expectedNodeId?: string
): boolean {
  const runId = parseSubagentReceiptRunId(receiptId)
  if (!runId) return false
  const run = lookupVerifiedStoredSubagentRun(runStore, sessionId, runId)
  return run !== undefined && matchesExpectedTaskNode(run.taskNodeId, expectedNodeId)
}

class TaskGraphSync {
  readonly #receipts: ReceiptCache

  constructor(
    private readonly options: Pick<SubagentCoordinatorOptions, 'sessionId' | 'taskGraphStore'>,
    private readonly runs: SubagentRunStorePort,
    private readonly tree: SharedOrchestrationTreeState
  ) {
    this.#receipts = receiptsByTree.get(tree) ?? { nodes: new Map(), hydrated: false }
    receiptsByTree.set(tree, this.#receipts)
    this.hydrate()
  }

  private hydrate(): void {
    if (this.#receipts.hydrated) return
    this.#receipts.hydrated = true
    const populate = (runs: readonly SubagentRunRecord[]): void => {
      for (const run of runs) {
        if (run.sessionId === this.options.sessionId && verified(run.state)) {
          this.#receipts.nodes.set(SUBAGENT_RECEIPT_PREFIX + run.runId, run.taskNodeId)
        }
      }
    }
    const retryLater = () => {
      this.#receipts.hydrated = false
    }
    try {
      const runs = this.runs.listRuns({
        sessionId: this.options.sessionId,
        states: ['completed', 'merged']
      })
      if ('then' in runs) void runs.then(populate, retryLater)
      else populate(runs)
    } catch {
      retryLater()
    }
  }

  invalidate(runId: string): void {
    this.#receipts.nodes.delete(SUBAGENT_RECEIPT_PREFIX + runId)
  }

  isVerifiedTaskReceipt(receiptId: string, expectedNodeId?: string): boolean {
    const runId = parseSubagentReceiptRunId(receiptId)
    if (!runId) return false
    const live = this.tree.liveHandles.get(runId)
    if (live && !verified(live.getRecord().state)) return false
    const normalizedReceiptId = SUBAGENT_RECEIPT_PREFIX + runId
    const receipts = this.#receipts.nodes
    const cached = receipts.has(normalizedReceiptId)
    let nodeId = receipts.get(normalizedReceiptId)
    if (!cached) {
      const run = lookupVerifiedStoredSubagentRun(this.runs, this.options.sessionId, runId)
      if (!run) return false
      nodeId = run.taskNodeId
    }
    if (!matchesExpectedTaskNode(nodeId, expectedNodeId)) return false
    if (!cached) receipts.set(normalizedReceiptId, nodeId)
    return true
  }

  /** Synchronous permission checks cannot infer a worker's role from an asynchronous graph. */
  preview(
    specs: readonly TaskBinding[]
  ): ReadonlyMap<string, TaskGraphNode> | 'unknown' | undefined {
    const store = this.options.taskGraphStore
    if (!store || !specs.some((spec) => spec.taskNodeId !== undefined)) return
    const snapshot = store.read()
    if ('then' in snapshot) {
      const unresolved = specs.some(
        (spec) =>
          spec.taskNodeId !== undefined &&
          spec.role === undefined &&
          spec.isolationMode === undefined
      )
      return unresolved ? 'unknown' : undefined
    }
    return new Map(snapshot.nodes.map((node) => [node.nodeId, node]))
  }

  async resolveBindings(
    specs: readonly TaskBinding[],
    signal?: AbortSignal
  ): Promise<ReadonlyMap<number, TaskGraphNode>> {
    const store = this.options.taskGraphStore
    if (!store) {
      const missingId = specs.find((spec) => spec.taskNodeId !== undefined)?.taskNodeId ?? ''
      throw new ToolValidationError(
        `Cannot dispatch task node "${missingId}" because no taskGraphStore is configured for this session.`
      )
    }
    const snapshot = await store.read()
    signal?.throwIfAborted()
    const taskNodesByIndex = new Map<number, TaskGraphNode>()
    const nodeById = new Map(snapshot.nodes.map((node) => [node.nodeId, node]))
    const seenTaskNodeIds = new Set<string>()
    for (let i = 0; i < specs.length; i += 1) {
      const id = specs[i].taskNodeId?.trim()
      if (!id) continue
      if (seenTaskNodeIds.has(id)) {
        throw new ToolValidationError(`Duplicate taskNodeId "${id}" in a single SpawnAgent batch.`)
      }
      seenTaskNodeIds.add(id)
      const node = nodeById.get(id)
      if (!node) {
        throw new ToolValidationError(
          `Unknown task node "${id}". Call ReadTaskGraph to inspect available nodeIds.`
        )
      }
      if (node.status === 'verified' || node.status === 'superseded') {
        throw new ToolValidationError(
          `Task node "${id}" is already "${node.status}" and cannot be dispatched.`
        )
      }
      const unverifiedDeps = node.dependsOn.filter(
        (depId) => nodeById.get(depId)?.status !== 'verified'
      )
      if (unverifiedDeps.length > 0) {
        throw new ToolValidationError(
          `Task node "${id}" cannot be dispatched because prerequisite dependencies are not yet verified: ${unverifiedDeps.join(', ')}.`
        )
      }
      taskNodesByIndex.set(i, node)
    }
    return taskNodesByIndex
  }

  private async updateNode(
    taskNodeId: string,
    runId: string,
    changes: (
      node: TaskGraphNode
    ) => Omit<TaskGraphNodeUpsert, 'nodeId' | 'title' | 'assignedRunId'>
  ): Promise<void> {
    const store = this.options.taskGraphStore
    if (!store) return
    try {
      for (let attempt = 0; attempt <= MAX_TASK_GRAPH_CAS_RETRIES; attempt += 1) {
        const snapshot = await store.read()
        const node = snapshot.nodes.find((entry) => entry.nodeId === taskNodeId)
        if (!node) return
        const result = await store.update({
          expectedGraphRevision: snapshot.graphRevision,
          upsertNodes: [
            { nodeId: node.nodeId, title: node.title, assignedRunId: runId, ...changes(node) }
          ]
        })
        if (result.ok || result.code !== 'revision_conflict') return
      }
    } catch {
      // Best-effort sync so task graph errors never lose worker outcomes.
    }
  }

  async started(
    taskNodeId: string | undefined,
    runId: string,
    incrementAttempt: boolean
  ): Promise<void> {
    if (!taskNodeId) return
    await this.updateNode(taskNodeId, runId, (node) => ({
      status: 'in_progress',
      attemptCount: incrementAttempt ? node.attemptCount + 1 : node.attemptCount
    }))
  }

  async outcome(run: SubagentRunRecord): Promise<void> {
    const { runId, taskNodeId } = run
    if (verified(run.state)) {
      const evidenceReceiptId = SUBAGENT_RECEIPT_PREFIX + runId
      this.#receipts.nodes.set(evidenceReceiptId, taskNodeId)
      if (taskNodeId) {
        await this.updateNode(taskNodeId, runId, () => ({ status: 'verified', evidenceReceiptId }))
      }
      return
    }
    if (!taskNodeId) return
    switch (run.state) {
      case 'needs_decision':
        return this.updateNode(taskNodeId, runId, () => ({
          status: 'blocked',
          notes: 'A decision is required before this assignment can continue.'
        }))
      case 'waiting_merge':
        return this.updateNode(taskNodeId, runId, () =>
          run.worktree?.state === 'conflict'
            ? { status: 'blocked', notes: 'Worktree merge conflict requires resolution.' }
            : { status: 'in_progress', notes: 'Changes ready for merge review.' }
        )
      case 'discarded':
        return this.updateNode(taskNodeId, runId, () => ({
          status: 'failed',
          notes: 'Worktree changes were discarded.'
        }))
      case 'failed':
      case 'timeout':
      case 'aborted':
      case 'partial_budget':
        return this.updateNode(taskNodeId, runId, () => ({
          status: 'failed',
          notes: formatTaskNodeFailureNote(run)
        }))
    }
  }
}

export { parseSubagentReceiptRunId, TaskGraphSync, verifyStoredSubagentTaskReceipt }
