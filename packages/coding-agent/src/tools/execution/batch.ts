import type { ToolCall, ToolExecution } from '@mico/agent-core'
import { snapshotToolCall, type ResolvedBeforeToolCall } from './interceptors'

const MAX_PARALLEL_CALLS = 6

type ScheduledCall = {
  call: ToolCall
  parallel: boolean
  decision?: ResolvedBeforeToolCall
}

type ToolBatchDispatch = {
  isConcurrencySafe: (call: ToolCall) => boolean
  resolveBefore?: (call: ToolCall) => Promise<ResolvedBeforeToolCall>
  execute: (call: ToolCall, decision?: ResolvedBeforeToolCall) => Promise<ToolExecution>
}

type ToolBatchSchedulerOptions = {
  readonly maxParallelCalls?: number
}

type LockWaiter = {
  readonly kind: 'read' | 'write'
  readonly grant: () => void
}

/**
 * Fair FIFO async read-write lock for tool batch scheduling.
 * Concurrent-safe tools acquire shared read locks (bounded by `maxConcurrentReads`);
 * exclusive/mutating tools acquire an exclusive write lock, draining in-flight reads
 * and blocking subsequent calls until settled.
 */
class AsyncRwLock {
  readonly #maxConcurrentReads: number
  #activeReaders = 0
  #activeWriter = false
  readonly #queue: LockWaiter[] = []

  constructor(maxConcurrentReads = MAX_PARALLEL_CALLS) {
    this.#maxConcurrentReads = Math.max(1, Math.floor(maxConcurrentReads))
  }

  async acquireRead(): Promise<() => void> {
    if (
      !this.#activeWriter &&
      this.#queue.length === 0 &&
      this.#activeReaders < this.#maxConcurrentReads
    ) {
      this.#activeReaders += 1
      return this.createRelease('read')
    }
    const deferred = Promise.withResolvers<void>()
    this.#queue.push({ kind: 'read', grant: deferred.resolve })
    await deferred.promise
    return this.createRelease('read')
  }

  async acquireWrite(): Promise<() => void> {
    if (!this.#activeWriter && this.#activeReaders === 0 && this.#queue.length === 0) {
      this.#activeWriter = true
      return this.createRelease('write')
    }
    const deferred = Promise.withResolvers<void>()
    this.#queue.push({ kind: 'write', grant: deferred.resolve })
    await deferred.promise
    return this.createRelease('write')
  }

  async withReadLock<T>(run: () => Promise<T>): Promise<T> {
    const release = await this.acquireRead()
    try {
      return await run()
    } finally {
      release()
    }
  }

  async withWriteLock<T>(run: () => Promise<T>): Promise<T> {
    const release = await this.acquireWrite()
    try {
      return await run()
    } finally {
      release()
    }
  }

  private createRelease(kind: 'read' | 'write'): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      if (kind === 'read') {
        this.#activeReaders -= 1
      } else {
        this.#activeWriter = false
      }
      this.drainQueue()
    }
  }

  private drainQueue(): void {
    if (this.#activeWriter) return
    while (this.#queue.length > 0) {
      const head = this.#queue[0]
      if (head.kind === 'write') {
        if (this.#activeReaders > 0) return
        this.#queue.shift()
        this.#activeWriter = true
        head.grant()
        return
      }
      if (this.#activeReaders >= this.#maxConcurrentReads) return
      this.#queue.shift()
      this.#activeReaders += 1
      head.grant()
    }
  }
}

/** Only adjacent safe calls can overlap before hook review. Every other call is a serial barrier. */
function partitionResolvedCalls(calls: readonly ScheduledCall[]): ScheduledCall[][] {
  const batches: ScheduledCall[][] = []
  for (const item of calls) {
    const last = batches.at(-1)
    if (item.parallel && last?.[0].parallel) last.push(item)
    else batches.push([item])
  }
  return batches
}

/**
 * Schedules a batch of tool calls through an `AsyncRwLock` concurrency gate while
 * preserving exact submission order for results and real-time `onExecutionSettled` callbacks.
 */
class ToolBatchScheduler {
  readonly #rwLock: AsyncRwLock

  constructor(options: ToolBatchSchedulerOptions = {}) {
    this.#rwLock = new AsyncRwLock(options.maxParallelCalls ?? MAX_PARALLEL_CALLS)
  }

  async execute(
    calls: readonly ToolCall[],
    signal: AbortSignal,
    { isConcurrencySafe, resolveBefore, execute }: ToolBatchDispatch
  ): Promise<ToolExecution[]> {
    // Review, classify and execute the same input even if the caller edits it during a hook.
    const pending: ScheduledCall[] = calls.map((original) => {
      const call = snapshotToolCall(original)
      return { call, parallel: isConcurrencySafe(call) }
    })
    const results: ToolExecution[] = Array.from({ length: pending.length })

    if (!resolveBefore) {
      await this.runLockedWindow(pending, signal, execute, results, 0)
      return results
    }

    let offset = 0
    for (const batch of partitionResolvedCalls(pending)) {
      if (batch.length > 1) {
        // Review this parallel candidate run in order, once. A rewrite can downgrade a call
        // to an exclusive write lock, but hooks never run across an earlier serial barrier.
        for (const item of batch) {
          signal.throwIfAborted()
          const decision = await resolveBefore(item.call)
          item.decision = decision
          if (decision.kind === 'modify') {
            item.parallel = isConcurrencySafe({ ...item.call, input: decision.input })
          }
        }
      }

      await this.runLockedWindow(batch, signal, execute, results, offset)
      offset += batch.length
    }
    return results
  }

  private async runLockedWindow(
    items: readonly ScheduledCall[],
    signal: AbortSignal,
    execute: ToolBatchDispatch['execute'],
    results: ToolExecution[],
    offset: number
  ): Promise<void> {
    if (items.length === 0) return
    let failure: { reason: unknown } | undefined

    // Enqueue lock acquisitions synchronously in submission order so FIFO read/write barriers
    // guarantee read-write-read ordering across the entire window.
    const tasks = items.map((item, localIndex) => {
      const lockPromise = item.parallel ? this.#rwLock.acquireRead() : this.#rwLock.acquireWrite()
      return (async (): Promise<void> => {
        const release = await lockPromise
        try {
          if (failure) return
          signal.throwIfAborted()
          results[offset + localIndex] = await execute(item.call, item.decision)
        } catch (reason) {
          // A rejected dispatch leaves its outcome unknown. Stop admission and drain siblings.
          failure ??= { reason }
        } finally {
          release()
        }
      })()
    })

    await Promise.all(tasks)
    if (failure) throw failure.reason
  }
}

async function executeToolBatch(
  calls: readonly ToolCall[],
  signal: AbortSignal,
  dispatch: ToolBatchDispatch
): Promise<ToolExecution[]> {
  return new ToolBatchScheduler().execute(calls, signal, dispatch)
}

export {
  AsyncRwLock,
  MAX_PARALLEL_CALLS,
  ToolBatchScheduler,
  executeToolBatch,
  type ToolBatchDispatch,
  type ToolBatchSchedulerOptions
}
