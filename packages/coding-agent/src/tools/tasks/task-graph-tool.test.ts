import { registerTool } from '../contract/contract'
import {
  createEmptyTaskGraphSnapshot,
  getDispatchableTaskNodes,
  getReadyTaskNodes,
  READ_TASK_GRAPH,
  UPDATE_TASK_GRAPH,
  validateAndApplyTaskGraphUpdate
} from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../registry/registry'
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
  it('user edits a returned snapshot when reviewing a task update, then the stored graph stays unchanged', () => {
    const store = createInMemoryTaskGraphStore()
    const result = store.update({
      expectedGraphRevision: 0,
      upsertNodes: [{ nodeId: 'build', title: 'Build', scopeFiles: ['src/main.ts'] }]
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    result.snapshot.nodes[0].scopeFiles.push('unrelated.ts')
    result.snapshot.nodes[0].status = 'verified'
    expect(store.read().nodes[0]).toMatchObject({ status: 'pending', scopeFiles: ['src/main.ts'] })
  })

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
      readyNodeIds: [],
      autoDispatchableNodeIds: []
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
    expect(parsed.autoDispatchableNodeIds).toEqual(['n1'])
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

  it('user supplies an unchecked ID when updating the plan, then only planning readiness changes', async () => {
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

    // References in the plan alone cannot authorize automatic execution.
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
              evidenceReceiptId: 'no-such-receipt',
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
    const read = await registry.execute(
      { toolName: READ_TASK_GRAPH, toolCallId: 'read-2', input: {} },
      new AbortController().signal
    )
    for (const result of [verified.result, read.result]) {
      expect(JSON.parse(result.output)).toMatchObject({
        readyNodeIds: ['n2'],
        autoDispatchableNodeIds: []
      })
    }
  })

  it('user revisits a plan when earlier evidence expires, then only independent work can auto-dispatch', () => {
    const store = createInMemoryTaskGraphStore()
    const updated = store.update({
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'a',
          title: 'Design',
          status: 'verified',
          acceptanceCheck: 'design',
          evidenceReceiptId: 'first'
        },
        {
          nodeId: 'b',
          title: 'Build',
          dependsOn: ['a'],
          status: 'verified',
          acceptanceCheck: 'build',
          evidenceReceiptId: 'second'
        },
        { nodeId: 'c', title: 'Package', dependsOn: ['b'] },
        { nodeId: 'd', title: 'Review docs' }
      ]
    })
    expect(updated.ok).toBe(true)
    const current = new Map([
      ['a', 'first'],
      ['b', 'second']
    ])
    const dispatchable = () =>
      getDispatchableTaskNodes(
        store.read(),
        (node) => current.get(node.nodeId) === node.evidenceReceiptId
      ).map((node) => node.nodeId)

    expect(dispatchable()).toEqual(['c', 'd'])
    current.delete('a')
    expect(dispatchable()).toEqual(['d'])
    expect(store.read().graphRevision).toBe(1)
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

  it('user updates orchestration fields when replanning a DAG, then evidence and run assignment follow rules', () => {
    const seeded = validateAndApplyTaskGraphUpdate(createEmptyTaskGraphSnapshot(), {
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Implement parser',
          status: 'verified',
          role: 'coder',
          isolationMode: 'shared-workspace',
          assignedRunId: 'run_coder_1',
          acceptanceCheck: 'pnpm test parser',
          evidenceReceiptId: 'subagent:run_coder_1',
          attemptCount: 1
        },
        {
          nodeId: 'n2',
          title: 'Verify parser',
          status: 'failed',
          dependsOn: ['n1'],
          role: 'verifier',
          isolationMode: 'shared-readonly',
          assignedRunId: 'run_verifier_1',
          attemptCount: 1
        },
        {
          nodeId: 'n3',
          title: 'Summarize changes',
          status: 'blocked',
          dependsOn: ['n2'],
          role: 'explorer',
          assignedRunId: 'run_explorer_1'
        }
      ]
    })
    expect(seeded.ok).toBe(true)
    if (!seeded.ok) return

    // Updating assignedRunId alone MUST NOT invalidate verified evidence.
    const reassigned = validateAndApplyTaskGraphUpdate(seeded.snapshot, {
      expectedGraphRevision: 1,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Implement parser',
          assignedRunId: 'run_coder_2'
        }
      ]
    })
    expect(reassigned.ok).toBe(true)
    if (!reassigned.ok) return
    const n1AfterReassign = reassigned.snapshot.nodes.find((n) => n.nodeId === 'n1')
    expect(n1AfterReassign?.status).toBe('verified')
    expect(n1AfterReassign?.evidenceReceiptId).toBe('subagent:run_coder_1')
    expect(n1AfterReassign?.assignedRunId).toBe('run_coder_2')

    // Replanning failed node clears assignedRunId on reset nodes while preserving role & isolationMode.
    const replanned = validateAndApplyTaskGraphUpdate(reassigned.snapshot, {
      expectedGraphRevision: 2,
      replanFailedNodeId: 'n2',
      upsertNodes: []
    })
    expect(replanned.ok).toBe(true)
    if (!replanned.ok) return
    const n2Reset = replanned.snapshot.nodes.find((n) => n.nodeId === 'n2')
    const n3Reset = replanned.snapshot.nodes.find((n) => n.nodeId === 'n3')
    expect(n2Reset).toMatchObject({
      status: 'pending',
      role: 'verifier',
      isolationMode: 'shared-readonly'
    })
    expect(n2Reset?.assignedRunId).toBeUndefined()
    expect(n3Reset).toMatchObject({
      status: 'pending',
      role: 'explorer'
    })
    expect(n3Reset?.assignedRunId).toBeUndefined()

    // Changing role invalidates stale evidence.
    const roleChanged = validateAndApplyTaskGraphUpdate(replanned.snapshot, {
      expectedGraphRevision: 3,
      upsertNodes: [{ nodeId: 'n1', title: 'Implement parser', role: 'verifier' }]
    })
    expect(roleChanged.ok).toBe(true)
    if (!roleChanged.ok) return
    const n1RoleChanged = roleChanged.snapshot.nodes.find((n) => n.nodeId === 'n1')
    expect(n1RoleChanged?.status).toBe('pending')
    expect(n1RoleChanged?.evidenceReceiptId).toBeUndefined()

    // Re-verify and test changing isolationMode also invalidates stale evidence.
    const reverified = validateAndApplyTaskGraphUpdate(roleChanged.snapshot, {
      expectedGraphRevision: 4,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Implement parser',
          status: 'verified',
          evidenceReceiptId: 'subagent:run_coder_3'
        }
      ]
    })
    expect(reverified.ok).toBe(true)
    if (!reverified.ok) return

    const isolationChanged = validateAndApplyTaskGraphUpdate(reverified.snapshot, {
      expectedGraphRevision: 5,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Implement parser',
          isolationMode: 'worktree'
        }
      ]
    })
    expect(isolationChanged.ok).toBe(true)
    if (!isolationChanged.ok) return
    const n1IsolationChanged = isolationChanged.snapshot.nodes.find((n) => n.nodeId === 'n1')
    expect(n1IsolationChanged?.status).toBe('pending')
    expect(n1IsolationChanged?.evidenceReceiptId).toBeUndefined()
  })

  it('user verifies upstream receipts when reading the task graph, then downstream nodes unlock for dispatch', async () => {
    const store = createInMemoryTaskGraphStore()
    const confirmedReceipts = new Set<string>(['subagent:run_1'])
    const [readTool, updateTool] = createTaskGraphTools(store, {
      verifyEvidence: (node) =>
        Boolean(node.evidenceReceiptId && confirmedReceipts.has(node.evidenceReceiptId))
    })
    const registry = new ToolRegistry(process.cwd(), [
      registerTool(readTool),
      registerTool(updateTool)
    ])

    const updated = await registry.execute(
      {
        toolName: UPDATE_TASK_GRAPH,
        toolCallId: 'upd-verified',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [
            {
              nodeId: 'n1',
              title: 'Build core',
              status: 'verified',
              role: 'coder',
              assignedRunId: 'run_1',
              isolationMode: 'shared-workspace',
              acceptanceCheck: 'pnpm test core',
              evidenceReceiptId: 'subagent:run_1',
              attemptCount: 1
            },
            {
              nodeId: 'n2',
              title: 'Verify core',
              dependsOn: ['n1'],
              role: 'verifier',
              isolationMode: 'shared-readonly'
            }
          ]
        }
      },
      new AbortController().signal
    )
    expect(updated.result.isError).toBe(false)
    const parsedUpdate = JSON.parse(updated.result.output)
    expect(parsedUpdate.autoDispatchableNodeIds).toEqual(['n2'])
    expect(parsedUpdate.nodes[0]).toMatchObject({
      nodeId: 'n1',
      role: 'coder',
      assignedRunId: 'run_1',
      isolationMode: 'shared-workspace'
    })

    const read = await registry.execute(
      { toolName: READ_TASK_GRAPH, toolCallId: 'read-verified', input: {} },
      new AbortController().signal
    )
    expect(read.result.isError).toBe(false)
    expect(JSON.parse(read.result.output).autoDispatchableNodeIds).toEqual(['n2'])

    // Revoking host confirmation immediately locks autoDispatchableNodeIds again.
    confirmedReceipts.clear()
    const readRevoked = await registry.execute(
      { toolName: READ_TASK_GRAPH, toolCallId: 'read-revoked', input: {} },
      new AbortController().signal
    )
    expect(JSON.parse(readRevoked.result.output).autoDispatchableNodeIds).toEqual([])
  })
})
