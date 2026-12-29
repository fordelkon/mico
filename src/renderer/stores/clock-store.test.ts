import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetClockStoreForTests, useSharedClockNow } from './clock-store'

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state
  })
}

afterEach(() => {
  setDocumentVisibility('visible')
  resetClockStoreForTests()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('clock-store', () => {
  it('user views multiple active timers when window hides and restores, then one shared clock pauses and snaps back', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(10_000))
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')

    const first = renderHook(() => useSharedClockNow(true))
    const second = renderHook(() => useSharedClockNow(true))
    const inactive = renderHook(() => useSharedClockNow(false))

    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(first.result.current).toBe(10_000)
    expect(second.result.current).toBe(10_000)
    expect(inactive.result.current).toBe(10_000)

    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(first.result.current).toBe(11_000)
    expect(second.result.current).toBe(11_000)

    // Hiding the document stops the interval; advancing timers produces no background ticks.
    act(() => {
      setDocumentVisibility('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
    })
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(first.result.current).toBe(11_000)

    // Becoming visible snaps immediately to current wall time and resumes ticking.
    act(() => {
      setDocumentVisibility('visible')
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(first.result.current).toBe(16_000)
    expect(second.result.current).toBe(16_000)

    first.unmount()
    second.unmount()
    inactive.unmount()
  })
})
