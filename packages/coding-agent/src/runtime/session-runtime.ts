import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  createUsageCalibrationState,
  type UsageCalibrationState
} from '../context/context-estimator'
import type { TurnObservations } from '../context/observations'
import type { ActiveContextFold } from '../context/provider-input'
import type { HotCacheCompactionContext } from '../context/compaction/summarizer'
import { ReplayAnchors } from '../context/replay-anchors'
import { ActiveToolController } from '../tools/active-tools'
import { SubagentWorkerStore } from '../agents/task'
import { SessionApprovalRules } from '../governance/policy'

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

interface PlanFenceRuntimeState {
  replanCount: number
  driftBlockedSinceRecord: boolean
  knownSelfModifiedHashes: Map<string, string>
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
  /** Lethal Trifecta leg 1: monotonic session flag — preserved across compaction summaries. */
  privateDataRead: boolean
  /** Lethal Trifecta leg 2: monotonic session flag — preserved across compaction summaries. */
  untrustedExternalIngested: boolean
  /** Whether durable session_taint has been hydrated from persistence into this runtime state. */
  taintHydrated: boolean
  /** Session-scoped allow_session_rule store (cleared only on session deletion). */
  sessionRules: SessionApprovalRules
  /** Session-scoped resumable DelegateTask worker LRU store (cleared on compaction/reset). */
  subagentWorkers: SubagentWorkerStore
  /** PlanFence v3 single-replan cap and self-edit SHA-256 registry. */
  planFence: PlanFenceRuntimeState
  /** Number of workspace-mutating steps since the last successful verification check. */
  stepsSinceLastVerify: number
  /** Consecutive turns terminated by StepLimitError for cross-turn convergence warnings. */
  consecutiveStepLimitTurns: number
  /** Session-scoped deduplication keys for lazily loaded subdirectory AGENTS.md / DESIGN.md. */
  loadedScopedGuidanceKeys: Set<string>
  /** Latched tail-insertion guidance messages preserved across steps/turns until reset or compaction. */
  latchedScopedGuidance: LatchedScopedGuidance[]
  /** Session-scoped deduplication paths for path-bound pre-edit project memory reminders. */
  surfacedMemoryHintPaths: Set<string>
  /** Cache-safe active-tool filter, custom predicate, and MCP annotation phase gate. */
  activeTools: ActiveToolController
  anchors: ReplayAnchors
  hotCacheContext?: HotCacheCompactionContext
}

function createPlanFenceState(): PlanFenceRuntimeState {
  return {
    replanCount: 0,
    driftBlockedSinceRecord: false,
    knownSelfModifiedHashes: new Map()
  }
}

function createSessionTurnState(): SessionTurnState {
  return {
    modelStepCount: 0,
    workspaceGeneration: 0,
    usageCalibration: createUsageCalibrationState(),
    activeFolds: [],
    privateDataRead: false,
    untrustedExternalIngested: false,
    taintHydrated: false,
    sessionRules: new SessionApprovalRules(),
    subagentWorkers: new SubagentWorkerStore(),
    planFence: createPlanFenceState(),
    stepsSinceLastVerify: 0,
    consecutiveStepLimitTurns: 0,
    loadedScopedGuidanceKeys: new Set(),
    latchedScopedGuidance: [],
    surfacedMemoryHintPaths: new Set(),
    activeTools: new ActiveToolController(),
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
  // Keep Lethal Trifecta taint flags (`privateDataRead`, `untrustedExternalIngested`) strictly
  // monotonic across compaction checkpoints (arXiv:2611.32194) because the compacted summary
  // still carries prior private reads and untrusted external content; only `delete()` clears them.
  state.planFence = createPlanFenceState()
  state.stepsSinceLastVerify = 0
  // Clear scoped guidance tracking on reset/compaction so subdirectories touched after a
  // checkpoint can lazily re-inject their local instructions into the fresh context window.
  state.loadedScopedGuidanceKeys.clear()
  state.latchedScopedGuidance.length = 0
  state.subagentWorkers.clear()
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

  /**
   * Clears workspace-derived observations, scoped guidance, and folds while advancing
   * `workspaceGeneration` (used on branch/rewind so extensions refresh snapshots).
   */
  invalidateWorkspaceState(sessionId: string): void {
    const state = this.forTurn(sessionId)
    resetSessionTurnState(state)
  }

  /**
   * Resets all session runtime state for a fresh session while preserving a strictly
   * higher `workspaceGeneration` when the caller reuses the same fixed session ID.
   */
  resetForNewSession(sessionId: string): void {
    const existing = this.states.get(sessionId)
    const nextGeneration = (existing?.workspaceGeneration ?? 0) + 1
    if (existing) {
      existing.sessionRules.clear()
      existing.activeTools.reset()
      resetSessionTurnState(existing)
      existing.privateDataRead = false
      existing.untrustedExternalIngested = false
      existing.taintHydrated = false
      existing.consecutiveStepLimitTurns = 0
      existing.surfacedMemoryHintPaths.clear()
      existing.usageCalibration = createUsageCalibrationState()
      existing.workspaceGeneration = nextGeneration
      return
    }
    const fresh = this.forTurn(sessionId)
    fresh.workspaceGeneration = nextGeneration
  }

  delete(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state) {
      state.sessionRules.clear()
      state.activeTools.reset()
      resetSessionTurnState(state)
    }
    this.states.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of this.states.keys()) this.delete(sessionId)
  }
}

export {
  createSessionTurnState,
  type LatchedScopedGuidance,
  type PlanFenceRuntimeState,
  type SessionResetDetails,
  type SessionTurnState
}
