import type { ApprovalGrant, SessionSummary } from '@mico/protocol'
import { stubWindowApi } from '@renderer/test/window-api'
import type { ApprovalsAPI, SessionsAPI } from '@shared/ipc/contracts'
import type { ApprovalGrantsChangedEvent } from '@shared/ipc/schemas/approvals'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getApprovalGrantsSnapshot,
  getSessionModes,
  hydrateSessionModes,
  loadApprovalGrants,
  resetApprovalGrantsStoreForTests,
  revokeAllApprovalGrants,
  revokeApprovalGrant,
  updateSessionModes,
  useApprovalGrants,
  useApprovalGrantsSync,
  useSessionModes
} from './approval-grants-store'

function makeGrant(overrides: Partial<ApprovalGrant> = {}): ApprovalGrant {
  return {
    id: 'grant-1',
    scope: 'session',
    matcherKind: 'bash_prefix',
    matcherValue: 'pnpm test',
    createdAt: 1_700_000_000_000,
    sessionId: 'session-1',
    ...overrides
  }
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Saved chat',
    defaultProfile: null,
    sandboxMode: 'workspace-write',
    approvalMode: 'ask',
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    ...overrides
  }
}

beforeEach(() => {
  resetApprovalGrantsStoreForTests()
})

afterEach(() => {
  resetApprovalGrantsStoreForTests()
})

describe('approval-grants-store', () => {
  it('user updates session execution modes when saving succeeds, then optimistic state reconciles with the persisted summary', async () => {
    const pending = Promise.withResolvers<SessionSummary>()
    const setExecutionModes = vi.fn<SessionsAPI['setExecutionModes']>(() => pending.promise)
    stubWindowApi({ sessions: { setExecutionModes } })

    hydrateSessionModes('session-1', { sandboxMode: 'workspace-write', approvalMode: 'ask' })
    const { result } = renderHook(() => useSessionModes('session-1'))
    expect(result.current).toEqual({ sandboxMode: 'workspace-write', approvalMode: 'ask' })

    let updatePromise!: Promise<SessionSummary>
    act(() => {
      updatePromise = updateSessionModes('session-1', { approvalMode: 'auto' })
    })

    // Optimistic state updates immediately while IPC persistence is still in flight.
    expect(result.current).toEqual({ sandboxMode: 'workspace-write', approvalMode: 'auto' })
    expect(getSessionModes('session-1')).toEqual({
      sandboxMode: 'workspace-write',
      approvalMode: 'auto'
    })
    expect(setExecutionModes).toHaveBeenCalledWith({
      sessionId: 'session-1',
      approvalMode: 'auto'
    })

    await act(async () => {
      pending.resolve(
        makeSummary({
          sandboxMode: 'read-only',
          approvalMode: 'plan'
        })
      )
      await updatePromise
    })

    expect(result.current).toEqual({ sandboxMode: 'read-only', approvalMode: 'plan' })
  })

  it('user updates session execution modes when persistence fails, then the store rolls back to the prior modes', async () => {
    const setExecutionModes = vi
      .fn<SessionsAPI['setExecutionModes']>()
      .mockRejectedValue(new Error('SQLite busy'))
    stubWindowApi({ sessions: { setExecutionModes } })

    hydrateSessionModes('session-1', { sandboxMode: 'read-only', approvalMode: 'plan' })
    const { result } = renderHook(() => useSessionModes('session-1'))

    await act(async () => {
      await expect(
        updateSessionModes('session-1', { sandboxMode: 'full-access', approvalMode: 'ask' })
      ).rejects.toThrow('SQLite busy')
    })

    expect(result.current).toEqual({ sandboxMode: 'read-only', approvalMode: 'plan' })
  })

  it('user triggers concurrent grant loads when the first request is in flight, then identical queries deduplicate into one IPC call', async () => {
    const pending = Promise.withResolvers<ApprovalGrant[]>()
    const listGrants = vi.fn<ApprovalsAPI['listGrants']>(() => pending.promise)
    stubWindowApi({ approvals: { listGrants } })

    const { result } = renderHook(() => useApprovalGrants())
    let first!: Promise<readonly ApprovalGrant[]>
    let second!: Promise<readonly ApprovalGrant[]>
    act(() => {
      first = loadApprovalGrants()
      second = loadApprovalGrants()
    })

    expect(listGrants).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)

    const grant = makeGrant()
    await act(async () => {
      pending.resolve([grant])
      await Promise.all([first, second])
    })

    expect(result.current.loaded).toBe(true)
    expect(result.current.loading).toBe(false)
    expect(result.current.grants).toEqual([grant])
  })

  it('user revokes one grant or all grants when grants are loaded, then the active list updates immediately', async () => {
    const first = makeGrant({ id: 'grant-1', matcherValue: 'pnpm test' })
    const second = makeGrant({ id: 'grant-2', scope: 'workspace', matcherValue: 'src/renderer' })
    const listGrants = vi.fn<ApprovalsAPI['listGrants']>().mockResolvedValue([first, second])
    const revokeGrant = vi.fn<ApprovalsAPI['revokeGrant']>().mockResolvedValue({ revoked: true })
    const revokeAllGrants = vi
      .fn<ApprovalsAPI['revokeAllGrants']>()
      .mockResolvedValue({ revokedCount: 1 })
    stubWindowApi({ approvals: { listGrants, revokeGrant, revokeAllGrants } })

    const { result } = renderHook(() => useApprovalGrants())
    await act(async () => {
      await loadApprovalGrants()
    })
    expect(result.current.grants).toHaveLength(2)

    await act(async () => {
      expect(await revokeApprovalGrant('grant-1', 'User revoked')).toBe(true)
    })
    expect(revokeGrant).toHaveBeenCalledWith({ grantId: 'grant-1', reason: 'User revoked' })
    expect(result.current.grants).toEqual([second])

    await act(async () => {
      expect(await revokeAllApprovalGrants()).toBe(1)
    })
    expect(revokeAllGrants).toHaveBeenCalledWith(undefined)
    expect(result.current.grants).toEqual([])
  })

  it.each(['one', 'all'])(
    'user revokes %s when a refresh is pending, then the list settles',
    async (scope) => {
      const oldRead = Promise.withResolvers<ApprovalGrant[]>()
      const grant = makeGrant()
      const listGrants = vi
        .fn<ApprovalsAPI['listGrants']>()
        .mockResolvedValueOnce([grant])
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue([])
      const revokeGrant = vi.fn<ApprovalsAPI['revokeGrant']>().mockResolvedValue({ revoked: true })
      const revokeAllGrants = vi
        .fn<ApprovalsAPI['revokeAllGrants']>()
        .mockResolvedValue({ revokedCount: 1 })
      stubWindowApi({ approvals: { listGrants, revokeGrant, revokeAllGrants } })
      const { result } = renderHook(() => useApprovalGrants())
      await act(async () => {
        await loadApprovalGrants()
      })
      let pending: Promise<readonly ApprovalGrant[]>
      act(() => {
        pending = loadApprovalGrants()
      })
      expect(result.current.loading).toBe(true)
      await act(async () => {
        if (scope === 'one') await revokeApprovalGrant(grant.id)
        else await revokeAllApprovalGrants()
      })
      await act(async () => {
        oldRead.resolve([grant])
        await pending
      })
      expect(result.current).toMatchObject({
        grants: [],
        loaded: true,
        loading: false,
        error: null
      })
    }
  )

  it('user receives an approval grants changed event when sync is mounted, then active grants refresh automatically', async () => {
    let listener: ((event: ApprovalGrantsChangedEvent) => void) | undefined
    const refreshedGrant = makeGrant({ id: 'grant-fresh', matcherValue: 'git status' })
    const listGrants = vi
      .fn<ApprovalsAPI['listGrants']>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([refreshedGrant])
    const onGrantsChanged = vi.fn<ApprovalsAPI['onGrantsChanged']>((cb) => {
      listener = cb
      return () => {
        listener = undefined
      }
    })
    stubWindowApi({ approvals: { listGrants, onGrantsChanged } })

    const { result } = renderHook(() => {
      useApprovalGrantsSync()
      return useApprovalGrants()
    })

    await act(async () => {
      await loadApprovalGrants()
    })
    expect(result.current.grants).toEqual([])

    act(() => {
      listener?.({ reason: 'created', sessionId: 'session-1', projectId: null })
    })

    await waitFor(() => expect(result.current.grants).toEqual([refreshedGrant]))
    expect(listGrants).toHaveBeenCalledTimes(2)
  })

  it('user receives an approval grants changed event when no grants view is subscribed, then store marks stale without IPC query', async () => {
    let listener: ((event: ApprovalGrantsChangedEvent) => void) | undefined
    const listGrants = vi.fn<ApprovalsAPI['listGrants']>().mockResolvedValue([makeGrant()])
    const onGrantsChanged = vi.fn<ApprovalsAPI['onGrantsChanged']>((cb) => {
      listener = cb
      return () => {
        listener = undefined
      }
    })
    stubWindowApi({ approvals: { listGrants, onGrantsChanged } })

    renderHook(() => useApprovalGrantsSync())
    await loadApprovalGrants()
    expect(getApprovalGrantsSnapshot().loaded).toBe(true)
    expect(listGrants).toHaveBeenCalledTimes(1)

    act(() => {
      listener?.({ reason: 'created', sessionId: 'session-1', projectId: null })
    })

    expect(listGrants).toHaveBeenCalledTimes(1)
    expect(getApprovalGrantsSnapshot().loaded).toBe(false)
  })
})
