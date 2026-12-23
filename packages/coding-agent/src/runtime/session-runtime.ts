import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  createUsageCalibrationState,
  type UsageCalibrationState
} from '../context/context-estimator'
import type { TurnObservations } from '../context/observations'
import type { ActiveContextFold } from '../context/provider-input'
import type { HotCacheCompactionContext } from '../context/compaction/summarizer'
import { ReplayAnchors } from '../context/replay-anchors'

/**
 * Tail-latched scoped guidance entry (`AGENTS.md` / `DESIGN.md`) pinned to the history
 * index where it first arrived so earlier KV-cache prefix bytes never mutate across steps.
 */
interface LatchedScopedGuidance {
  readonly insertAt: number
  readonly message: ChatProviderMessage
}

interface SessionResetDetails {
  readonly retainedHandles?: readonly string[]
  readonly checkpointEventId?: string
}

interface SessionTurnState {
  observations?: TurnObservations
  lastStepAtMs?: number
  /** Monotonic model-request step counter across turns for 2-turn hot-window observation aging. */
  modelStepCount: number
  /** Monotonic generation counter incremented on compaction/reset so extensions refresh snapshots. */
  workspaceGeneration: number
  /** Rolling EMA token-estimator calibration against real provider reported input tokens. */
  usageCalibration: UsageCalibrationState
  /** Last pre-call estimated input tokens (used to update `usageCalibration` on step settlement). */
  lastEstimatedInputTokens?: number
  /** Latest provider prompt-cache hit ratio (`cachedInputTokens / totalInput`, 0..1). */
  lastCacheHitRate?: number
  /** Latest provider-reported total input token watermark (`input + cached + cacheWrite`). */
  lastReportedInputTokens?: number
  /** Estimated tokens freed by observation sweeps/evictions since the last reported watermark. */
  lastReclaimedObservationTokens?: number
  /** Active model-initiated context fold overlays projected onto working view. */
  activeFolds: ActiveContextFold[]
  /** Lethal Trifecta leg 1: session read private workspace files or memory. */
  privateDataRead: boolean
  /** Lethal Trifecta leg 2: session ingested untrusted open-world external tool output. */
  untrustedExternalIngested: boolean
  /** Session-scoped deduplication keys for lazily loaded subdirectory AGENTS.md / DESIGN.md. */
  loadedScopedGuidanceKeys: Set<string>
  /** Latched tail-insertion guidance messages preserved across steps/turns until reset or compaction. */
  latchedScopedGuidance: LatchedScopedGuidance[]
  /** Session-scoped deduplication paths for path-bound pre-edit project memory reminders. */
  surfacedMemoryHintPaths: Set<string>
  anchors: ReplayAnchors
  hotCacheContext?: HotCacheCompactionContext
}

function createSessionTurnState(): SessionTurnState {
  return {
    modelStepCount: 0,
    workspaceGeneration: 0,
    usageCalibration: createUsageCalibrationState(),
    activeFolds: [],
    privateDataRead: false,
    untrustedExternalIngested: false,
    loadedScopedGuidanceKeys: new Set(),
    latchedScopedGuidance: [],
    surfacedMemoryHintPaths: new Set(),
    anchors: new ReplayAnchors()
  }
}

function resetSessionTurnState(state: SessionTurnState, details?: SessionResetDetails): void {
  // QwenPaw Scroll retention: preserve `<eviction-landmarks>` handles across compaction so
  // `ReadToolResult` can still recover critical archived evidence after a checkpoint replaces history.
  if (details?.retainedHandles && details.retainedHandles.length > 0 && state.observations) {
    state.observations.pruneRetaining(
      new Set(details.retainedHandles),
      undefined,
      details.checkpointEventId
    )
  } else {
    state.observations?.clear()
  }
  state.lastStepAtMs = undefined
  state.modelStepCount = 0
  state.workspaceGeneration += 1
  state.lastEstimatedInputTokens = undefined
  state.lastCacheHitRate = undefined
  state.lastReportedInputTokens = undefined
  state.lastReclaimedObservationTokens = undefined
  state.activeFolds.length = 0
  state.privateDataRead = false
  state.untrustedExternalIngested = false
  // Clear scoped guidance tracking on reset/compaction so subdirectories touched after a
  // checkpoint can lazily re-inject their local instructions into the fresh context window.
  state.loadedScopedGuidanceKeys.clear()
  state.latchedScopedGuidance.length = 0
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

  reset(sessionId: string, details?: SessionResetDetails): void {
    // A turn awaiting automatic compaction still holds this object.
    const state = this.states.get(sessionId)
    if (state) resetSessionTurnState(state, details)
  }

  delete(sessionId: string): void {
    this.reset(sessionId)
    this.states.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of this.states.keys()) this.delete(sessionId)
  }
}

export {
  createSessionTurnState,
  type LatchedScopedGuidance,
  type SessionResetDetails,
  type SessionTurnState
}
