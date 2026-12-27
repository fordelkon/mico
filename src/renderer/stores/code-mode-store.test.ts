import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyCodeModeEvent,
  flushCodeModeConsoleNotifications,
  getCodeModeRun,
  resetCodeModeStoreForTests,
  useCodeModeRun,
  useCodeModeRunSummary
} from './code-mode-store'

afterEach(() => {
  resetCodeModeStoreForTests()
  vi.restoreAllMocks()
})

describe('code-mode-store', () => {
  it('user streams console lines when Code Mode runs, then summary hook ignores console churn and full run coalesces on rAF', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)

    let fullRenders = 0
    let summaryRenders = 0
    const fullHook = renderHook(() => {
      fullRenders += 1
      return useCodeModeRun('cm-1')
    })
    const summaryHook = renderHook(() => {
      summaryRenders += 1
      return useCodeModeRunSummary('cm-1')
    })

    act(() => {
      applyCodeModeEvent({
        type: 'epoch_start',
        toolCallId: 'cm-1',
        epoch: 1,
        phase: 'running',
        timestamp: 100
      })
    })
    expect(fullRenders).toBe(2)
    expect(summaryRenders).toBe(2)

    // First console line flips hasConsoleOutput: false -> true once.
    act(() => {
      applyCodeModeEvent({
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stdout',
        chunk: 'line 1\n',
        timestamp: 110
      })
    })
    expect(summaryHook.result.current?.hasConsoleOutput).toBe(true)
    expect(summaryRenders).toBe(3)
    expect(fullRenders).toBe(2)

    // Subsequent console lines do NOT rerender summary hook and coalesce full run notifications.
    act(() => {
      applyCodeModeEvent({
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stdout',
        chunk: 'line 2\n',
        timestamp: 111
      })
      applyCodeModeEvent({
        type: 'console',
        toolCallId: 'cm-1',
        epoch: 1,
        stream: 'stdout',
        chunk: 'line 3\n',
        timestamp: 112
      })
    })
    expect(summaryRenders).toBe(3)
    expect(fullRenders).toBe(2)
    expect(getCodeModeRun('cm-1')?.consoleLines).toHaveLength(3)

    act(() => {
      flushCodeModeConsoleNotifications()
    })
    expect(fullRenders).toBe(3)
    expect(fullHook.result.current?.consoleLines).toHaveLength(3)
  })

  it('user appends inner calls monotonically and updates tail calls when running, then ordering and replay semantics stay exact', () => {
    applyCodeModeEvent({
      type: 'inner_call',
      toolCallId: 'cm-seq',
      epoch: 1,
      call: {
        seq: 1,
        toolCallId: 'c1',
        namespace: 'ws',
        method: 'read',
        toolName: 'Read',
        status: 'running',
        startedAt: 10
      },
      timestamp: 10
    })
    applyCodeModeEvent({
      type: 'inner_call',
      toolCallId: 'cm-seq',
      epoch: 1,
      call: {
        seq: 2,
        toolCallId: 'c2',
        namespace: 'ws',
        method: 'edit',
        toolName: 'Edit',
        status: 'completed',
        startedAt: 20,
        durationMs: 5
      },
      timestamp: 25
    })
    applyCodeModeEvent({
      type: 'inner_call',
      toolCallId: 'cm-seq',
      epoch: 1,
      call: {
        seq: 1,
        toolCallId: 'c1',
        namespace: 'ws',
        method: 'read',
        toolName: 'Read',
        status: 'completed',
        startedAt: 10,
        durationMs: 12
      },
      timestamp: 22
    })

    const calls = getCodeModeRun('cm-seq')?.innerCalls
    expect(calls?.map((c) => [c.seq, c.status, c.durationMs])).toEqual([
      [1, 'completed', 12],
      [2, 'completed', 5]
    ])
  })
})
