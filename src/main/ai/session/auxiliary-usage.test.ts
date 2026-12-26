import { createTelemetryCollector, type TelemetrySpanEnd } from '@mico/agent-core'
import { afterEach, describe, expect, it } from 'vitest'
import { AuxiliaryUsageStore, createTelemetryUsageSink } from './auxiliary-usage'
import { TEST_PROFILE, createSessionStore, removeTemporaryPaths } from './__tests__/test-helpers'

afterEach(removeTemporaryPaths)

const userMessage = {
  role: 'user' as const,
  parts: [{ type: 'text' as const, text: 'hello' }]
}

describe('AuxiliaryUsageStore and TelemetryUsageSink', () => {
  it('user records auxiliary steps across sources when summarizing by session and run, then totals split cleanly by source kind', async () => {
    let now = 1_000
    const { database, runtime } = await createSessionStore({ now: () => now })
    const sessionId = runtime.createSession({ title: 'aux-test', defaultProfile: TEST_PROFILE }).id
    const run = runtime.beginTurn({
      sessionId,
      requestId: 'req-aux-1',
      profile: TEST_PROFILE,
      userMessage,
      retry: false
    })

    const store = new AuxiliaryUsageStore(database, { now: () => now })

    now = 2_000
    const subRecord = store.recordStep({
      sessionId,
      runId: run.runId,
      sourceKind: 'subagent_step',
      traceId: 'trace-1',
      spanId: 'step-sub-1',
      parentSpanId: 'delegate-task:explorer:wrk-1',
      role: 'explorer',
      workerId: 'wrk-1',
      providerId: 'anthropic-compatible',
      modelId: 'claude-haiku',
      usage: {
        inputTokens: 400,
        outputTokens: 100,
        cachedInputTokens: 200,
        cacheWriteTokens: 50,
        totalTokens: 500
      },
      durationMs: 320
    })

    now = 3_000
    store.recordStep({
      sessionId,
      runId: run.runId,
      sourceKind: 'critic_step',
      traceId: 'trace-1',
      spanId: 'step-critic-1',
      parentSpanId: 'turn-root',
      role: 'critic',
      providerId: 'anthropic-compatible',
      modelId: 'claude-haiku',
      usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
      durationMs: 210
    })

    // Session-level compaction step (`runId: null`).
    now = 4_000
    store.recordStep({
      sessionId,
      runId: null,
      sourceKind: 'compaction_step',
      traceId: 'trace-compact',
      spanId: 'step-compact-1',
      role: 'compaction',
      providerId: 'anthropic-compatible',
      modelId: 'claude-sonnet',
      usage: { inputTokens: 900, outputTokens: 200 },
      durationMs: 450
    })

    expect(subRecord.createdTx).toBeGreaterThan(0)
    expect(subRecord.role).toBe('explorer')
    expect(subRecord.workerId).toBe('wrk-1')

    const runSummary = store.summarizeByRun(run.runId)
    expect(runSummary.total).toEqual({
      steps: 2,
      reportedSteps: 2,
      inputTokens: 700,
      outputTokens: 180,
      reasoningTokens: null,
      cachedInputTokens: 200,
      cacheWriteTokens: 50,
      totalTokens: 880,
      durationMs: 530
    })
    expect(runSummary.subagentTokens).toBe(500)
    expect(runSummary.criticTokens).toBe(380)
    expect(runSummary.compactionTokens).toBe(0)

    const sessionSummary = store.summarizeBySession(sessionId)
    expect(sessionSummary.total.steps).toBe(3)
    expect(sessionSummary.total.totalTokens).toBe(1_980)
    expect(sessionSummary.subagentTokens).toBe(500)
    expect(sessionSummary.criticTokens).toBe(380)
    expect(sessionSummary.compactionTokens).toBe(1_100)
    expect(store.listBySession(sessionId)).toHaveLength(3)
    expect(store.listByRun(run.runId)).toHaveLength(2)
  })

  it('user attaches TelemetryUsageSink when primary and auxiliary spans end, then only auxiliary steps persist without throwing', async () => {
    const { database, runtime } = await createSessionStore()
    const sessionId = runtime.createSession({ title: 'sink-test', defaultProfile: TEST_PROFILE }).id
    const run = runtime.beginTurn({
      sessionId,
      requestId: 'req-sink-1',
      profile: TEST_PROFILE,
      userMessage,
      retry: false
    })

    const store = new AuxiliaryUsageStore(database)
    const collector = createTelemetryCollector({ traceId: 'trace-sink' })
    const errors: Error[] = []
    const sink = createTelemetryUsageSink({
      store,
      sessionId,
      runId: run.runId,
      providerId: TEST_PROFILE.providerId,
      modelId: TEST_PROFILE.modelId,
      forwardTo: collector.sink,
      onError: (err) => errors.push(err)
    })

    // 1. Primary root turn starts and emits a primary model_step -> must be SKIPPED.
    sink.onSpanStart?.({
      traceId: 'trace-sink',
      spanId: 'turn-root',
      kind: 'turn',
      name: 'model_loop',
      startedAtMs: 0
    })
    sink.onSpanEnd?.({
      traceId: 'trace-sink',
      spanId: 'step-primary-1',
      parentSpanId: 'turn-root',
      kind: 'model_step',
      name: 'model_step:1',
      startedAtMs: 0,
      finishedAtMs: 50,
      durationMs: 50,
      status: 'ok',
      usage: { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 }
    })

    // 2. Nested subagent turn spawned from DelegateTask (`delegate-task:verifier:wrk_v1`).
    sink.onSpanStart?.({
      traceId: 'trace-sink',
      spanId: 'turn-sub-1',
      parentSpanId: 'delegate-task:verifier:wrk_v1',
      kind: 'turn',
      name: 'model_loop',
      startedAtMs: 60
    })
    sink.onSpanEnd?.({
      traceId: 'trace-sink',
      spanId: 'step-sub-1',
      parentSpanId: 'turn-sub-1',
      kind: 'model_step',
      name: 'model_step:1',
      startedAtMs: 60,
      finishedAtMs: 140,
      durationMs: 80,
      status: 'ok',
      usage: { inputTokens: 250, outputTokens: 50, totalTokens: 300 }
    })

    // 3. Spec-critic span.
    sink.onSpanEnd?.({
      traceId: 'trace-sink',
      spanId: 'critic-1',
      providerId: 'anthropic-compatible',
      modelId: 'reviewer',
      parentSpanId: 'turn-root',
      kind: 'model_step',
      name: 'spec-critic',
      startedAtMs: 150,
      finishedAtMs: 210,
      durationMs: 60,
      status: 'ok',
      usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 }
    })

    // 4. Compaction span.
    sink.onSpanEnd?.({
      traceId: 'trace-sink',
      spanId: 'compact-1',
      kind: 'model_step',
      name: 'compaction',
      startedAtMs: 220,
      finishedAtMs: 310,
      durationMs: 90,
      status: 'ok',
      usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 }
    })

    expect(errors).toEqual([])
    expect(collector.snapshot().stepCount).toBe(4)

    const recorded = store.listBySession(sessionId)
    expect(recorded).toHaveLength(3)
    expect(recorded[0]).toMatchObject({
      sourceKind: 'subagent_step',
      role: 'verifier',
      workerId: 'wrk_v1',
      totalTokens: 300
    })
    expect(recorded[1]).toMatchObject({
      sourceKind: 'critic_step',
      providerId: 'anthropic-compatible',
      modelId: 'reviewer',
      role: 'critic',
      totalTokens: 190
    })
    expect(recorded[2]).toMatchObject({
      sourceKind: 'compaction_step',
      role: 'compaction',
      totalTokens: 600
    })

    // Closing the database must never cause the telemetry sink to throw.
    database.close()
    const failingSpan: TelemetrySpanEnd = {
      traceId: 'trace-sink',
      spanId: 'critic-after-close',
      kind: 'model_step',
      name: 'spec-critic',
      startedAtMs: 400,
      finishedAtMs: 420,
      durationMs: 20,
      status: 'ok',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
    }
    expect(() => sink.onSpanEnd?.(failingSpan)).not.toThrow()
    expect(errors).toHaveLength(1)
  })

  it('user emits permission-classifier and auto-classifier spans when recording auxiliary usage, then classifier_step aggregates separately', async () => {
    const { database, runtime } = await createSessionStore()
    const sessionId = runtime.createSession({
      title: 'classifier-usage',
      defaultProfile: TEST_PROFILE
    }).id
    const run = runtime.beginTurn({
      sessionId,
      requestId: 'req-cls-1',
      profile: TEST_PROFILE,
      userMessage,
      retry: false
    })

    const store = new AuxiliaryUsageStore(database)
    const sink = createTelemetryUsageSink({
      store,
      sessionId,
      runId: run.runId,
      providerId: TEST_PROFILE.providerId,
      modelId: TEST_PROFILE.modelId
    })

    sink.onSpanStart?.({
      traceId: 'trace-cls',
      spanId: 'turn-root',
      kind: 'turn',
      name: 'model_loop',
      startedAtMs: 0
    })

    sink.onSpanEnd?.({
      traceId: 'trace-cls',
      spanId: 'cls-1',
      parentSpanId: 'turn-root',
      kind: 'model_step',
      name: 'permission-classifier',
      startedAtMs: 10,
      finishedAtMs: 45,
      durationMs: 35,
      status: 'ok',
      usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145 }
    })

    sink.onSpanEnd?.({
      traceId: 'trace-cls',
      spanId: 'cls-2',
      parentSpanId: 'turn-root',
      kind: 'model_step',
      name: 'auto-classifier:Bash',
      startedAtMs: 50,
      finishedAtMs: 90,
      durationMs: 40,
      status: 'ok',
      usage: { inputTokens: 180, outputTokens: 30, totalTokens: 210 }
    })

    const recorded = store.listByRun(run.runId)
    expect(recorded).toHaveLength(2)
    expect(recorded[0]).toMatchObject({
      sourceKind: 'classifier_step',
      role: 'classifier',
      totalTokens: 145
    })
    expect(recorded[1]).toMatchObject({
      sourceKind: 'classifier_step',
      role: 'classifier',
      totalTokens: 210
    })

    const summary = store.summarizeByRun(run.runId)
    expect(summary.classifierTokens).toBe(355)
    expect(summary.bySource.classifier_step).toMatchObject({
      steps: 2,
      reportedSteps: 2,
      inputTokens: 300,
      outputTokens: 55,
      totalTokens: 355,
      durationMs: 75
    })
    expect(summary.subagentTokens).toBe(0)
    expect(summary.criticTokens).toBe(0)
    expect(summary.compactionTokens).toBe(0)
  })
})
