import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendToolOutputDelta,
  clearSessionToolOutputs,
  clearToolOutput,
  flushToolOutputNotifications,
  getToolLiveOutput,
  resetToolOutputStoreForTests,
  useToolLiveOutput
} from './tool-output-store'

afterEach(() => {
  resetToolOutputStoreForTests()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('tool-output-store', () => {
  it('user streams stdout and stderr deltas when a tool runs, then rAF coalesces notifications and clears on settlement', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)

    let renders = 0
    const { result } = renderHook(() => {
      renders += 1
      return useToolLiveOutput('tc-bash-1')
    })
    expect(result.current).toBeUndefined()
    expect(renders).toBe(1)

    act(() => {
      appendToolOutputDelta('tc-bash-1', 'stdout', 'line 1\n')
      appendToolOutputDelta('tc-bash-1', 'stdout', 'line 2\n')
      appendToolOutputDelta('tc-bash-1', 'stderr', 'warn\n')
    })

    // Synchronous read reflects latest state immediately, while React notification waits for rAF.
    expect(getToolLiveOutput('tc-bash-1')).toMatchObject({
      stdout: 'line 1\nline 2\n',
      stderr: 'warn\n',
      lastStream: 'stderr',
      chunks: [
        { stream: 'stdout', text: 'line 1\nline 2\n' },
        { stream: 'stderr', text: 'warn\n' }
      ]
    })
    expect(renders).toBe(1)
    expect(callbacks).toHaveLength(1)

    act(() => {
      callbacks[0](16)
    })
    expect(renders).toBe(2)
    expect(result.current?.stdout).toBe('line 1\nline 2\n')
    expect(result.current?.stderr).toBe('warn\n')

    act(() => {
      clearToolOutput('tc-bash-1')
    })
    expect(result.current).toBeUndefined()
    expect(renders).toBe(3)
  })

  it('user finishes a turn with multiple active tool outputs when clearing session outputs, then all matching entries clear synchronously', () => {
    appendToolOutputDelta('tc-1', 'stdout', 'one')
    appendToolOutputDelta('tc-2', 'preview', 'two')
    appendToolOutputDelta('tc-other', 'stdout', 'keep')
    flushToolOutputNotifications()

    clearSessionToolOutputs(['tc-1', 'tc-2'])

    expect(getToolLiveOutput('tc-1')).toBeUndefined()
    expect(getToolLiveOutput('tc-2')).toBeUndefined()
    expect(getToolLiveOutput('tc-other')?.stdout).toBe('keep')
  })
})
