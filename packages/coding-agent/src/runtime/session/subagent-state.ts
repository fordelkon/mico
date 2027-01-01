import type { SubagentRunRecord, SubagentStreamEvent } from '@mico/protocol'
import type { SubagentEventSink } from '../../ports/subagent-events'
import type { SubagentRunStorePort } from '../../ports/subagent-run-store'
import { FileLeaseRegistry } from '../../agents/isolation/file-leases/registry'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import { InMemorySubagentRunStore } from '../../agents/orchestration/memory-store'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  type SharedOrchestrationTreeState
} from '../../agents/orchestration/types'

interface SessionSubagentState {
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
  backgroundCompletionNotices: Map<string, { key: string; text: string; policyKey: string }>
  /** Latest notified settlement per run, including notifications consumed by an explicit wait. */
  subagentNotifiedSettlements: Map<string, string>
  /** Active foreground turn emitter for live `{ type: 'subagent' }` stream forwarding. */
  activeSubagentEventEmitter?: (event: SubagentStreamEvent) => void
  /** Host-level session observer receiving all subagent events even after foreground turns finish. */
  hostSubagentEventEmitter?: (event: SubagentStreamEvent) => void
  /** Stable session-scoped event sink wired into every SubagentCoordinator for this session. */
  readonly subagentEventSink: SubagentEventSink
}

function createSessionSubagentState(getState: () => SessionSubagentState): SessionSubagentState {
  return {
    backgroundCompletionNotices: new Map(),
    subagentNotifiedSettlements: new Map(),
    subagentEventSink: {
      emit(event) {
        const state = getState()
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
    }
  }
}

function formatBackgroundSubagentNotice(run: SubagentRunRecord): string {
  const lines: string[] = [
    `[Background subagent settled: ${run.role} (${run.runId}) -> ${run.state}]`
  ]
  if (run.assignmentId) lines.push(`Assignment ID: ${run.assignmentId}`)
  if (run.state === 'needs_decision')
    lines.push('Awaiting a decision. Resume explicitly once the decision is known.')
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

function ensureSubagentTreeState(
  state: SessionSubagentState,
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
  state: SessionSubagentState,
  hostStore?: SubagentRunStorePort
): SubagentRunStorePort {
  if (hostStore) {
    state.subagentRunStore = hostStore
    return hostStore
  }
  state.subagentRunStore ??= new InMemorySubagentRunStore()
  return state.subagentRunStore
}

async function drainSessionSubagents(state: SessionSubagentState, reason: string): Promise<void> {
  if (state.subagentCoordinator) return state.subagentCoordinator.drain(reason)
  const tree = state.subagentTreeState
  if (!tree) return

  const abortError = new Error(reason)
  const handles = [...tree.liveHandles.values()]
  tree.sessionAbortController.abort(abortError)
  for (const handle of handles) handle.abortController.abort(abortError)
  await Promise.allSettled(handles.map((handle) => handle.promise))
}

function clearSessionSubagentState(state: SessionSubagentState, reason: string): void {
  void drainSessionSubagents(state, reason).catch(() => {})
  state.subagentCoordinator = undefined
  state.subagentTreeState = undefined
  state.subagentRunStore = undefined
  state.backgroundCompletionNotices.clear()
  state.subagentNotifiedSettlements.clear()
  state.activeSubagentEventEmitter = undefined
}

export {
  clearSessionSubagentState,
  createSessionSubagentState,
  drainSessionSubagents,
  ensureSubagentRunStore,
  ensureSubagentTreeState,
  formatBackgroundSubagentNotice,
  type SessionSubagentState
}
