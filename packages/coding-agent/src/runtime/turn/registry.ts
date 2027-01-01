import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'
import type { ActiveTurn } from './active-turn'

interface TrackedTurn {
  readonly key: string
  readonly turn: ActiveTurn
  execution: Promise<void>
  provider: ChatProvider | undefined
  telemetry: TelemetryContext | undefined
}

function getTurnKey(ownerId: string, requestId: string): string {
  return `${ownerId.length}:${ownerId}${requestId}`
}

/** Coordinates active and draining turns with atomic session exclusivity and unified cancellation. */
class TurnRegistry {
  private readonly currentTurns = new Map<string, TrackedTurn>()
  private readonly inFlightTurns = new Set<TrackedTurn>()

  register(
    turn: ActiveTurn,
    launch: (entry: TrackedTurn, previous: Promise<void>[]) => Promise<void>
  ): TrackedTurn {
    const key = getTurnKey(turn.ownerId, turn.requestId)
    for (const existing of this.currentTurns.values()) {
      if (existing.turn.sessionId === turn.sessionId && existing.key !== key) {
        throw new Error(
          'Session already has an active request. Wait for it to settle before sending.'
        )
      }
    }

    const previousEntries = [...this.inFlightTurns].filter((entry) => entry.key === key)
    const previous = previousEntries.map((entry) => entry.execution)
    for (const entry of previousEntries) {
      entry.turn.cancel()
    }

    const entry: TrackedTurn = {
      key,
      turn,
      execution: Promise.resolve(),
      provider: undefined,
      telemetry: undefined
    }
    this.currentTurns.set(key, entry)
    let execution: Promise<void>
    try {
      execution = launch(entry, previous)
    } catch (error) {
      if (this.currentTurns.get(key) === entry) {
        this.currentTurns.delete(key)
      }
      throw error
    }
    entry.execution = execution
    this.inFlightTurns.add(entry)
    void execution.then(
      () => {
        this.inFlightTurns.delete(entry)
      },
      (error) => {
        this.inFlightTurns.delete(entry)
        console.error('Failed to settle chat turn', error)
      }
    )
    return entry
  }

  release(entry: TrackedTurn): void {
    entry.provider = undefined
    entry.telemetry = undefined
    if (this.currentTurns.get(entry.key) === entry) {
      this.currentTurns.delete(entry.key)
    }
  }

  getCurrent(ownerId: string, requestId: string): ActiveTurn | undefined {
    return this.currentTurns.get(getTurnKey(ownerId, requestId))?.turn
  }

  isSessionExecuting(sessionId: string): boolean {
    return this.findCurrentBySession(sessionId) !== undefined
  }

  hasActiveTurns(): boolean {
    return this.currentTurns.size > 0
  }

  getActiveTurnProvider(sessionId: string): ChatProvider | undefined {
    return this.findCurrentBySession(sessionId)?.provider
  }

  getActiveTurnTelemetry(sessionId: string): TelemetryContext | undefined {
    return this.findCurrentBySession(sessionId)?.telemetry
  }

  async abortTurn(ownerId: string, requestId: string): Promise<void> {
    const key = getTurnKey(ownerId, requestId)
    const matching = [...this.inFlightTurns].filter((entry) => entry.key === key)
    for (const entry of matching) {
      entry.turn.cancel()
    }
    await Promise.all(matching.map((entry) => entry.execution))
  }

  abortAllTurns(ownerId: string): void {
    for (const entry of this.inFlightTurns) {
      if (entry.turn.ownerId === ownerId) {
        entry.turn.cancel()
      }
    }
  }

  cancelAll(): void {
    for (const entry of this.inFlightTurns) {
      entry.turn.cancel()
    }
  }

  inFlightExecutions(): Promise<void>[] {
    return [...this.inFlightTurns].map((entry) => entry.execution)
  }

  disablePersistenceForInFlight(): void {
    for (const entry of this.inFlightTurns) {
      entry.turn.canPersist = false
    }
  }

  private findCurrentBySession(sessionId: string): TrackedTurn | undefined {
    for (const entry of this.currentTurns.values()) {
      if (entry.turn.sessionId === sessionId) {
        return entry
      }
    }
    return undefined
  }
}

export type { TrackedTurn }
export { TurnRegistry }
