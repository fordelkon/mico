import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendToolOutputDelta,
  clearSessionToolOutputs,
  clearToolOutput,
  flushToolOutputNotifications,
  getToolLiveOutput,
  resetToolOutputStoreForTests,
  TOOL_OUTPUT_SLAB_CHARS,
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

  it('user streams large tool output when chunks exceed 4 KiB, then sealed slabs keep identical object references', () => {
    const blockA = 'a'.repeat(TOOL_OUTPUT_SLAB_CHARS)
    const blockB = 'b'.repeat(2048)
    const blockC = 'c'.repeat(3000)

    appendToolOutputDelta('tc-slab', 'stdout', blockA + blockB)
    const firstSnapshot = getToolLiveOutput('tc-slab')
    expect(firstSnapshot?.chunks).toHaveLength(2)
    expect(firstSnapshot?.chunks?.[0].text).toHaveLength(TOOL_OUTPUT_SLAB_CHARS)
    expect(firstSnapshot?.chunks?.[1].text).toHaveLength(2048)
    const sealedSlabZero = firstSnapshot?.chunks?.[0]

    appendToolOutputDelta('tc-slab', 'stdout', blockC)
    const secondSnapshot = getToolLiveOutput('tc-slab')
    expect(secondSnapshot?.chunks).toHaveLength(3)
    expect(secondSnapshot?.chunks?.[0]).toBe(sealedSlabZero)
    expect(secondSnapshot?.chunks?.[1].text).toHaveLength(TOOL_OUTPUT_SLAB_CHARS)
    expect(secondSnapshot?.chunks?.[2].text).toHaveLength(952)

    const sealedSlabOne = secondSnapshot?.chunks?.[1]
    appendToolOutputDelta('tc-slab', 'stdout', 'tail\n')
    const thirdSnapshot = getToolLiveOutput('tc-slab')
    expect(thirdSnapshot?.chunks).toHaveLength(3)
    expect(thirdSnapshot?.chunks?.[0]).toBe(sealedSlabZero)
    expect(thirdSnapshot?.chunks?.[1]).toBe(sealedSlabOne)
    expect(thirdSnapshot?.chunks?.[2].text).toBe(`${'c'.repeat(952)}tail\n`)
  })
})
