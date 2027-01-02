import { describe, expect, it, vi } from 'vitest'
import { createTurnClock } from './turn-clock'

describe('createTurnClock', () => {
  it('user tracks active and paused time when sequential pauses occur, then elapsedMs excludes paused intervals', () => {
    let now = 1_000
    const events: Array<
      | { kind: 'pause'; step: number; reason: string }
      | { kind: 'resume'; step: number; reason: string; pausedMs: number }
    > = []
    const clock = createTurnClock({
      nowMs: () => now,
      onPause: (step, reason) => events.push({ kind: 'pause', step, reason }),
      onResume: (step, reason, pausedMs) => events.push({ kind: 'resume', step, reason, pausedMs })
    })

    expect(clock.startedAtMs).toBe(1_000)

    now = 1_120
    expect(clock.elapsedMs()).toBe(120)
    expect(clock.pausedMs()).toBe(0)

    const resumeFirst = clock.pauseTimerFor(1)('approval')
    now = 1_370
    expect(clock.elapsedMs()).toBe(120)
    expect(clock.pausedMs()).toBe(250)
    expect(clock.elapsedMs(1_500)).toBe(120)
    expect(clock.pausedMs(1_500)).toBe(380)

    resumeFirst()
    now = 1_450
    expect(clock.elapsedMs()).toBe(200)
    expect(clock.pausedMs()).toBe(250)

    const resumeSecond = clock.pauseTimerFor(2)('post_check')
    now = 1_510
    resumeSecond()
    now = 1_560

    expect(clock.elapsedMs()).toBe(250)
    expect(clock.pausedMs()).toBe(310)
    expect(events).toEqual([
      { kind: 'pause', step: 1, reason: 'approval' },
      { kind: 'resume', step: 1, reason: 'approval', pausedMs: 250 },
      { kind: 'pause', step: 2, reason: 'post_check' },
      { kind: 'resume', step: 2, reason: 'post_check', pausedMs: 60 }
    ])
  })

  it('user starts overlapping pauses when multiple pause handles are active, then callbacks fire only on outermost boundaries', () => {
    let now = 500
    const onPause = vi.fn<(step: number, reason: string) => void>()
    const onResume = vi.fn<(step: number, reason: string, pausedMs: number) => void>()
    const clock = createTurnClock({ nowMs: () => now, onPause, onResume })

    now = 550
    const pauseStep1 = clock.pauseTimerFor(1)
    const resumeOuter = pauseStep1('approval')
    now = 700
    const resumeInner = pauseStep1('nested_wait')

    expect(onPause).toHaveBeenCalledTimes(1)
    expect(onPause).toHaveBeenCalledWith(1, 'approval')

    now = 900
    resumeInner()
    expect(onResume).not.toHaveBeenCalled()
    expect(clock.elapsedMs()).toBe(50)
    expect(clock.pausedMs()).toBe(350)

    now = 1_050
    resumeOuter()
    expect(onResume).toHaveBeenCalledTimes(1)
    expect(onResume).toHaveBeenCalledWith(1, 'approval', 500)
    expect(clock.elapsedMs()).toBe(50)
    expect(clock.pausedMs()).toBe(500)

    now = 1_125
    expect(clock.elapsedMs()).toBe(125)
    expect(clock.pausedMs()).toBe(500)
  })

  it('user calls a resume closure repeatedly when another pause is still active, then duplicate resumes are idempotent', () => {
    let now = 100
    const onResume = vi.fn<(step: number, reason: string, pausedMs: number) => void>()
    const clock = createTurnClock({ nowMs: () => now, onResume })

    now = 140
    const pauseTimer = clock.pauseTimerFor(1)
    const resumeFirst = pauseTimer('approval')
    const resumeSecond = pauseTimer('approval')

    now = 240
    resumeFirst()
    resumeFirst()
    resumeFirst()
    expect(onResume).not.toHaveBeenCalled()
    expect(clock.elapsedMs()).toBe(40)
    expect(clock.pausedMs()).toBe(100)

    now = 340
    resumeSecond()
    resumeSecond()
    expect(onResume).toHaveBeenCalledTimes(1)
    expect(onResume).toHaveBeenCalledWith(1, 'approval', 200)
    expect(clock.elapsedMs()).toBe(40)
    expect(clock.pausedMs()).toBe(200)
  })

  it('user creates a turn clock with default hooks when fake timers advance, then performance.now drives elapsed and paused calculations', () => {
    vi.useFakeTimers()
    try {
      const clock = createTurnClock()
      vi.advanceTimersByTime(80)
      const resume = clock.pauseTimerFor(1)('approval')
      vi.advanceTimersByTime(120)
      expect(clock.elapsedMs()).toBe(80)
      expect(clock.pausedMs()).toBe(120)
      resume()
      vi.advanceTimersByTime(45)
      expect(clock.elapsedMs()).toBe(125)
      expect(clock.pausedMs()).toBe(120)
    } finally {
      vi.useRealTimers()
    }
  })
})
