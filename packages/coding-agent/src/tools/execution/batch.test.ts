import type { ToolCall, ToolExecution } from '@mico/agent-core'
import { describe, expect, it } from 'vitest'
import { AsyncRwLock, executeToolBatch, ToolBatchScheduler } from './batch'

function makeExecution(call: ToolCall, output: string): ToolExecution {
  const now = Date.now()
  return {
    result: {
      type: 'tool-result',
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: false
    },
    trace: {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
      output,
      isError: false,
      startedAt: now,
      finishedAt: now,
      durationMs: 0
    }
  }
}

describe('ToolBatchScheduler and AsyncRwLock concurrency gate', () => {
  it('user submits reads around a write when batching, then reads overlap and the write serializes', async () => {
    const events: string[] = []
    const settledInRealTime: string[] = []

    const phase1BothStarted = Promise.withResolvers<void>()
    const releaseRead1 = Promise.withResolvers<void>()
    const releaseRead2 = Promise.withResolvers<void>()
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const phase2BothStarted = Promise.withResolvers<void>()
    const releaseRead3 = Promise.withResolvers<void>()
    const releaseRead4 = Promise.withResolvers<void>()

    let phase1Active = 0
    let phase2Active = 0
    let activeTotal = 0
    let maxPhase1Overlap = 0
    let maxPhase2Overlap = 0
    let writeSawOverlap = false

    const calls: ToolCall[] = [
      { toolCallId: 'read-1', toolName: 'Read', input: { file_path: 'a.ts' } },
      { toolCallId: 'read-2', toolName: 'Read', input: { file_path: 'b.ts' } },
      { toolCallId: 'write-1', toolName: 'Write', input: { file_path: 'c.ts' } },
      { toolCallId: 'read-3', toolName: 'Read', input: { file_path: 'd.ts' } },
      { toolCallId: 'read-4', toolName: 'Read', input: { file_path: 'e.ts' } }
    ]

    const batchPromise = executeToolBatch(calls, new AbortController().signal, {
      isConcurrencySafe: (call) => call.toolName === 'Read',
      async execute(call) {
        activeTotal += 1
        events.push(`start:${call.toolCallId}`)
        if (call.toolCallId === 'read-1' || call.toolCallId === 'read-2') {
          phase1Active += 1
          maxPhase1Overlap = Math.max(maxPhase1Overlap, phase1Active)
          if (phase1Active === 2) phase1BothStarted.resolve()
          if (call.toolCallId === 'read-1') await releaseRead1.promise
          else await releaseRead2.promise
          phase1Active -= 1
        } else if (call.toolCallId === 'write-1') {
          if (activeTotal > 1) writeSawOverlap = true
          writeStarted.resolve()
          await releaseWrite.promise
          if (activeTotal > 1) writeSawOverlap = true
        } else {
          phase2Active += 1
          maxPhase2Overlap = Math.max(maxPhase2Overlap, phase2Active)
          if (phase2Active === 2) phase2BothStarted.resolve()
          if (call.toolCallId === 'read-3') await releaseRead3.promise
          else await releaseRead4.promise
          phase2Active -= 1
        }
        activeTotal -= 1
        events.push(`end:${call.toolCallId}`)
        const execution = makeExecution(call, `done:${call.toolCallId}`)
        settledInRealTime.push(call.toolCallId)
        return execution
      }
    })

    // Phase 1: read-1 and read-2 overlap concurrently; write-1 has not started yet.
    await phase1BothStarted.promise
    expect(maxPhase1Overlap).toBe(2)
    expect(events).not.toContain('start:write-1')
    expect(events).not.toContain('start:read-3')

    // Settle read-2 BEFORE read-1 to prove real-time settlement differs from submission order.
    releaseRead2.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(settledInRealTime).toEqual(['read-2'])
    expect(events).not.toContain('start:write-1')

    // Drain remaining phase-1 reader; write-1 now acquires exclusive write lock.
    releaseRead1.resolve()
    await writeStarted.promise
    expect(settledInRealTime).toEqual(['read-2', 'read-1'])
    expect(events).not.toContain('start:read-3')
    expect(events).not.toContain('start:read-4')

    // Release write-1; read-3 and read-4 now acquire read locks concurrently.
    releaseWrite.resolve()
    await phase2BothStarted.promise
    expect(settledInRealTime).toEqual(['read-2', 'read-1', 'write-1'])
    expect(maxPhase2Overlap).toBe(2)

    // Settle read-4 before read-3 as well.
    releaseRead4.resolve()
    releaseRead3.resolve()

    const results = await batchPromise
    expect(writeSawOverlap).toBe(false)
    expect(results.map((item) => item.result.toolCallId)).toEqual([
      'read-1',
      'read-2',
      'write-1',
      'read-3',
      'read-4'
    ])
    expect(results.map((item) => item.result.output)).toEqual([
      'done:read-1',
      'done:read-2',
      'done:write-1',
      'done:read-3',
      'done:read-4'
    ])
    expect(settledInRealTime).toEqual(['read-2', 'read-1', 'write-1', 'read-4', 'read-3'])
  })

  it('user submits more reads than the lock limit when scheduling, then concurrency caps and slots refill', async () => {
    const scheduler = new ToolBatchScheduler({ maxParallelCalls: 3 })
    const initialThreeStarted = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    const releaseThird = Promise.withResolvers<void>()
    const started: string[] = []
    let active = 0
    let peak = 0

    const calls: ToolCall[] = Array.from({ length: 7 }, (_, index) => ({
      toolCallId: `r-${index}`,
      toolName: 'Read',
      input: { index }
    }))

    const runPromise = scheduler.execute(calls, new AbortController().signal, {
      isConcurrencySafe: () => true,
      async execute(call) {
        active += 1
        peak = Math.max(peak, active)
        started.push(call.toolCallId)
        if (started.length === 3) initialThreeStarted.resolve()
        if (call.toolCallId === 'r-0') await releaseFirst.promise
        if (call.toolCallId === 'r-1') await releaseSecond.promise
        if (call.toolCallId === 'r-2') await releaseThird.promise
        if (call.toolCallId === 'r-3') releaseFirst.resolve()
        active -= 1
        return makeExecution(call, call.toolCallId)
      }
    })

    await initialThreeStarted.promise
    await Promise.resolve()
    // Fourth read must remain gated while all 3 read slots are occupied.
    expect(started).toEqual(['r-0', 'r-1', 'r-2'])
    expect(peak).toBe(3)

    releaseSecond.resolve()
    releaseThird.resolve()

    const results = await runPromise
    expect(peak).toBe(3)
    expect(results.map((item) => item.result.toolCallId)).toEqual(calls.map((c) => c.toolCallId))
  })

  it('user rewrites a safe call to exclusive in resolveBefore when batching, then trailing reads serialize', async () => {
    const lifecycle: string[] = []
    const calls: ToolCall[] = [
      { toolCallId: 'c1', toolName: 'Bash', input: { command: 'ls' } },
      { toolCallId: 'c2', toolName: 'Read', input: { file_path: 'out.txt' } }
    ]

    const results = await executeToolBatch(calls, new AbortController().signal, {
      isConcurrencySafe: (call) => call.toolName === 'Read' || call.input.command === 'ls',
      async resolveBefore(call) {
        if (call.toolCallId === 'c1') {
          return { kind: 'modify', input: { command: 'touch out.txt' } }
        }
        return { kind: 'allow' }
      },
      async execute(call, decision) {
        lifecycle.push(`start:${call.toolCallId}`)
        await Promise.resolve()
        lifecycle.push(`end:${call.toolCallId}`)
        const resolvedCall = decision?.kind === 'modify' ? { ...call, input: decision.input } : call
        return makeExecution(resolvedCall, call.toolCallId)
      }
    })

    expect(lifecycle).toEqual(['start:c1', 'end:c1', 'start:c2', 'end:c2'])
    expect(results.map((item) => item.result.toolCallId)).toEqual(['c1', 'c2'])
  })

  it('user encounters a rejected dispatch when concurrent reads are active, then queued calls do not execute and in-flight siblings drain', async () => {
    const scheduler = new ToolBatchScheduler({ maxParallelCalls: 2 })
    const siblingStarted = Promise.withResolvers<void>()
    const releaseSibling = Promise.withResolvers<void>()
    const started: string[] = []
    let siblingDrained = false

    const calls: ToolCall[] = [
      { toolCallId: 'fail-1', toolName: 'Read', input: {} },
      { toolCallId: 'sibling-2', toolName: 'Read', input: {} },
      { toolCallId: 'queued-3', toolName: 'Read', input: {} }
    ]

    const run = scheduler.execute(calls, new AbortController().signal, {
      isConcurrencySafe: () => true,
      async execute(call) {
        started.push(call.toolCallId)
        if (call.toolCallId === 'fail-1') {
          await siblingStarted.promise
          throw new Error('durability write failed')
        }
        if (call.toolCallId === 'sibling-2') {
          siblingStarted.resolve()
          await releaseSibling.promise
          siblingDrained = true
        }
        return makeExecution(call, call.toolCallId)
      }
    })

    await siblingStarted.promise
    releaseSibling.resolve()

    await expect(run).rejects.toThrow('durability write failed')
    expect(siblingDrained).toBe(true)
    expect(started).toEqual(['fail-1', 'sibling-2'])
  })

  it('user reads during a write when an old lock is released twice, then only the completed write is visible', async () => {
    const lock = new AsyncRwLock(1)
    const releaseFirst = await lock.acquireWrite()
    releaseFirst()

    const releaseSecond = await lock.acquireWrite()
    let value = 'in progress'
    const read = lock.withReadLock(async () => value)
    releaseFirst()
    // Let any prematurely admitted reader run while the second writer still owns the lock.
    await new Promise<void>((resolve) => setImmediate(resolve))
    value = 'complete'
    releaseSecond()

    await expect(read).resolves.toBe('complete')
  })
})
