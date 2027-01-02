import type { ChatProviderMessage } from '@mico/ai-providers'
import type { SubagentEventRecord, SubagentProfile } from '@mico/protocol'
import type {
  SubagentEventSink,
  SubagentRunStorePort,
  SubagentWorkerHistorySnapshot
} from '../../../ports/subagent-store'
import { FileLeaseRegistry } from '../../isolation/file-leases'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  type SharedOrchestrationTreeState,
  type SubagentCoordinatorOptions
} from '../types'

type WorkerHistorySource = Omit<
  SubagentWorkerHistorySnapshot,
  'messages' | 'role' | 'updatedAt'
> & {
  readonly profile: SubagentProfile
}

function emitEventSafe(
  sink: SubagentEventSink | undefined,
  event: Parameters<SubagentEventSink['emit']>[0]
): void {
  if (!sink) return
  try {
    sink.emit(event)
  } catch {
    // Best-effort observer.
  }
}

async function saveActivity(store: SubagentRunStorePort, event: SubagentEventRecord) {
  try {
    await store.appendEvent(event)
  } catch {
    // An unavailable activity log cannot invalidate a durable worker transition.
    console.warn('Could not save a worker activity event.')
  }
}

function publishActivity(
  store: SubagentRunStorePort,
  sink: SubagentEventSink | undefined,
  event: SubagentEventRecord
): void {
  void saveActivity(store, event)
  emitEventSafe(sink, { type: 'event', event })
}

/** Creation, checkpoints and settlement must preserve the same resume inputs. */
function snapshotWorkerHistory(
  worker: WorkerHistorySource,
  messages: readonly ChatProviderMessage[],
  updatedAt: number
): SubagentWorkerHistorySnapshot {
  return {
    runId: worker.runId,
    role: worker.profile.id,
    outputFormat: worker.outputFormat,
    effectiveContextMode: worker.effectiveContextMode,
    forkPrefix: structuredClone([...worker.forkPrefix]),
    forkTools: worker.forkTools,
    forkSessionId: worker.forkSessionId,
    forkInputBudgetTokens: worker.forkInputBudgetTokens,
    ownedPaths: worker.ownedPaths?.slice(),
    verifyCommand: worker.verifyCommand,
    messages: structuredClone([...messages]),
    updatedAt
  }
}

function createWorkerTree(
  options?: Pick<SubagentCoordinatorOptions, 'maxActiveWorkers' | 'fileLeases'>
): SharedOrchestrationTreeState {
  return {
    semaphore: createActiveWorkerSemaphore(options?.maxActiveWorkers ?? DEFAULT_MAX_ACTIVE_WORKERS),
    liveHandles: new Map(),
    pendingLaunches: new Set(),
    workerObservationsByRunId: new Map(),
    sessionAbortController: new AbortController(),
    fileLeases: options?.fileLeases ?? new FileLeaseRegistry()
  }
}

function trackLaunches(tree: SharedOrchestrationTreeState, count: number): () => void {
  const batch = Promise.withResolvers<void>()
  tree.pendingLaunches.add(batch.promise)
  let remaining = count
  // Promise.all can reject before other members finish creating their run records.
  return () => {
    if (--remaining === 0) {
      tree.pendingLaunches.delete(batch.promise)
      batch.resolve()
    }
  }
}

async function drainWorkerTree(tree: SharedOrchestrationTreeState, reason: string): Promise<void> {
  const abortError = new Error(reason)
  if (!tree.sessionAbortController.signal.aborted) {
    tree.sessionAbortController.abort(abortError)
  }
  if (tree.pendingLaunches.size) await Promise.all(tree.pendingLaunches)
  const handles = [...tree.liveHandles.values()]
  for (const handle of handles) {
    if (!handle.abortController.signal.aborted) {
      handle.abortController.abort(abortError)
    }
  }
  await Promise.allSettled(handles.map((handle) => handle.promise))
}

export {
  createWorkerTree,
  drainWorkerTree,
  emitEventSafe,
  publishActivity,
  snapshotWorkerHistory,
  trackLaunches
}
