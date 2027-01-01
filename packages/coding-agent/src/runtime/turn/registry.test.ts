import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider, ProviderStreamPart } from '@mico/ai-providers'
import type { TurnStreamEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_ASSISTANT_TEXT_CHARS } from '../../session/presentation/display'
import { ActiveTurn } from './active-turn'
import { type TrackedTurn, TurnRegistry } from './registry'

function createTurn(
  ownerId: string,
  requestId: string,
  sessionId: string,
  events: TurnStreamEvent[] = []
): ActiveTurn {
  return new ActiveTurn(
    ownerId,
    requestId,
    sessionId,
    (event) => {
      events.push(event)
    },
    DEFAULT_MAX_ASSISTANT_TEXT_CHARS
  )
}

function createTestProvider(): ChatProvider {
  return {
    stream: async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        yield* []
      }
    }),
    getModelCapabilities: async () => null
  }
}

function createTestTelemetry(traceId: string): TelemetryContext {
  return { traceId, sink: {} }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TurnRegistry', () => {
  it('user starts a second request when a session is active, then conflict throws while other sessions run', async () => {
    const registry = new TurnRegistry()
    const deferred1 = Promise.withResolvers<void>()
    const deferred2 = Promise.withResolvers<void>()
    const deferredPrefixA = Promise.withResolvers<void>()
    const deferredPrefixB = Promise.withResolvers<void>()

    const turn1 = createTurn('owner-1', 'request-1', 'session-1')
    const entry1 = registry.register(turn1, () => deferred1.promise)

    expect(registry.hasActiveTurns()).toBe(true)
    expect(registry.isSessionExecuting('session-1')).toBe(true)
    expect(registry.isSessionExecuting('session-2')).toBe(false)
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn1)

    const duplicateSameOwner = createTurn('owner-1', 'request-2', 'session-1')
    const launchSameOwner = vi.fn<() => Promise<void>>(() => Promise.resolve())
    expect(() => registry.register(duplicateSameOwner, launchSameOwner)).toThrow(
      'Session already has an active request. Wait for it to settle before sending.'
    )
    expect(launchSameOwner).not.toHaveBeenCalled()

    const duplicateOtherOwner = createTurn('owner-2', 'request-1', 'session-1')
    const launchOtherOwner = vi.fn<() => Promise<void>>(() => Promise.resolve())
    expect(() => registry.register(duplicateOtherOwner, launchOtherOwner)).toThrow(
      'Session already has an active request. Wait for it to settle before sending.'
    )
    expect(launchOtherOwner).not.toHaveBeenCalled()
    expect(turn1.controller.signal.aborted).toBe(false)

    const turn2 = createTurn('owner-1', 'request-2', 'session-2')
    const entry2 = registry.register(turn2, () => deferred2.promise)
    expect(registry.isSessionExecuting('session-2')).toBe(true)
    expect(registry.getCurrent('owner-1', 'request-2')).toBe(turn2)

    // Length-prefixed keys prevent ('a', 'bc') and ('ab', 'c') from colliding.
    const prefixTurnA = createTurn('a', 'bc', 'session-3')
    const prefixTurnB = createTurn('ab', 'c', 'session-4')
    const prefixEntryA = registry.register(prefixTurnA, () => deferredPrefixA.promise)
    const prefixEntryB = registry.register(prefixTurnB, () => deferredPrefixB.promise)
    expect(registry.getCurrent('a', 'bc')).toBe(prefixTurnA)
    expect(registry.getCurrent('ab', 'c')).toBe(prefixTurnB)
    expect(prefixTurnA.controller.signal.aborted).toBe(false)

    registry.release(entry1)
    registry.release(entry2)
    registry.release(prefixEntryA)
    registry.release(prefixEntryB)
    deferred1.resolve()
    deferred2.resolve()
    deferredPrefixA.resolve()
    deferredPrefixB.resolve()
    await flushMicrotasks()

    expect(registry.hasActiveTurns()).toBe(false)
    expect(registry.inFlightExecutions()).toEqual([])
  })

  it('user restarts a request onto a busy session when checking conflicts, then the original turn stays active', async () => {
    const registry = new TurnRegistry()
    const deferred1 = Promise.withResolvers<void>()
    const deferred2 = Promise.withResolvers<void>()
    const events1: TurnStreamEvent[] = []
    const events2: TurnStreamEvent[] = []

    const turn1 = createTurn('owner-1', 'request-1', 'session-1', events1)
    const turn2 = createTurn('owner-1', 'request-2', 'session-2', events2)
    const entry1 = registry.register(turn1, () => deferred1.promise)
    const entry2 = registry.register(turn2, () => deferred2.promise)

    const conflictingRestart = createTurn('owner-1', 'request-1', 'session-2')
    const launch = vi.fn<() => Promise<void>>(() => Promise.resolve())
    expect(() => registry.register(conflictingRestart, launch)).toThrow(
      'Session already has an active request. Wait for it to settle before sending.'
    )

    expect(launch).not.toHaveBeenCalled()
    expect(turn1.controller.signal.aborted).toBe(false)
    expect(turn2.controller.signal.aborted).toBe(false)
    expect(events1).toEqual([])
    expect(events2).toEqual([])
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn1)
    expect(registry.getCurrent('owner-1', 'request-2')).toBe(turn2)
    expect(registry.inFlightExecutions()).toEqual([entry1.execution, entry2.execution])

    registry.release(entry1)
    registry.release(entry2)
    deferred1.resolve()
    deferred2.resolve()
    await flushMicrotasks()
  })

  it('user restarts a request rapidly when prior turns drain, then previous promises chain and old release stays safe', async () => {
    const registry = new TurnRegistry()
    const deferred1 = Promise.withResolvers<void>()
    const deferred2 = Promise.withResolvers<void>()
    const deferred3 = Promise.withResolvers<void>()
    const receivedPrevious: Promise<void>[][] = []

    const turn1 = createTurn('owner-1', 'request-1', 'session-1')
    const entry1 = registry.register(turn1, (_entry, previous) => {
      receivedPrevious.push(previous)
      return deferred1.promise
    })
    entry1.provider = createTestProvider()
    entry1.telemetry = createTestTelemetry('trace-1')

    const turn2 = createTurn('owner-1', 'request-1', 'session-1')
    const entry2 = registry.register(turn2, (_entry, previous) => {
      receivedPrevious.push(previous)
      return deferred2.promise
    })
    expect(turn1.controller.signal.aborted).toBe(true)
    expect(turn2.controller.signal.aborted).toBe(false)
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn2)

    const turn3 = createTurn('owner-1', 'request-1', 'session-1')
    const entry3 = registry.register(turn3, (_entry, previous) => {
      receivedPrevious.push(previous)
      return deferred3.promise
    })
    const provider3 = createTestProvider()
    const telemetry3 = createTestTelemetry('trace-3')
    entry3.provider = provider3
    entry3.telemetry = telemetry3

    expect(turn2.controller.signal.aborted).toBe(true)
    expect(turn3.controller.signal.aborted).toBe(false)
    expect(receivedPrevious).toEqual([[], [entry1.execution], [entry1.execution, entry2.execution]])
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn3)
    expect(registry.inFlightExecutions()).toEqual([
      entry1.execution,
      entry2.execution,
      entry3.execution
    ])

    // Releasing superseded entries clears only their own metadata and leaves entry3 intact.
    registry.release(entry1)
    expect(entry1.provider).toBeUndefined()
    expect(entry1.telemetry).toBeUndefined()
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn3)
    expect(registry.isSessionExecuting('session-1')).toBe(true)
    expect(registry.getActiveTurnProvider('session-1')).toBe(provider3)
    expect(registry.getActiveTurnTelemetry('session-1')).toBe(telemetry3)

    deferred1.resolve()
    await flushMicrotasks()
    expect(registry.inFlightExecutions()).toEqual([entry2.execution, entry3.execution])

    registry.release(entry2)
    deferred2.resolve()
    await flushMicrotasks()
    expect(registry.getCurrent('owner-1', 'request-1')).toBe(turn3)
    expect(registry.inFlightExecutions()).toEqual([entry3.execution])

    registry.release(entry3)
    deferred3.resolve()
    await flushMicrotasks()
    expect(registry.getCurrent('owner-1', 'request-1')).toBeUndefined()
    expect(registry.isSessionExecuting('session-1')).toBe(false)
    expect(registry.hasActiveTurns()).toBe(false)
    expect(registry.inFlightExecutions()).toEqual([])
  })

  it('user reads session provider and telemetry when turns attach metadata, then release clears both values', async () => {
    const registry = new TurnRegistry()
    const deferred1 = Promise.withResolvers<void>()
    const deferred2 = Promise.withResolvers<void>()

    const entry1 = registry.register(
      createTurn('owner-1', 'request-1', 'session-1'),
      () => deferred1.promise
    )
    const entry2 = registry.register(
      createTurn('owner-1', 'request-2', 'session-2'),
      () => deferred2.promise
    )

    expect(registry.getActiveTurnProvider('session-1')).toBeUndefined()
    expect(registry.getActiveTurnTelemetry('session-1')).toBeUndefined()
    expect(registry.getActiveTurnProvider('session-missing')).toBeUndefined()
    expect(registry.getActiveTurnTelemetry('session-missing')).toBeUndefined()

    const provider1 = createTestProvider()
    const telemetry1 = createTestTelemetry('trace-session-1')
    const provider2 = createTestProvider()
    const telemetry2 = createTestTelemetry('trace-session-2')

    entry1.provider = provider1
    entry1.telemetry = telemetry1
    entry2.provider = provider2
    entry2.telemetry = telemetry2

    expect(registry.getActiveTurnProvider('session-1')).toBe(provider1)
    expect(registry.getActiveTurnTelemetry('session-1')).toBe(telemetry1)
    expect(registry.getActiveTurnProvider('session-2')).toBe(provider2)
    expect(registry.getActiveTurnTelemetry('session-2')).toBe(telemetry2)

    registry.release(entry1)
    expect(entry1.provider).toBeUndefined()
    expect(entry1.telemetry).toBeUndefined()
    expect(registry.getActiveTurnProvider('session-1')).toBeUndefined()
    expect(registry.getActiveTurnTelemetry('session-1')).toBeUndefined()
    expect(registry.isSessionExecuting('session-1')).toBe(false)
    expect(registry.getActiveTurnProvider('session-2')).toBe(provider2)
    expect(registry.getActiveTurnTelemetry('session-2')).toBe(telemetry2)
    expect(registry.hasActiveTurns()).toBe(true)

    registry.release(entry2)
    deferred1.resolve()
    deferred2.resolve()
    await flushMicrotasks()
  })

  it('user aborts a request when superseded and current runs are in flight, then both cancel and settle', async () => {
    const registry = new TurnRegistry()
    const deferredSuperseded = Promise.withResolvers<void>()
    const deferredCurrent = Promise.withResolvers<void>()
    const deferredUnrelated = Promise.withResolvers<void>()

    const supersededTurn = createTurn('owner-1', 'request-1', 'session-1')
    registry.register(supersededTurn, () => deferredSuperseded.promise)

    const currentTurn = createTurn('owner-1', 'request-1', 'session-1')
    registry.register(currentTurn, () => deferredCurrent.promise)

    const unrelatedTurn = createTurn('owner-1', 'request-2', 'session-2')
    const unrelatedEntry = registry.register(unrelatedTurn, () => deferredUnrelated.promise)

    const supersededCancelSpy = vi.spyOn(supersededTurn, 'cancel')

    let abortSettled = false
    const abortPromise = registry.abortTurn('owner-1', 'request-1').then(() => {
      abortSettled = true
    })

    expect(supersededCancelSpy).toHaveBeenCalledTimes(1)
    expect(currentTurn.controller.signal.aborted).toBe(true)
    expect(unrelatedTurn.controller.signal.aborted).toBe(false)

    // Resolving only the latest execution must not settle abortTurn while the superseded execution drains.
    deferredCurrent.resolve()
    await flushMicrotasks()
    expect(abortSettled).toBe(false)

    deferredSuperseded.resolve()
    await abortPromise
    expect(abortSettled).toBe(true)
    expect(registry.inFlightExecutions()).toEqual([unrelatedEntry.execution])

    await expect(registry.abortTurn('owner-1', 'missing-request')).resolves.toBeUndefined()

    registry.release(unrelatedEntry)
    deferredUnrelated.resolve()
    await flushMicrotasks()
  })

  it('user aborts all turns for an owner when superseded turns remain in flight, then only that owner cancels', async () => {
    const registry = new TurnRegistry()
    const deferredSuperseded = Promise.withResolvers<void>()
    const deferredCurrent = Promise.withResolvers<void>()
    const deferredDraining = Promise.withResolvers<void>()
    const deferredOtherOwner = Promise.withResolvers<void>()

    const supersededTurn = createTurn('owner-1', 'request-1', 'session-1')
    registry.register(supersededTurn, () => deferredSuperseded.promise)

    const currentTurn = createTurn('owner-1', 'request-1', 'session-1')
    const currentEntry = registry.register(currentTurn, () => deferredCurrent.promise)

    // Released from currentTurns while still executing in inFlightTurns.
    const drainingTurn = createTurn('owner-1', 'request-2', 'session-2')
    const drainingEntry = registry.register(drainingTurn, () => deferredDraining.promise)
    registry.release(drainingEntry)

    const otherOwnerTurn = createTurn('owner-2', 'request-1', 'session-3')
    const otherOwnerEntry = registry.register(otherOwnerTurn, () => deferredOtherOwner.promise)

    const supersededCancelSpy = vi.spyOn(supersededTurn, 'cancel')

    registry.abortAllTurns('owner-1')

    expect(supersededCancelSpy).toHaveBeenCalledTimes(1)
    expect(currentTurn.controller.signal.aborted).toBe(true)
    expect(drainingTurn.controller.signal.aborted).toBe(true)
    expect(otherOwnerTurn.controller.signal.aborted).toBe(false)

    registry.release(currentEntry)
    registry.release(otherOwnerEntry)
    deferredSuperseded.resolve()
    deferredCurrent.resolve()
    deferredDraining.resolve()
    deferredOtherOwner.resolve()
    await flushMicrotasks()
  })

  it('user shuts down when current and superseded turns are in flight, then persistence stops and all turns cancel', async () => {
    const registry = new TurnRegistry()
    const deferredSuperseded = Promise.withResolvers<void>()
    const deferredCurrent = Promise.withResolvers<void>()
    const deferredDraining = Promise.withResolvers<void>()

    const supersededTurn = createTurn('owner-1', 'request-1', 'session-1')
    registry.register(supersededTurn, () => deferredSuperseded.promise)

    const currentTurn = createTurn('owner-1', 'request-1', 'session-1')
    const currentEntry = registry.register(currentTurn, () => deferredCurrent.promise)

    const drainingTurn = createTurn('owner-2', 'request-2', 'session-2')
    const drainingEntry = registry.register(drainingTurn, () => deferredDraining.promise)
    registry.release(drainingEntry)

    expect(supersededTurn.canPersist).toBe(true)
    expect(currentTurn.canPersist).toBe(true)
    expect(drainingTurn.canPersist).toBe(true)

    registry.disablePersistenceForInFlight()

    expect(supersededTurn.canPersist).toBe(false)
    expect(currentTurn.canPersist).toBe(false)
    expect(drainingTurn.canPersist).toBe(false)

    const supersededCancelSpy = vi.spyOn(supersededTurn, 'cancel')
    registry.cancelAll()

    expect(supersededCancelSpy).toHaveBeenCalledTimes(1)
    expect(currentTurn.controller.signal.aborted).toBe(true)
    expect(drainingTurn.controller.signal.aborted).toBe(true)

    registry.release(currentEntry)
    deferredSuperseded.resolve()
    deferredCurrent.resolve()
    deferredDraining.resolve()
    await flushMicrotasks()
  })

  it('user hits a settlement rejection when a turn finishes, then tracking clears and logs the error', async () => {
    const registry = new TurnRegistry()
    const deferred = Promise.withResolvers<void>()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let capturedEntry: TrackedTurn | undefined

    const entry = registry.register(
      createTurn('owner-1', 'request-1', 'session-1'),
      (registered) => {
        capturedEntry = registered
        return deferred.promise
      }
    )

    expect(capturedEntry).toBe(entry)
    expect(registry.inFlightExecutions()).toEqual([entry.execution])

    const settlementError = new Error('settlement boom')
    deferred.reject(settlementError)
    await flushMicrotasks()

    expect(registry.inFlightExecutions()).toEqual([])
    expect(errorSpy).toHaveBeenCalledWith('Failed to settle chat turn', settlementError)

    registry.release(entry)
    expect(registry.hasActiveTurns()).toBe(false)
  })

  it('user restarts a request onto a free session when the prior turn drains, then the old session accepts new requests', async () => {
    const registry = new TurnRegistry()
    const deferred1 = Promise.withResolvers<void>()
    const deferred2 = Promise.withResolvers<void>()
    const deferred3 = Promise.withResolvers<void>()

    const turn1 = createTurn('owner-1', 'request-1', 'session-1')
    registry.register(turn1, () => deferred1.promise)

    const turn2 = createTurn('owner-1', 'request-1', 'session-2')
    const entry2 = registry.register(turn2, () => deferred2.promise)

    expect(turn1.controller.signal.aborted).toBe(true)
    expect(registry.isSessionExecuting('session-1')).toBe(false)
    expect(registry.isSessionExecuting('session-2')).toBe(true)

    const turn3 = createTurn('owner-1', 'request-2', 'session-1')
    const entry3 = registry.register(turn3, () => deferred3.promise)
    expect(registry.isSessionExecuting('session-1')).toBe(true)
    expect(registry.getCurrent('owner-1', 'request-2')).toBe(turn3)

    registry.release(entry2)
    registry.release(entry3)
    deferred1.resolve()
    deferred2.resolve()
    deferred3.resolve()
    await flushMicrotasks()
  })

  it('user encounters a synchronous launch failure when registering a turn, then current turn state stays clean', () => {
    const registry = new TurnRegistry()
    const turn = createTurn('owner-1', 'request-1', 'session-1')

    expect(() =>
      registry.register(turn, () => {
        throw new Error('sync launch error')
      })
    ).toThrow('sync launch error')

    expect(registry.hasActiveTurns()).toBe(false)
    expect(registry.isSessionExecuting('session-1')).toBe(false)
    expect(registry.getCurrent('owner-1', 'request-1')).toBeUndefined()
    expect(registry.inFlightExecutions()).toEqual([])
  })
})
