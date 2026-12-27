import type { ContextMeasurement } from '@mico/protocol'
import * as React from 'react'

const measurementsBySession = new Map<string, ContextMeasurement>()
const listenersBySession = new Map<string, Set<() => void>>()

function areContextMeasurementsEqual(
  left: ContextMeasurement | undefined,
  right: ContextMeasurement | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.policyId === right.policyId &&
    left.modelEntryId === right.modelEntryId &&
    left.estimatedInputTokens === right.estimatedInputTokens &&
    left.contextWindow === right.contextWindow &&
    left.applicationInputBudgetTokens === right.applicationInputBudgetTokens &&
    left.shortenedToolResults === right.shortenedToolResults
  )
}

function emitSessionMeasurement(sessionId: string): void {
  const listeners = listenersBySession.get(sessionId)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

/** Stores or clears the latest approximate context measurement for a single session. */
function setSessionContextMeasurement(
  sessionId: string,
  measurement: ContextMeasurement | null
): void {
  if (!sessionId) return
  if (measurement === null) {
    clearSessionContextMeasurement(sessionId)
    return
  }
  const previous = measurementsBySession.get(sessionId)
  if (areContextMeasurementsEqual(previous, measurement)) return
  measurementsBySession.set(sessionId, measurement)
  emitSessionMeasurement(sessionId)
}

/** Removes the cached context measurement for `sessionId` and notifies only its subscribers. */
function clearSessionContextMeasurement(sessionId: string): void {
  if (!sessionId) return
  if (measurementsBySession.delete(sessionId)) {
    emitSessionMeasurement(sessionId)
  }
}

function getSessionContextMeasurement(
  sessionId: string | null | undefined
): ContextMeasurement | undefined {
  if (!sessionId) return undefined
  return measurementsBySession.get(sessionId)
}

function subscribeSessionContextMeasurement(
  sessionId: string | null | undefined,
  listener: () => void
): () => void {
  if (!sessionId) return () => undefined
  let listeners = listenersBySession.get(sessionId)
  if (!listeners) {
    listeners = new Set()
    listenersBySession.set(sessionId, listeners)
  }
  listeners.add(listener)

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = listenersBySession.get(sessionId)
    if (current) {
      current.delete(listener)
      if (current.size === 0) {
        listenersBySession.delete(sessionId)
      }
    }
  }
}

function useSessionContextMeasurement(
  sessionId: string | null | undefined
): ContextMeasurement | undefined {
  const subscribe = React.useCallback(
    (listener: () => void) => subscribeSessionContextMeasurement(sessionId, listener),
    [sessionId]
  )
  const getSnapshot = React.useCallback(() => getSessionContextMeasurement(sessionId), [sessionId])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Test-only seam to isolate context measurement state across Vitest cases without `vi.mock`. */
function resetContextMeasurementStoreForTests(): void {
  const affectedIds = new Set<string>([
    ...measurementsBySession.keys(),
    ...listenersBySession.keys()
  ])
  measurementsBySession.clear()
  for (const sessionId of affectedIds) {
    emitSessionMeasurement(sessionId)
  }
}

export {
  clearSessionContextMeasurement,
  getSessionContextMeasurement,
  resetContextMeasurementStoreForTests,
  setSessionContextMeasurement,
  subscribeSessionContextMeasurement,
  useSessionContextMeasurement
}
