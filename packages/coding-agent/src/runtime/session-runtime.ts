import type { TurnObservations } from '../context/observations'
import type { HotCacheCompactionContext } from '../context/compaction/summarizer'
import { ReplayAnchors } from '../context/replay-anchors'

interface SessionTurnState {
  observations?: TurnObservations
  lastStepAtMs?: number
  anchors: ReplayAnchors
  hotCacheContext?: HotCacheCompactionContext
}

function createSessionTurnState(): SessionTurnState {
  return { anchors: new ReplayAnchors() }
}

function resetSessionTurnState(state: SessionTurnState): void {
  state.observations?.clear()
  state.lastStepAtMs = undefined
  state.anchors = new ReplayAnchors()
  state.hotCacheContext = undefined
}

const MAX_SESSION_TURN_STATES = 256

export class SessionRuntime {
  private readonly states = new Map<string, SessionTurnState>()

  forTurn(sessionId: string): SessionTurnState {
    const state = this.states.get(sessionId) ?? createSessionTurnState()
    this.states.delete(sessionId)
    this.states.set(sessionId, state)
    if (this.states.size > MAX_SESSION_TURN_STATES) {
      const oldest = this.states.keys().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return state
  }

  getHotCacheContext(sessionId: string) {
    return this.states.get(sessionId)?.hotCacheContext
  }

  reset(sessionId: string): void {
    // A turn awaiting automatic compaction still holds this object.
    const state = this.states.get(sessionId)
    if (state) resetSessionTurnState(state)
  }

  delete(sessionId: string): void {
    this.reset(sessionId)
    this.states.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of this.states.keys()) this.delete(sessionId)
  }
}

export { createSessionTurnState, type SessionTurnState }
