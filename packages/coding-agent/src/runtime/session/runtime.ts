import type { ChatProviderMessage } from '@mico/ai-providers'
import type { HotCacheCompactionContext } from '../../context/compaction/summarizer'
import {
  createUsageCalibrationState,
  type UsageCalibrationState
} from '../../context/budget/calibration'
import type { TurnObservations } from '../../context/observations/projection-state'
import { SessionApprovalRules } from '../../governance/authorization/grants/session-rules'
import type { SessionSensitivityTier } from '../../ports/session-store'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import type { ActiveContextFold } from '../../context/pipeline/folding'
import { ReplayAnchors } from '../../context/replay-anchors'
import { ActiveToolController } from './active-tools'
import {
  clearSessionCodeModeState,
  createSessionCodeModeState,
  type SessionCodeModeState
} from './code-mode-state'
import {
  clearSessionSubagentState,
  createSessionSubagentState,
  drainSessionSubagents,
  type SessionSubagentState
} from './subagent-state'

/**
 * Tail-latched scoped guidance or runtime notice entry pinned to the history
 * index where it first arrived so earlier KV-cache prefix bytes never mutate across steps.
 */
interface LatchedScopedGuidance {
  readonly insertAt: number
  readonly message: ChatProviderMessage
  readonly label?: string
  readonly detail?: string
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

interface SessionContextState {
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
  anchors: ReplayAnchors
  hotCacheContext?: HotCacheCompactionContext
}

interface SessionSafetyState {
  /** Lethal Trifecta leg 1 (derived from `sensitivityTier !== 'none'`): preserved across compaction summaries. */
  readonly privateDataRead: boolean
  /** Lethal Trifecta leg 2: preserved across compaction summaries. */
  untrustedExternalIngested: boolean
  /** Scoped sensitivity tier (`none | workspace_source | sensitive_secret`). */
  sensitivityTier: SessionSensitivityTier
  /** Turn ID in which active taint was most recently latched. */
  taintedTurnId?: string
  /** Optional origin label for the most recent untrusted external ingestion. */
  untrustedOrigin?: string
  /** Last MVCC transaction watermark at which session taint was explicitly declassified. */
  declassifiedAtTx?: number
  /** Whether durable session_taint has been hydrated from persistence into this runtime state. */
  taintHydrated: boolean
  /** Session-scoped allow_session_rule store. */
  sessionRules: SessionApprovalRules
  /** PlanFence v3 single-replan cap and self-edit SHA-256 registry. */
  planFence: PlanFenceRuntimeState
}

interface SessionRuntimeState
  extends SessionContextState,
    SessionSafetyState,
    SessionCodeModeState,
    SessionSubagentState {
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
  /** Once a user denies a SaveSkill proposal in this session, suppress further extraction reminders. */
  skillExtractionDismissed: boolean
  /** Cache-safe active-tool filter, custom predicate, and MCP annotation phase gate. */
  activeTools: ActiveToolController
}

function createPlanFenceState(): PlanFenceRuntimeState {
  return {
    replanCount: 0,
    driftBlockedSinceRecord: false,
    knownSelfModifiedHashes: new Map()
  }
}

function createSessionRuntimeState(): SessionRuntimeState {
  const state: SessionRuntimeState = {
    ...createSessionCodeModeState(),
    ...createSessionSubagentState(() => state),
    modelStepCount: 0,
    workspaceGeneration: 0,
    usageCalibration: createUsageCalibrationState(),
    activeFolds: [],
    get privateDataRead(): boolean {
      return this.sensitivityTier !== 'none'
    },
    untrustedExternalIngested: false,
    sensitivityTier: 'none',
    taintHydrated: false,
    sessionRules: new SessionApprovalRules(),
    planFence: createPlanFenceState(),
    stepsSinceLastVerify: 0,
    consecutiveStepLimitTurns: 0,
    loadedScopedGuidanceKeys: new Set(),
    latchedScopedGuidance: [],
    surfacedMemoryHintPaths: new Set(),
    skillExtractionDismissed: false,
    activeTools: new ActiveToolController(),
    anchors: new ReplayAnchors()
  }
  return state
}

/**
 * Resets compacted working-context state while preserving ongoing-turn counters,
 * plan-fence state, anchors, and cache metrics when invoked mid-turn.
 */
function resetSharedCompactionContext(
  state: SessionRuntimeState,
  details?: SessionResetDetails
): void {
  // Keep the archived evidence referenced by the accepted checkpoint.
  if (details?.retainedHandles && details.retainedHandles.length > 0 && state.observations) {
    state.observations.pruneRetaining(
      new Set(details.retainedHandles),
      undefined,
      details.checkpointEventId
    )
  } else {
    state.observations?.clear()
  }
  state.activeFolds.length = 0
  // Clear scoped guidance tracking on reset/compaction so subdirectories touched after a
  // checkpoint can lazily re-inject their local instructions into the fresh context window.
  state.loadedScopedGuidanceKeys.clear()
  state.latchedScopedGuidance.length = 0
  state.workspaceGeneration += 1
  state.lastReportedInputTokens = undefined
  state.lastReclaimedObservationTokens = undefined
}

// Context resets keep taint, session permissions, Code Mode storage and active workers.
function resetContextState(state: SessionRuntimeState, details?: SessionResetDetails): void {
  resetSharedCompactionContext(state, details)
  state.lastStepAtMs = undefined
  state.modelStepCount = 0
  state.lastEstimatedInputTokens = undefined
  state.lastCacheHitRate = undefined
  state.planFence = createPlanFenceState()
  state.stepsSinceLastVerify = 0
  state.mutatedCodeModeCallIds.clear()
  state.anchors = new ReplayAnchors()
  state.hotCacheContext = undefined
}

function releaseConversation(state: SessionRuntimeState, reason: string): void {
  state.sessionRules.clear()
  state.activeTools.reset()
  clearSessionSubagentState(state, reason)
  clearSessionCodeModeState(state)
  resetContextState(state)
}

const MAX_SESSION_STATES = 256

export class SessionRuntime {
  private readonly states = new Map<string, SessionRuntimeState>()

  get(sessionId: string): SessionRuntimeState | undefined {
    return this.states.get(sessionId)
  }

  forTurn(sessionId: string): SessionRuntimeState {
    const state = this.states.get(sessionId) ?? createSessionRuntimeState()
    this.states.delete(sessionId)
    this.states.set(sessionId, state)
    if (this.states.size > MAX_SESSION_STATES) {
      let evictionCandidate: string | undefined
      for (const [id, candidateState] of this.states) {
        if ((candidateState.subagentCoordinator?.activeWorkerCount ?? 0) === 0) {
          evictionCandidate = id
          break
        }
      }
      evictionCandidate ??= this.states.keys().next().value
      if (evictionCandidate !== undefined) this.delete(evictionCandidate)
    }
    return state
  }

  getHotCacheContext(sessionId: string) {
    return this.states.get(sessionId)?.hotCacheContext
  }

  getSubagentCoordinator(sessionId: string): SubagentCoordinator | undefined {
    return this.states.get(sessionId)?.subagentCoordinator
  }

  async drainAllSubagents(reason = 'Session runtime drained.'): Promise<void> {
    await Promise.allSettled(
      Array.from(this.states.values(), (state) => drainSessionSubagents(state, reason))
    )
  }

  resetAfterCompaction(sessionId: string, details?: SessionResetDetails): void {
    // A turn awaiting automatic compaction still holds this object.
    const state = this.states.get(sessionId)
    if (state) resetContextState(state, details)
  }

  /**
   * Clears workspace-derived observations, scoped guidance, and folds while advancing
   * `workspaceGeneration` (used on branch/rewind so extensions refresh snapshots).
   */
  invalidateWorkspaceState(sessionId: string): void {
    const state = this.forTurn(sessionId)
    state.codeModeStoreByBranch.clear()
    resetContextState(state)
  }

  /**
   * Resets all session runtime state for a fresh session while preserving a strictly
   * higher `workspaceGeneration` when the caller reuses the same fixed session ID.
   */
  resetForNewSession(sessionId: string): void {
    const existing = this.states.get(sessionId)
    if (!existing) {
      this.forTurn(sessionId).workspaceGeneration = 1
      return
    }
    releaseConversation(existing, 'Session reset for new conversation.')
    existing.untrustedExternalIngested = false
    existing.sensitivityTier = 'none'
    existing.taintedTurnId = undefined
    existing.untrustedOrigin = undefined
    existing.declassifiedAtTx = undefined
    existing.taintHydrated = false
    existing.consecutiveStepLimitTurns = 0
    existing.surfacedMemoryHintPaths.clear()
    existing.skillExtractionDismissed = false
    existing.usageCalibration = createUsageCalibrationState()
  }

  delete(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state) {
      releaseConversation(state, 'Session deleted.')
      state.hostSubagentEventEmitter = undefined
    }
    this.states.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of this.states.keys()) this.delete(sessionId)
  }
}

export {
  createSessionRuntimeState,
  resetSharedCompactionContext,
  type LatchedScopedGuidance,
  type SessionRuntimeState
}
