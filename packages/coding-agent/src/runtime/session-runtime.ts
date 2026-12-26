import type { ChatProviderMessage, JsonValue } from '@mico/ai-providers'
import type { CodeModeMetrics, SubagentRunRecord, SubagentStreamEvent } from '@mico/protocol'
import { FileLeaseRegistry } from '../agents/isolation/file-leases'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  InMemorySubagentRunStore,
  isSettledSubagentState,
  type SharedOrchestrationTreeState,
  type SubagentCoordinator
} from '../agents/orchestration'
import type { HotCacheCompactionContext } from '../context/compaction/summarizer'
import {
  createUsageCalibrationState,
  type UsageCalibrationState
} from '../context/context-estimator'
import type { TurnObservations } from '../context/observations'
import type { ActiveContextFold } from '../context/provider-input'
import { ReplayAnchors } from '../context/replay-anchors'
import { SessionApprovalRules } from '../governance/policy'
import {
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES,
  type CodeModeStoreMutation,
  type CodeModeStorePort
} from '../ports/code-mode'
import type { SessionSensitivityTier } from '../ports/governance-store'
import type { SubagentEventSink } from '../ports/subagent-events'
import type { SubagentRunStorePort } from '../ports/subagent-run-store'
import { ActiveToolController } from '../tools/active-tools'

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

interface SessionCodeModeMetrics {
  invocations: number
  rpcCalls: number
  liveRpcCalls: number
  replayedRpcCalls: number
  blockedRpcCalls: number
  rawResultBytes: number
  selectedResultBytes: number
  estimatedTokensSaved: number
  lastMetrics?: CodeModeMetrics
}

const MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH = 256

function measureCodeModeStoreEntryBytes(key: string, value: JsonValue): number {
  return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function createInMemoryCodeModeStore(): CodeModeStorePort {
  const entries = new Map<string, JsonValue>()

  const applyMutations = (mutations: readonly CodeModeStoreMutation[]): void => {
    if (mutations.length === 0) return
    const working = new Map<string, JsonValue>(entries)
    for (const mutation of mutations) {
      if (mutation.key.length === 0 || mutation.key.length > MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH) {
        throw new Error(
          `store key must be a non-empty string up to ${MAX_IN_MEMORY_CODE_MODE_KEY_LENGTH} characters.`
        )
      }
      if (mutation.op === 'delete') {
        working.delete(mutation.key)
        continue
      }
      const valueBytes = Buffer.byteLength(JSON.stringify(mutation.value), 'utf8')
      if (valueBytes > MAX_CODE_MODE_STORE_KEY_BYTES) {
        throw new Error(
          `store.set value for "${mutation.key}" exceeds the ${MAX_CODE_MODE_STORE_KEY_BYTES / 1024} KiB per-key limit.`
        )
      }
      const nextCount = working.has(mutation.key) ? working.size : working.size + 1
      if (nextCount > MAX_CODE_MODE_STORE_KEYS) {
        throw new Error(
          `store.set exceeded maximum branch key limit (${MAX_CODE_MODE_STORE_KEYS} keys).`
        )
      }
      let totalBytes = measureCodeModeStoreEntryBytes(mutation.key, mutation.value)
      for (const [existingKey, existingValue] of working.entries()) {
        if (existingKey === mutation.key) continue
        totalBytes += measureCodeModeStoreEntryBytes(existingKey, existingValue)
      }
      if (totalBytes > MAX_CODE_MODE_STORE_TOTAL_BYTES) {
        throw new Error(
          `store.set exceeded maximum branch store size (${MAX_CODE_MODE_STORE_TOTAL_BYTES / 1024} KiB).`
        )
      }
      working.set(mutation.key, structuredClone(mutation.value))
    }
    entries.clear()
    for (const [key, value] of working.entries()) {
      entries.set(key, value)
    }
  }

  return {
    get(key) {
      const value = entries.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    set(key, value) {
      applyMutations([{ op: 'set', key, value }])
    },
    delete(key) {
      return entries.delete(key)
    },
    keys(prefix) {
      const sorted = [...entries.keys()].sort((left, right) => left.localeCompare(right))
      return prefix !== undefined ? sorted.filter((key) => key.startsWith(prefix)) : sorted
    },
    snapshot() {
      const out: Record<string, JsonValue> = {}
      for (const [key, value] of entries.entries()) {
        out[key] = structuredClone(value)
      }
      return out
    },
    applyBatch(mutations) {
      applyMutations(mutations)
    }
  }
}

function createEmptyCodeModeMetrics(): SessionCodeModeMetrics {
  return {
    invocations: 0,
    rpcCalls: 0,
    liveRpcCalls: 0,
    replayedRpcCalls: 0,
    blockedRpcCalls: 0,
    rawResultBytes: 0,
    selectedResultBytes: 0,
    estimatedTokensSaved: 0
  }
}

function recordSessionCodeModeMetrics(
  state: SessionTurnState | undefined,
  metrics: CodeModeMetrics
): void {
  if (!state) return
  const target = state.codeModeMetrics
  target.invocations += 1
  target.rpcCalls += metrics.rpcCalls
  target.liveRpcCalls += metrics.liveRpcCalls
  target.replayedRpcCalls += metrics.replayedRpcCalls
  target.blockedRpcCalls += metrics.blockedRpcCalls
  target.rawResultBytes += metrics.rawResultBytes
  target.selectedResultBytes += metrics.selectedResultBytes
  target.estimatedTokensSaved += Math.max(
    0,
    Math.round((metrics.rawResultBytes - metrics.selectedResultBytes) / 4)
  )
  target.lastMetrics = metrics
}

function ensureSessionCodeModeStore(state: SessionTurnState, branchId = 'main'): CodeModeStorePort {
  const existing = state.codeModeStoreByBranch.get(branchId)
  if (existing) return existing
  const created = createInMemoryCodeModeStore()
  state.codeModeStoreByBranch.set(branchId, created)
  return created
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
  /** Session-scoped allow_session_rule store (cleared only on session deletion). */
  sessionRules: SessionApprovalRules
  /**
   * Session-scoped multi-agent coordinator persistent across turns and parent compaction.
   * Active and resumable subagent runs survive parent compaction; only session deletion/reset or
   * host drain terminates them.
   */
  subagentCoordinator?: SubagentCoordinator
  /** Shared live handles, global semaphore, and file leases across turns in this session. */
  subagentTreeState?: SharedOrchestrationTreeState
  /** Session-scoped fallback run store when the host does not supply a durable SubagentRunStorePort. */
  subagentRunStore?: SubagentRunStorePort
  /** Queued completion notices from settled background/promoted subagents injected as non-mutating tail context. */
  backgroundCompletionNotices: string[]
  /** Deduplication ledger for settled background run notifications (`runId -> state:timestamp`). */
  subagentNotifiedSettlements: Map<string, string>
  /** Active foreground turn emitter for live `{ type: 'subagent' }` stream forwarding. */
  activeSubagentEventEmitter?: (event: SubagentStreamEvent) => void
  /** Host-level session observer receiving all subagent events even after foreground turns finish. */
  hostSubagentEventEmitter?: (event: SubagentStreamEvent) => void
  /** Stable session-scoped event sink wired into every SubagentCoordinator for this session. */
  readonly subagentEventSink: SubagentEventSink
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
  /** Branch-scoped in-memory Code Mode key-value store fallback when host persistence is absent. */
  codeModeStoreByBranch: Map<string, CodeModeStorePort>
  /** Tool call IDs of RunCode executions that mutated workspace state (skipped by exploration folding). */
  mutatedCodeModeCallIds: Set<string>
  /** Cumulative Code Mode telemetry metrics recorded onto context projections. */
  codeModeMetrics: SessionCodeModeMetrics
  anchors: ReplayAnchors
  hotCacheContext?: HotCacheCompactionContext
}

function formatBackgroundSubagentNotice(run: SubagentRunRecord): string {
  const lines: string[] = [
    `[Background subagent settled: ${run.role} (${run.runId}) -> ${run.state}]`
  ]
  if (run.title) lines.push(`Title: ${run.title}`)
  if (run.summary) lines.push(`Summary: ${run.summary.slice(0, 1_500)}`)
  if (run.error) lines.push(`Error: ${run.error.slice(0, 500)}`)
  if (run.artifactHandle) {
    lines.push(`Artifact handle: ${run.artifactHandle} (use ReadToolResult to inspect)`)
  }
  if (run.worktree?.state === 'ready_for_merge') {
    lines.push('Worktree: ready_for_merge (awaiting manual review/merge)')
  }
  return lines.join('\n')
}

function createPlanFenceState(): PlanFenceRuntimeState {
  return {
    replanCount: 0,
    driftBlockedSinceRecord: false,
    knownSelfModifiedHashes: new Map()
  }
}

function createSessionTurnState(): SessionTurnState {
  const state: SessionTurnState = {
    modelStepCount: 0,
    workspaceGeneration: 0,
    usageCalibration: createUsageCalibrationState(),
    activeFolds: [],
    privateDataRead: false,
    untrustedExternalIngested: false,
    sensitivityTier: 'none',
    taintHydrated: false,
    sessionRules: new SessionApprovalRules(),
    backgroundCompletionNotices: [],
    subagentNotifiedSettlements: new Map(),
    subagentEventSink: {
      emit(event) {
        if (event.type === 'run_snapshot' && isSettledSubagentState(event.run.state)) {
          const liveHandle = state.subagentTreeState?.liveHandles.get(event.run.runId)
          if (liveHandle?.isBackground) {
            const dedupKey = `${event.run.state}:${event.run.finishedAt ?? event.run.updatedAt}`
            if (state.subagentNotifiedSettlements.get(event.run.runId) !== dedupKey) {
              state.subagentNotifiedSettlements.set(event.run.runId, dedupKey)
              state.backgroundCompletionNotices.push(formatBackgroundSubagentNotice(event.run))
            }
          }
        }
        if (state.activeSubagentEventEmitter) {
          try {
            state.activeSubagentEventEmitter(event)
          } catch {
            // Stream observer failures must never disrupt subagent execution.
          }
        }
        if (state.hostSubagentEventEmitter) {
          try {
            state.hostSubagentEventEmitter(event)
          } catch {
            // Host observer failures must never disrupt subagent execution.
          }
        }
      }
    },
    planFence: createPlanFenceState(),
    stepsSinceLastVerify: 0,
    consecutiveStepLimitTurns: 0,
    loadedScopedGuidanceKeys: new Set(),
    latchedScopedGuidance: [],
    surfacedMemoryHintPaths: new Set(),
    activeTools: new ActiveToolController(),
    codeModeStoreByBranch: new Map(),
    mutatedCodeModeCallIds: new Set(),
    codeModeMetrics: createEmptyCodeModeMetrics(),
    anchors: new ReplayAnchors()
  }
  return state
}

function ensureSubagentTreeState(
  state: SessionTurnState,
  options?: {
    readonly maxActiveWorkers?: number
    readonly fileLeases?: FileLeaseRegistry
  }
): SharedOrchestrationTreeState {
  if (state.subagentTreeState && !state.subagentTreeState.sessionAbortController.signal.aborted) {
    return state.subagentTreeState
  }
  const treeState: SharedOrchestrationTreeState = {
    semaphore: createActiveWorkerSemaphore(options?.maxActiveWorkers ?? DEFAULT_MAX_ACTIVE_WORKERS),
    liveHandles: new Map(),
    workerObservationsByRunId: new Map(),
    sessionAbortController: new AbortController(),
    fileLeases: options?.fileLeases ?? new FileLeaseRegistry()
  }
  state.subagentTreeState = treeState
  return treeState
}

function ensureSubagentRunStore(
  state: SessionTurnState,
  hostStore?: SubagentRunStorePort
): SubagentRunStorePort {
  if (hostStore) {
    state.subagentRunStore = hostStore
    return hostStore
  }
  state.subagentRunStore ??= new InMemorySubagentRunStore()
  return state.subagentRunStore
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
  // Do NOT clear `subagentCoordinator`, `subagentTreeState`, `subagentRunStore`, or
  // `backgroundCompletionNotices` here: active background workers and resumable subagent runs
  // persist across parent compaction until explicitly stopped, session deleted, or host drained.
  state.mutatedCodeModeCallIds.clear()
  state.anchors = new ReplayAnchors()
  state.hotCacheContext = undefined
}

function clearSessionSubagentState(state: SessionTurnState, reason: string): void {
  const coordinator = state.subagentCoordinator
  if (coordinator) {
    void coordinator.drain(reason).catch(() => {})
  } else if (state.subagentTreeState) {
    const abortError = new Error(reason)
    if (!state.subagentTreeState.sessionAbortController.signal.aborted) {
      state.subagentTreeState.sessionAbortController.abort(abortError)
    }
    for (const handle of state.subagentTreeState.liveHandles.values()) {
      if (!handle.abortController.signal.aborted) {
        handle.abortController.abort(abortError)
      }
    }
  }
  state.subagentCoordinator = undefined
  state.subagentTreeState = undefined
  state.subagentRunStore = undefined
  state.backgroundCompletionNotices.length = 0
  state.subagentNotifiedSettlements.clear()
  state.activeSubagentEventEmitter = undefined
}

const MAX_SESSION_TURN_STATES = 256

export class SessionRuntime {
  private readonly states = new Map<string, SessionTurnState>()

  get(sessionId: string): SessionTurnState | undefined {
    return this.states.get(sessionId)
  }

  forTurn(sessionId: string): SessionTurnState {
    const state = this.states.get(sessionId) ?? createSessionTurnState()
    this.states.delete(sessionId)
    this.states.set(sessionId, state)
    if (this.states.size > MAX_SESSION_TURN_STATES) {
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

  listActiveSubagentCoordinators(): SubagentCoordinator[] {
    const coordinators: SubagentCoordinator[] = []
    for (const state of this.states.values()) {
      if (state.subagentCoordinator) {
        coordinators.push(state.subagentCoordinator)
      }
    }
    return coordinators
  }

  async drainAllSubagents(reason = 'Session runtime drained.'): Promise<void> {
    const drains: Promise<void>[] = []
    for (const state of this.states.values()) {
      if (state.subagentCoordinator) {
        drains.push(state.subagentCoordinator.drain(reason))
      } else if (state.subagentTreeState) {
        const abortError = new Error(reason)
        if (!state.subagentTreeState.sessionAbortController.signal.aborted) {
          state.subagentTreeState.sessionAbortController.abort(abortError)
        }
        const handles = [...state.subagentTreeState.liveHandles.values()]
        for (const handle of handles) {
          if (!handle.abortController.signal.aborted) {
            handle.abortController.abort(abortError)
          }
        }
        drains.push(
          Promise.allSettled(handles.map((handle) => handle.promise)).then(() => undefined)
        )
      }
    }
    if (drains.length > 0) {
      await Promise.allSettled(drains)
    }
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
    state.codeModeStoreByBranch.clear()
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
      clearSessionSubagentState(existing, 'Session reset for new conversation.')
      resetSessionTurnState(existing)
      existing.privateDataRead = false
      existing.untrustedExternalIngested = false
      existing.sensitivityTier = 'none'
      existing.taintedTurnId = undefined
      existing.untrustedOrigin = undefined
      existing.declassifiedAtTx = undefined
      existing.taintHydrated = false
      existing.consecutiveStepLimitTurns = 0
      existing.surfacedMemoryHintPaths.clear()
      existing.codeModeStoreByBranch.clear()
      existing.codeModeMetrics = createEmptyCodeModeMetrics()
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
      clearSessionSubagentState(state, 'Session deleted.')
      state.hostSubagentEventEmitter = undefined
      state.codeModeStoreByBranch.clear()
      state.codeModeMetrics = createEmptyCodeModeMetrics()
      resetSessionTurnState(state)
    }
    this.states.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of this.states.keys()) this.delete(sessionId)
  }
}

export {
  createInMemoryCodeModeStore,
  createSessionTurnState,
  ensureSessionCodeModeStore,
  ensureSubagentRunStore,
  ensureSubagentTreeState,
  formatBackgroundSubagentNotice,
  recordSessionCodeModeMetrics,
  type LatchedScopedGuidance,
  type PlanFenceRuntimeState,
  type SessionCodeModeMetrics,
  type SessionResetDetails,
  type SessionTurnState
}
