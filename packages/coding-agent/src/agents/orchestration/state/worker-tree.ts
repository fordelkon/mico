import { FileLeaseRegistry } from '../../isolation/file-leases'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  type SharedOrchestrationTreeState,
  type SubagentCoordinatorOptions
} from '../types'

// All turns and descendants share the gap between reservation and live handle registration.
const pendingLaunches = new WeakMap<SharedOrchestrationTreeState, Set<Promise<void>>>()

function createWorkerTree(
  options?: Pick<SubagentCoordinatorOptions, 'maxActiveWorkers' | 'fileLeases'>
): SharedOrchestrationTreeState {
  return {
    semaphore: createActiveWorkerSemaphore(options?.maxActiveWorkers ?? DEFAULT_MAX_ACTIVE_WORKERS),
    liveHandles: new Map(),
    workerObservationsByRunId: new Map(),
    sessionAbortController: new AbortController(),
    fileLeases: options?.fileLeases ?? new FileLeaseRegistry()
  }
}

function trackLaunches(tree: SharedOrchestrationTreeState, count: number): () => void {
  const pending = pendingLaunches.get(tree) ?? new Set<Promise<void>>()
  pendingLaunches.set(tree, pending)
  const batch = Promise.withResolvers<void>()
  pending.add(batch.promise)
  let remaining = count
  // Promise.all can reject before other members finish creating their run records.
  return () => {
    if (--remaining === 0) {
      pending.delete(batch.promise)
      batch.resolve()
    }
  }
}

async function drainWorkerTree(tree: SharedOrchestrationTreeState, reason: string): Promise<void> {
  const abortError = new Error(reason)
  if (!tree.sessionAbortController.signal.aborted) {
    tree.sessionAbortController.abort(abortError)
  }
  const pending = pendingLaunches.get(tree)
  if (pending?.size) await Promise.all(pending)
  const handles = [...tree.liveHandles.values()]
  for (const handle of handles) {
    if (!handle.abortController.signal.aborted) {
      handle.abortController.abort(abortError)
    }
  }
  await Promise.allSettled(handles.map((handle) => handle.promise))
}

export { createWorkerTree, drainWorkerTree, trackLaunches }
