import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFrameBatcher } from './frame-scheduler'

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state
  })
}

afterEach(() => {
  setDocumentVisibility('visible')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('createFrameBatcher', () => {
  it('user receives one flush when multiple visible updates schedule in one frame, then rAF coalesces them', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)

    let flushes = 0
    const batcher = createFrameBatcher(() => {
      flushes += 1
    })

    batcher.schedule()
    batcher.schedule()
    batcher.schedule()

    expect(batcher.isPending()).toBe(true)
    expect(callbacks).toHaveLength(1)
    expect(flushes).toBe(0)

    callbacks[0](16)

    expect(flushes).toBe(1)
    expect(batcher.isPending()).toBe(false)
  })

  it('user keeps receiving background updates when the window is hidden, then timer fallback flushes', () => {
    vi.useFakeTimers()
    setDocumentVisibility('hidden')
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame')

    let flushes = 0
    const batcher = createFrameBatcher(
      () => {
        flushes += 1
      },
      { hiddenIntervalMs: 40 }
    )

    batcher.schedule()
    batcher.schedule()

    expect(rafSpy).not.toHaveBeenCalled()
    expect(flushes).toBe(0)

    vi.advanceTimersByTime(40)
    expect(flushes).toBe(1)
    expect(batcher.isPending()).toBe(false)
  })

  it('user hides the window mid-frame when rAF is pending, then pending work switches to fallback timer', () => {
    vi.useFakeTimers()
    const callbacks: FrameRequestCallback[] = []
    const cancelledIds: number[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      cancelledIds.push(id)
    })

    let flushes = 0
    const batcher = createFrameBatcher(
      () => {
        flushes += 1
      },
      { hiddenIntervalMs: 32 }
    )

    batcher.schedule()
    expect(callbacks).toHaveLength(1)

    setDocumentVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))

    expect(cancelledIds).toEqual([1])
    expect(batcher.isPending()).toBe(true)
    expect(flushes).toBe(0)

    vi.advanceTimersByTime(32)
    expect(flushes).toBe(1)
    expect(batcher.isPending()).toBe(false)
  })

  it('user triggers a synchronous flush when a frame is pending, then the scheduled frame cancels cleanly', () => {
    const cancelledIds: number[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 7)
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      cancelledIds.push(id)
    })

    let flushes = 0
    const batcher = createFrameBatcher(() => {
      flushes += 1
    })

    batcher.schedule()
    batcher.flush()

    expect(cancelledIds).toEqual([7])
    expect(flushes).toBe(1)
    expect(batcher.isPending()).toBe(false)
  })
})
