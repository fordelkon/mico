import type { ContextMeasurement } from '@mico/protocol'
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearSessionContextMeasurement,
  getSessionContextMeasurement,
  resetContextMeasurementStoreForTests,
  setSessionContextMeasurement,
  useSessionContextMeasurement
} from './context-measurement-store'

afterEach(() => {
  resetContextMeasurementStoreForTests()
})

describe('context-measurement-store', () => {
  it('user receives context measurements when multiple sessions exist, then only the matching session updates', () => {
    let sessionARenders = 0
    let sessionBRenders = 0

    const hookA = renderHook(() => {
      sessionARenders += 1
      return useSessionContextMeasurement('session-a')
    })
    const hookB = renderHook(() => {
      sessionBRenders += 1
      return useSessionContextMeasurement('session-b')
    })

    const m1: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 120,
      contextWindow: 128_000
    }

    act(() => {
      setSessionContextMeasurement('session-a', m1)
    })

    expect(hookA.result.current).toEqual(m1)
    expect(sessionARenders).toBe(2)
    expect(hookB.result.current).toBeUndefined()
    expect(sessionBRenders).toBe(1)

    // Identical measurement value does not trigger a redundant rerender.
    act(() => {
      setSessionContextMeasurement('session-a', { ...m1 })
    })
    expect(sessionARenders).toBe(2)

    act(() => {
      clearSessionContextMeasurement('session-a')
    })
    expect(getSessionContextMeasurement('session-a')).toBeUndefined()
    expect(hookA.result.current).toBeUndefined()
    expect(sessionARenders).toBe(3)
    expect(sessionBRenders).toBe(1)
  })
})
