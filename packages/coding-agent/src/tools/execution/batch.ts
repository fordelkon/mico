import type { ToolCall, ToolExecution } from '@mico/agent-core'
import { snapshotToolCall, type ResolvedBeforeToolCall } from './interceptors'

const MAX_PARALLEL_CALLS = 6

type ScheduledCall = {
  call: ToolCall
  parallel: boolean
  decision?: ResolvedBeforeToolCall
}

type Dispatch = {
  isConcurrencySafe: (call: ToolCall) => boolean
  resolveBefore?: (call: ToolCall) => Promise<ResolvedBeforeToolCall>
  execute: (call: ToolCall, decision?: ResolvedBeforeToolCall) => Promise<ToolExecution>
}

/** Only adjacent safe calls can overlap. Every other call is a serial barrier. */
function partitionResolvedCalls(calls: readonly ScheduledCall[]): ScheduledCall[][] {
  const batches: ScheduledCall[][] = []
  for (const item of calls) {
    const last = batches.at(-1)
    if (item.parallel && last?.[0].parallel) last.push(item)
    else batches.push([item])
  }
  return batches
}

async function executeToolBatch(
  calls: readonly ToolCall[],
  signal: AbortSignal,
  { isConcurrencySafe, resolveBefore, execute }: Dispatch
): Promise<ToolExecution[]> {
  // Review, classify and execute the same input even if the caller edits it during a hook.
  const pending = calls.map((original) => {
    const call = snapshotToolCall(original)
    return { call, parallel: isConcurrencySafe(call) }
  })
  const results: ToolExecution[] = []
  for (const batch of partitionResolvedCalls(pending)) {
    let groups = [batch]
    if (resolveBefore && batch.length > 1) {
      // Review this batch in order, once. A rewrite can split it but cannot move
      // calls across an earlier serial barrier or start hooks in a later batch.
      for (const item of batch) {
        signal.throwIfAborted()
        const decision = await resolveBefore(item.call)
        item.decision = decision
        if (decision.kind === 'modify') {
          item.parallel = isConcurrencySafe({ ...item.call, input: decision.input })
        }
      }
      groups = partitionResolvedCalls(batch)
    }

    for (const group of groups) {
      signal.throwIfAborted()
      if (group.length === 1) {
        const { call, decision } = group[0]
        results.push(await execute(call, decision))
        continue
      }

      await executeParallelGroup(group, signal, execute, results)
    }
  }
  return results
}

async function executeParallelGroup(
  group: readonly ScheduledCall[],
  signal: AbortSignal,
  execute: Dispatch['execute'],
  results: ToolExecution[]
): Promise<void> {
  const offset = results.length
  let next = 0
  let failure: { reason: unknown } | undefined
  async function worker(): Promise<void> {
    try {
      while (!failure && next < group.length) {
        signal.throwIfAborted()
        const index = next++
        const { call, decision } = group[index]
        results[offset + index] = await execute(call, decision)
      }
    } catch (reason) {
      // A rejected dispatch leaves its outcome unknown. Stop admission and drain siblings.
      failure ??= { reason }
    }
  }
  await Promise.all(Array.from({ length: Math.min(group.length, MAX_PARALLEL_CALLS) }, worker))
  if (failure) throw failure.reason
}

export { executeToolBatch }
