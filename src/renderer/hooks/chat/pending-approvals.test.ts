import type { PermissionResponse, ToolPermissionData } from '@mico/coding-agent/contracts'
import { describe, expect, it, vi } from 'vitest'
import { PendingApprovalStore } from './pending-approvals'

function createPermission(
  overrides: Partial<ToolPermissionData> & Pick<ToolPermissionData, 'approvalId' | 'toolCallId'>
): ToolPermissionData {
  return {
    toolName: 'Bash',
    cwd: '/workspace',
    input: { command: 'echo hello' },
    reason: 'Review command execution.',
    state: 'pending',
    ...overrides
  }
}

describe('PendingApprovalStore', () => {
  it('user receives multiple approvals when tools pause, then pending requests stay in arrival order', () => {
    const changes: boolean[] = []
    const listener = vi.fn<() => void>()
    const store = new PendingApprovalStore({
      onHasPendingChange: (hasPending) => changes.push(hasPending)
    })
    const unsubscribe = store.subscribe(listener)

    const first = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000001',
      toolCallId: 'call-1'
    })
    const second = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000002',
      toolCallId: 'call-2'
    })

    store.receive(first)
    store.receive(second)
    expect(store.getSnapshot().pending).toEqual([first, second])
    expect(changes).toEqual([true])
    expect(listener).toHaveBeenCalledTimes(2)

    store.receive({ ...first, state: 'approved' })
    expect(store.getSnapshot().pending).toEqual([second])
    expect(changes).toEqual([true])

    // Duplicate terminal updates are ignored once removed.
    store.receive({ ...first, state: 'approved' })
    expect(listener).toHaveBeenCalledTimes(3)

    store.receive({ ...second, state: 'denied' })
    expect(store.getSnapshot().pending).toEqual([])
    expect(changes).toEqual([true, false])
    unsubscribe()
  })

  it('user resolves one shared-parent approval when workers run in parallel, then sibling approvals stay pending', () => {
    const changes: boolean[] = []
    const store = new PendingApprovalStore({
      onHasPendingChange: (hasPending) => changes.push(hasPending)
    })

    const workerOne = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000011',
      toolCallId: 'shared-parent',
      toolName: 'Read'
    })
    const workerTwo = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000012',
      toolCallId: 'shared-parent',
      toolName: 'Read'
    })

    store.receive(workerOne)
    store.receive(workerTwo)
    store.receive({ ...workerOne, state: 'approved' })

    expect(store.getSnapshot().pending).toEqual([workerTwo])
    expect(changes).toEqual([true])

    store.receive({ ...workerTwo, state: 'cancelled' })
    expect(store.getSnapshot().pending).toEqual([])
    expect(changes).toEqual([true, false])
  })

  it('user receives an updated pending approval when reconnecting, then its position stays intact', () => {
    const changes: boolean[] = []
    const store = new PendingApprovalStore({
      onHasPendingChange: (hasPending) => changes.push(hasPending)
    })

    const first = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000021',
      toolCallId: 'call-1',
      reason: 'Initial reason'
    })
    const second = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000022',
      toolCallId: 'call-2'
    })
    const updatedFirst = { ...first, reason: 'Updated reason' }

    store.receive(first)
    store.receive(second)
    store.receive(updatedFirst)

    expect(store.getSnapshot().pending).toEqual([updatedFirst, second])
    expect(changes).toEqual([true])
  })

  it('user sees a tool finish when its approval is stale, then matching pending approvals clear', () => {
    const changes: boolean[] = []
    const listener = vi.fn<() => void>()
    const store = new PendingApprovalStore({
      onHasPendingChange: (hasPending) => changes.push(hasPending)
    })
    store.subscribe(listener)

    const parentOne = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000031',
      toolCallId: 'shared-parent'
    })
    const parentTwo = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000032',
      toolCallId: 'shared-parent'
    })
    const other = createPermission({
      approvalId: '00000000-0000-4000-8000-000000000033',
      toolCallId: 'other-call'
    })

    store.receive(parentOne)
    store.receive(parentTwo)
    store.receive(other)
    listener.mockClear()

    store.settleToolCall('unknown-call')
    expect(listener).not.toHaveBeenCalled()

    store.settleToolCall('shared-parent')
    expect(store.getSnapshot().pending).toEqual([other])
    expect(changes).toEqual([true])
    expect(listener).toHaveBeenCalledOnce()

    store.settleToolCall('other-call')
    expect(store.getSnapshot().pending).toEqual([])
    expect(changes).toEqual([true, false])
  })

  it('user ends a turn when approvals remain open, then clearing removes them and updates pending state', () => {
    const changes: boolean[] = []
    const listener = vi.fn<() => void>()
    const store = new PendingApprovalStore({
      onHasPendingChange: (hasPending) => changes.push(hasPending)
    })
    store.subscribe(listener)

    store.clear()
    expect(listener).not.toHaveBeenCalled()
    expect(changes).toEqual([])

    store.receive(
      createPermission({
        approvalId: '00000000-0000-4000-8000-000000000041',
        toolCallId: 'call-1'
      })
    )
    store.clear()
    expect(store.getSnapshot().pending).toEqual([])
    expect(changes).toEqual([true, false])
  })

  it('user answers a pending approval when responding, then the decision reaches the active permission handler', async () => {
    const response: PermissionResponse = {
      approvalId: '00000000-0000-4000-8000-000000000051',
      decision: 'allow'
    }
    const injected = vi.fn<(input: PermissionResponse) => Promise<void>>().mockResolvedValue()
    const customStore = new PendingApprovalStore({ respondToPermission: injected })
    await customStore.getSnapshot().respond(response)
    expect(injected).toHaveBeenCalledWith(response)

    const defaultStore = new PendingApprovalStore()
    const swappedRespond = vi.fn<(input: PermissionResponse) => Promise<void>>().mockResolvedValue()
    const previousApi = window.api
    try {
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: { ...previousApi, chat: { respondToPermission: swappedRespond } }
      })
      await defaultStore.getSnapshot().respond({ ...response, decision: 'deny' })
      expect(swappedRespond).toHaveBeenCalledWith({ ...response, decision: 'deny' })
    } finally {
      Object.defineProperty(window, 'api', { configurable: true, value: previousApi })
    }
  })
})
