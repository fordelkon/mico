import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPausableBudgetTimer } from './pausable-clock'

describe('createPausableBudgetTimer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('user starts a budget timer when paused during waiting, then only active time consumes the budget', () => {
    vi.useFakeTimers()
    let timeouts = 0
    const timer = createPausableBudgetTimer({
      timeoutMs: 1_000,
      onTimeout: () => {
        timeouts += 1
      }
    })

    expect(timer.isRunning()).toBe(false)
    expect(timer.getRemainingMs()).toBe(1_000)

    timer.start()
    expect(timer.isRunning()).toBe(true)
    vi.advanceTimersByTime(400)
    expect(timer.getRemainingMs()).toBe(600)

    timer.pause()
    expect(timer.isRunning()).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(timeouts).toBe(0)
    expect(timer.getRemainingMs()).toBe(600)
    expect(timer.isTimedOut()).toBe(false)
    expect(timer.isExhausted()).toBe(false)

    timer.start()
    vi.advanceTimersByTime(599)
    expect(timeouts).toBe(0)
    expect(timer.getRemainingMs()).toBe(1)

    vi.advanceTimersByTime(1)
    expect(timeouts).toBe(1)
    expect(timer.isTimedOut()).toBe(true)
    expect(timer.isExhausted()).toBe(true)
    expect(timer.isRunning()).toBe(false)
    expect(timer.getRemainingMs()).toBe(0)
  })

  it('user blocks or disposes a budget timer when gating startup, then timeout never fires after disposal', () => {
    vi.useFakeTimers()
    let allowStart = false
    let timeouts = 0
    const timer = createPausableBudgetTimer({
      timeoutMs: 500,
      canStart: () => allowStart,
      onTimeout: () => {
        timeouts += 1
      }
    })

    timer.start()
    expect(timer.isRunning()).toBe(false)
    vi.advanceTimersByTime(1_000)
    expect(timeouts).toBe(0)

    allowStart = true
    timer.start()
    expect(timer.isRunning()).toBe(true)
    vi.advanceTimersByTime(200)
    timer.dispose()
    expect(timer.isRunning()).toBe(false)

    timer.start()
    vi.advanceTimersByTime(1_000)
    expect(timeouts).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
