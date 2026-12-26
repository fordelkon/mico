import { stubWindowApi } from '@renderer/test/window-api'
import type { TerminalAPI } from '@shared/ipc/contracts'
import type {
  TerminalEvent,
  TerminalListResponse,
  TerminalSessionSummary
} from '@shared/ipc/schemas/terminal'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  refreshProjectTerminals,
  removeTerminalSession,
  resetTerminalStoreForTests,
  subscribeTerminalEvents,
  syncProjectTerminals,
  upsertTerminalSession,
  useProjectRunningTerminalCount,
  useProjectTerminalSessions,
  useTerminalSessionStatus
} from './terminal-store'

function createFakeTerminalApi() {
  let activeListener: ((event: TerminalEvent) => void) | undefined
  const detach = vi.fn<() => void>(() => {
    activeListener = undefined
  })
  const onEvent = vi.fn<TerminalAPI['onEvent']>((listener) => {
    activeListener = listener
    return detach
  })
  const list = vi.fn<TerminalAPI['list']>(async () => ({ sessions: [] }))

  return {
    api: { onEvent, list },
    detach,
    emit(event: TerminalEvent) {
      activeListener?.(event)
    }
  }
}

const alphaOne: TerminalSessionSummary = {
  id: 'term-a1',
  projectId: 'proj-a',
  name: 'Shell 1',
  status: 'connected',
  exitCode: null,
  createdAt: 100
}

const alphaTwo: TerminalSessionSummary = {
  id: 'term-a2',
  projectId: 'proj-a',
  name: 'Shell 2',
  status: 'connected',
  exitCode: null,
  createdAt: 200
}

const betaOne: TerminalSessionSummary = {
  id: 'term-b1',
  projectId: 'proj-b',
  name: 'Shell B1',
  status: 'connected',
  exitCode: null,
  createdAt: 300
}

afterEach(() => {
  cleanup()
  resetTerminalStoreForTests()
})

describe('terminal-store', () => {
  it('user attaches multiple terminal listeners when subscribing, then one IPC listener multiplexes and detaches when empty', () => {
    const fake = createFakeTerminalApi()
    stubWindowApi({ terminal: fake.api })

    const first = vi.fn<(event: TerminalEvent) => void>()
    const second = vi.fn<(event: TerminalEvent) => void>()

    const unsubFirst = subscribeTerminalEvents(first)
    const unsubSecond = subscribeTerminalEvents(second)

    expect(fake.api.onEvent).toHaveBeenCalledTimes(1)

    const outputEvent: TerminalEvent = { type: 'data', sessionId: 'term-a1', data: 'hello\n' }
    fake.emit(outputEvent)
    expect(first).toHaveBeenCalledWith(outputEvent)
    expect(second).toHaveBeenCalledWith(outputEvent)

    unsubFirst()
    expect(fake.detach).not.toHaveBeenCalled()

    const exitEvent: TerminalEvent = { type: 'exit', sessionId: 'term-a1', exitCode: 0 }
    fake.emit(exitEvent)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledWith(exitEvent)

    unsubSecond()
    expect(fake.detach).toHaveBeenCalledTimes(1)

    const unsubThird = subscribeTerminalEvents(first)
    expect(fake.api.onEvent).toHaveBeenCalledTimes(2)
    unsubThird()
    expect(fake.detach).toHaveBeenCalledTimes(2)
  })

  it('user sees live terminal counts drop when a shell exits, then unrelated projects do not re-render', () => {
    const fake = createFakeTerminalApi()
    stubWindowApi({ terminal: fake.api })

    syncProjectTerminals('proj-a', [alphaOne, alphaTwo])
    syncProjectTerminals('proj-b', [betaOne])

    let projectARenders = 0
    let projectBRenders = 0
    const countA = renderHook(() => {
      projectARenders += 1
      return useProjectRunningTerminalCount('proj-a')
    })
    const countB = renderHook(() => {
      projectBRenders += 1
      return useProjectRunningTerminalCount('proj-b')
    })
    const statusA1 = renderHook(() => useTerminalSessionStatus('term-a1'))
    const sessionsA = renderHook(() => useProjectTerminalSessions('proj-a'))

    expect(fake.api.onEvent).toHaveBeenCalledTimes(1)
    expect(countA.result.current).toBe(2)
    expect(countB.result.current).toBe(1)
    expect(statusA1.result.current).toBe('connected')

    const baselineARenders = projectARenders
    const baselineBRenders = projectBRenders

    // PTY data events must not re-render count or status selectors.
    act(() => {
      fake.emit({ type: 'data', sessionId: 'term-a1', data: 'chunk' })
    })
    expect(projectARenders).toBe(baselineARenders)
    expect(projectBRenders).toBe(baselineBRenders)

    // Exit event updates only the affected project and session.
    act(() => {
      fake.emit({ type: 'exit', sessionId: 'term-a1', exitCode: 137 })
    })
    expect(countA.result.current).toBe(1)
    expect(statusA1.result.current).toBe('exited')
    expect(sessionsA.result.current[0]?.exitCode).toBe(137)
    expect(countB.result.current).toBe(1)
    expect(projectBRenders).toBe(baselineBRenders)

    act(() => {
      upsertTerminalSession({ ...alphaOne, status: 'connected', exitCode: null })
    })
    expect(countA.result.current).toBe(2)

    act(() => {
      removeTerminalSession('term-a2')
    })
    expect(countA.result.current).toBe(1)
    expect(sessionsA.result.current).toHaveLength(1)
  })

  it('user requests terminal sessions concurrently when refreshing a project, then one IPC list populates selectors', async () => {
    const fake = createFakeTerminalApi()
    const pending = Promise.withResolvers<TerminalListResponse>()
    fake.api.list.mockReturnValue(pending.promise)
    stubWindowApi({ terminal: fake.api })

    const countHook = renderHook(() => useProjectRunningTerminalCount('proj-a'))

    const firstCall = refreshProjectTerminals('proj-a')
    const secondCall = refreshProjectTerminals('proj-a')
    expect(fake.api.list).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve({ sessions: [alphaOne] })
      await Promise.all([firstCall, secondCall])
    })

    expect(countHook.result.current).toBe(1)
  })
})
