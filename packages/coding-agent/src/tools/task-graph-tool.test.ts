import { describe, expect, it } from 'vitest'
import {
  createEmptyTaskGraphSnapshot,
  getReadyTaskNodes,
  READ_TASK_GRAPH,
  UPDATE_TASK_GRAPH,
  validateAndApplyTaskGraphUpdate
} from '../contracts/task-graph'
import { registerTool } from './contract'
import { ToolRegistry } from './registry'
import { createInMemoryTaskGraphStore, createTaskGraphTools } from './task-graph-tool'

function createRegistry() {
  const store = createInMemoryTaskGraphStore()
  const [readTool, updateTool] = createTaskGraphTools(store)
  const registeredRead = registerTool(readTool)
  const registeredUpdate = registerTool(updateTool)
  const registry = new ToolRegistry(process.cwd(), [registeredRead, registeredUpdate])
  return { store, registeredRead, registeredUpdate, registry }
}

describe('TaskGraph tools and validator', () => {
  it('user reads and updates the task graph when building a DAG, then ReadTaskGraph stays concurrent and UpdateTaskGraph serializes revisions', async () => {
    const { registeredRead, registeredUpdate, registry } = createRegistry()

    expect(registeredRead.isConcurrencySafe({})).toBe(true)
    expect(
      registeredUpdate.isConcurrencySafe({
        expectedGraphRevision: 0,
        upsertNodes: [{ nodeId: 'n1', title: 'Setup' }]
      })
    ).toBe(false)

    const initial = await registry.execute(
      { toolName: READ_TASK_GRAPH, toolCallId: 'read-0', input: {} },
      new AbortController().signal
    )
    expect(initial.result.isError).toBe(false)
    expect(JSON.parse(initial.result.output)).toEqual({
      graphRevision: 0,
      nodes: [],
      readyNodeIds: []
    })

    const created = await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-1',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [
            {
              nodeId: 'n2',
              title: 'Implement feature',
              dependsOn: ['n1'],
              scopeFiles: ['src/feature.ts'],
              acceptanceCheck: 'pnpm test feature'
            },
            {
              nodeId: 'n1',
              title: 'Define contract',
              scopeFiles: ['src/contract.ts'],
              acceptanceCheck: 'pnpm typecheck'
            }
          ]
        }
      },
      new AbortController().signal
    )
    expect(created.result.isError).toBe(false)
    const parsed = JSON.parse(created.result.output)
    expect(parsed.graphRevision).toBe(1)
    expect(parsed.nodes.map((node: { nodeId: string }) => node.nodeId)).toEqual(['n1', 'n2'])
    expect(parsed.readyNodeIds).toEqual(['n1'])
  })

  it('user submits a stale expectedGraphRevision when updating the task graph, then CAS conflict fails cleanly without mutating state', async () => {
    const { registry, store } = createRegistry()

    await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-1',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [{ nodeId: 'n1', title: 'Initial step' }]
        }
      },
      new AbortController().signal
    )

    const conflict = await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-stale',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [{ nodeId: 'n2', title: 'Stale write' }]
        }
      },
      new AbortController().signal
    )

    expect(conflict.result.isError).toBe(true)
    expect(conflict.result.output).toContain('revision conflict')
    expect(store.read().graphRevision).toBe(1)
    expect(store.read().nodes.map((node) => node.nodeId)).toEqual(['n1'])
  })

  it('user introduces a cycle, self-dependency, or unknown dependency when updating the task graph, then DAG validation rejects it', () => {
    const empty = createEmptyTaskGraphSnapshot()

    const selfDep = validateAndApplyTaskGraphUpdate(empty, {
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'a', title: 'Self loop', dependsOn: ['a'] }]
    })
    expect(selfDep.ok).toBe(false)
    expect(!selfDep.ok ? selfDep.code : null).toBe('self_dependency')

    const unknownDep = validateAndApplyTaskGraphUpdate(empty, {
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'a', title: 'Missing parent', dependsOn: ['missing'] }]
    })
    expect(unknownDep.ok).toBe(false)
    expect(!unknownDep.ok ? unknownDep.code : null).toBe('unknown_dependency')

    const cycle = validateAndApplyTaskGraphUpdate(empty, {
      expectedGraphRevision: 0,
      upsertNodes: [
        { nodeId: 'a', title: 'Node A', dependsOn: ['c'] },
        { nodeId: 'b', title: 'Node B', dependsOn: ['a'] },
        { nodeId: 'c', title: 'Node C', dependsOn: ['b'] }
      ]
    })
    expect(cycle.ok).toBe(false)
    expect(!cycle.ok ? cycle.code : null).toBe('cycle_detected')
  })

  it('user marks a node verified when evidenceReceiptId is missing, then Verification Gate refuses until evidence is supplied', async () => {
    const { registry, store } = createRegistry()

    await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-init',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [
            {
              nodeId: 'n1',
              title: 'Build parser',
              acceptanceCheck: 'pnpm test parser'
            },
            {
              nodeId: 'n2',
              title: 'Wire CLI',
              dependsOn: ['n1']
            }
          ]
        }
      },
      new AbortController().signal
    )

    // Attempt to self-certify verified without evidenceReceiptId (even omitting acceptanceCheck).
    const unverified = await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-cheat',
        input: {
          expectedGraphRevision: 1,
          upsertNodes: [{ nodeId: 'n1', title: 'Build parser', status: 'verified' }]
        }
      },
      new AbortController().signal
    )
    expect(unverified.result.isError).toBe(true)
    expect(unverified.result.output).toContain('evidenceReceiptId')
    expect(store.read().graphRevision).toBe(1)

    // Supplying a real evidenceReceiptId succeeds and unlocks n2 as ready.
    const verified = await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-verify',
        input: {
          expectedGraphRevision: 1,
          upsertNodes: [
            {
              nodeId: 'n1',
              title: 'Build parser',
              status: 'verified',
              evidenceReceiptId: 'receipt-sha256-abc123',
              attemptCount: 1
            }
          ]
        }
      },
      new AbortController().signal
    )
    expect(verified.result.isError).toBe(false)
    const snapshot = store.read()
    expect(snapshot.graphRevision).toBe(2)
    expect(getReadyTaskNodes(snapshot).map((node) => node.nodeId)).toEqual(['n2'])
  })

  it('user replans a failed node when upstream nodes are verified, then only the failed subtree resets and verified nodes stay frozen', () => {
    const step1 = validateAndApplyTaskGraphUpdate(createEmptyTaskGraphSnapshot(), {
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Verified upstream',
          status: 'verified',
          acceptanceCheck: 'check-1',
          evidenceReceiptId: 'rcpt-1',
          attemptCount: 1
        },
        {
          nodeId: 'n2',
          title: 'Failed middle node',
          status: 'failed',
          dependsOn: ['n1'],
          attemptCount: 2
        },
        {
          nodeId: 'n3',
          title: 'Blocked child of n2',
          status: 'blocked',
          dependsOn: ['n2'],
          attemptCount: 1
        },
        {
          nodeId: 'n4',
          title: 'In-progress grandchild of n2',
          status: 'in_progress',
          dependsOn: ['n3'],
          attemptCount: 1
        },
        {
          nodeId: 'side',
          title: 'Independent in-progress sibling',
          status: 'in_progress',
          dependsOn: ['n1'],
          attemptCount: 1
        }
      ]
    })
    expect(step1.ok).toBe(true)
    if (!step1.ok) return

    // Attempting to mutate frozen verified upstream node during replan is refused.
    const mutateVerified = validateAndApplyTaskGraphUpdate(step1.snapshot, {
      expectedGraphRevision: 1,
      replanFailedNodeId: 'n2',
      upsertNodes: [{ nodeId: 'n1', title: 'Tampered upstream', status: 'pending' }]
    })
    expect(mutateVerified.ok).toBe(false)
    expect(!mutateVerified.ok ? mutateVerified.code : null).toBe('verified_node_frozen')

    // Valid TDP localized replan resets n2, n3, n4 to pending while preserving n1 and side.
    const replanned = validateAndApplyTaskGraphUpdate(step1.snapshot, {
      expectedGraphRevision: 1,
      replanFailedNodeId: 'n2',
      upsertNodes: [
        {
          nodeId: 'n2',
          title: 'Retry middle node with new strategy',
          notes: 'Switch to streaming parser'
        }
      ]
    })
    expect(replanned.ok).toBe(true)
    if (!replanned.ok) return

    expect(replanned.replannedNodeIds).toEqual(['n2', 'n3', 'n4'])
    expect(replanned.readyNodeIds).toEqual(['n2'])

    const byId = new Map(replanned.snapshot.nodes.map((node) => [node.nodeId, node]))
    expect(byId.get('n1')?.status).toBe('verified')
    expect(byId.get('n1')?.evidenceReceiptId).toBe('rcpt-1')
    expect(byId.get('n2')?.status).toBe('pending')
    expect(byId.get('n2')?.attemptCount).toBe(2)
    expect(byId.get('n2')?.notes).toBe('Switch to streaming parser')
    expect(byId.get('n3')?.status).toBe('pending')
    expect(byId.get('n4')?.status).toBe('pending')
    expect(byId.get('side')?.status).toBe('in_progress')
  })

  it('user requests replanning on a non-failed node or sends an empty update when updating the task graph, then validator rejects with clear codes', () => {
    const created = validateAndApplyTaskGraphUpdate(createEmptyTaskGraphSnapshot(), {
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'n1', title: 'Pending node', status: 'pending' }]
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const empty = validateAndApplyTaskGraphUpdate(created.snapshot, {
      expectedGraphRevision: 1,
      upsertNodes: []
    })
    expect(empty.ok).toBe(false)
    expect(!empty.ok ? empty.code : null).toBe('empty_update')

    const nonFailed = validateAndApplyTaskGraphUpdate(created.snapshot, {
      expectedGraphRevision: 1,
      upsertNodes: [],
      replanFailedNodeId: 'n1'
    })
    expect(nonFailed.ok).toBe(false)
    expect(!nonFailed.ok ? nonFailed.code : null).toBe('replan_target_not_failed')

    const duplicate = validateAndApplyTaskGraphUpdate(created.snapshot, {
      expectedGraphRevision: 1,
      upsertNodes: [
        { nodeId: 'n2', title: 'First' },
        { nodeId: 'n2', title: 'Duplicate' }
      ]
    })
    expect(duplicate.ok).toBe(false)
    expect(!duplicate.ok ? duplicate.code : null).toBe('duplicate_node_id')
  })
})
