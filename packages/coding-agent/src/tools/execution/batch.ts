import type { ToolCall, ToolExecution } from '@mico/agent-core'
import { AsyncRwLock, MAX_PARALLEL_CALLS } from './async-rw-lock'
import { snapshotToolCall, type ResolvedBeforeToolCall } from './interceptors'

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

async function reviewParallelCall(
  item: ScheduledCall,
  resolveBefore: NonNullable<ToolBatchDispatch['resolveBefore']>,
  isConcurrencySafe: ToolBatchDispatch['isConcurrencySafe']
): Promise<void> {
  const decision = await resolveBefore(item.call)
  item.decision = decision
  if (decision.kind === 'modify') {
    item.parallel = isConcurrencySafe({ ...item.call, input: decision.input })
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
  #admission = Promise.resolve()

  constructor(options: ToolBatchSchedulerOptions = {}) {
    this.#rwLock = new AsyncRwLock(options.maxParallelCalls ?? MAX_PARALLEL_CALLS)
  }

  /** Nested calls arrive individually. Queue asynchronous reviews in submission order
   * so a later reader cannot overtake a pending rewrite into an exclusive call. */
  async executeNext(
    original: ToolCall,
    signal: AbortSignal,
    { isConcurrencySafe, resolveBefore, execute }: ToolBatchDispatch
  ): Promise<ToolExecution> {
    const call = snapshotToolCall(original)
    const item: ScheduledCall = { call, parallel: isConcurrencySafe(call) }
    const previous = this.#admission
    const admitted = Promise.withResolvers<void>()
    this.#admission = admitted.promise
    await previous
    let read: Promise<ToolExecution>
    try {
      signal.throwIfAborted()
      if (item.parallel && resolveBefore)
        await reviewParallelCall(item, resolveBefore, isConcurrencySafe)
      const run = () => {
        signal.throwIfAborted()
        return execute(call, item.decision)
      }
      // Hold admission through a write so later hooks observe its effects.
      if (!item.parallel) return await this.#rwLock.withWriteLock(run)
      read = this.#rwLock.withReadLock(run)
    } finally {
      admitted.resolve()
    }
    return read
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
          await reviewParallelCall(item, resolveBefore, isConcurrencySafe)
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
