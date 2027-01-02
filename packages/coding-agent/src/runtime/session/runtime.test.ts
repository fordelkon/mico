import { describe, expect, it, vi } from 'vitest'
import { TurnObservations } from '../../context/observations/projection-state'
import type { ObservationBackingStore } from '../../ports/session-store'
import { ensureSessionCodeModeStore } from './code-mode-state'
import { ensureSubagentTreeState } from './subagent-state'
import { resetSharedCompactionContext, SessionRuntime } from './runtime'

describe('SessionRuntime', () => {
  it('user keeps program values when compacting, then loses them on branch change', async () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')
    await ensureSessionCodeModeStore(state).set('path', 'a.ts')

    runtime.resetAfterCompaction('session-1')
    expect(await ensureSessionCodeModeStore(state).get('path')).toBe('a.ts')
    runtime.invalidateWorkspaceState('session-1')
    expect(await ensureSessionCodeModeStore(state).get('path')).toBeUndefined()
  })

  it('user resets when workers are active, then late output reaches only the host', () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')
    const { sessionAbortController } = ensureSubagentTreeState(state)
    const sink = state.subagentEventSink
    const recipients: string[] = []
    state.activeSubagentEventEmitter = () => recipients.push('turn')
    state.hostSubagentEventEmitter = () => recipients.push('host')
    const emit = (): void =>
      sink.emit({
        type: 'output_delta',
        runId: 'run',
        delta: 'x',
        timestamp: 1
      })

    runtime.resetAfterCompaction('session-1')
    emit()
    expect(sessionAbortController.signal.aborted).toBe(false)
    expect(recipients.splice(0)).toEqual(['turn', 'host'])
    runtime.resetForNewSession('session-1')
    emit()
    expect(sessionAbortController.signal.aborted).toBe(true)
    expect(recipients.splice(0)).toEqual(['host'])
    runtime.delete('session-1')
    emit()
    expect(recipients).toEqual([])
  })

  it('user dismisses SaveSkill when compacting or resetting, then quiet mode survives compaction and clears on reset', () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')
    expect(state.skillExtractionDismissed).toBe(false)

    state.skillExtractionDismissed = true
    runtime.resetAfterCompaction('session-1')
    expect(runtime.get('session-1')?.skillExtractionDismissed).toBe(true)

    runtime.resetForNewSession('session-1')
    expect(runtime.get('session-1')?.skillExtractionDismissed).toBe(false)

    runtime.forTurn('session-1').skillExtractionDismissed = true
    runtime.delete('session-1')
    expect(runtime.forTurn('session-1').skillExtractionDismissed).toBe(false)
  })

  it('user compacts mid-turn when active session state exists, then working context resets while ongoing turn state persists', () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')
    const blobs = new Map<string, string>()
    const pinHandles = vi.fn<(handles: ReadonlySet<string>, checkpointId: string) => number>(
      (handles) => {
        for (const handle of blobs.keys()) {
          if (!handles.has(handle)) blobs.delete(handle)
        }
        return handles.size
      }
    )
    const backingStore: ObservationBackingStore = {
      get: (handle) => blobs.get(handle),
      has: (handle) => blobs.has(handle),
      put: (handle, text) => {
        blobs.set(handle, text)
      },
      pinHandles
    }
    const observations = new TurnObservations(backingStore)
    const retainedHandle = observations.storeExternal('kept evidence')
    const evictedHandle = observations.storeExternal('evicted evidence')

    state.observations = observations
    state.loadedScopedGuidanceKeys.add('packages/app/AGENTS.md')
    state.latchedScopedGuidance.push({
      insertAt: 2,
      message: { role: 'user', parts: [{ type: 'text', text: 'Scoped guidance.' }] }
    })
    state.activeFolds.push({
      spanKey: 'span-1',
      gist: 'Summarized earlier read.',
      coveredToolCallIds: ['call-1']
    })
    state.workspaceGeneration = 3
    state.lastReportedInputTokens = 24_000
    state.lastReclaimedObservationTokens = 4_000
    state.planFence.replanCount = 1
    state.planFence.driftBlockedSinceRecord = true
    state.planFence.knownSelfModifiedHashes.set('src/app.ts', 'sha-1')
    state.stepsSinceLastVerify = 4
    state.modelStepCount = 7
    state.lastStepAtMs = 1_700_000_000_000
    state.mutatedCodeModeCallIds.add('cm-1')
    state.lastEstimatedInputTokens = 18_000
    state.lastCacheHitRate = 0.75
    const originalAnchors = state.anchors
    const originalHotCache = {
      systemPrompt: 'sys',
      cacheRetention: 'short' as const,
      sessionId: 'session-1'
    }
    state.hotCacheContext = originalHotCache

    resetSharedCompactionContext(state, {
      retainedHandles: [retainedHandle],
      checkpointEventId: 'ckpt-mid-1'
    })

    expect(state.loadedScopedGuidanceKeys.size).toBe(0)
    expect(state.latchedScopedGuidance).toEqual([])
    expect(state.activeFolds).toEqual([])
    expect(pinHandles).toHaveBeenCalledWith(new Set([retainedHandle]), 'ckpt-mid-1')
    expect(observations.get(retainedHandle)).toBe('kept evidence')
    expect(observations.get(evictedHandle)).toBeUndefined()
    expect(state.workspaceGeneration).toBe(4)
    expect(state.lastReportedInputTokens).toBeUndefined()
    expect(state.lastReclaimedObservationTokens).toBeUndefined()

    expect(state.planFence.replanCount).toBe(1)
    expect(state.planFence.driftBlockedSinceRecord).toBe(true)
    expect(state.planFence.knownSelfModifiedHashes.get('src/app.ts')).toBe('sha-1')
    expect(state.stepsSinceLastVerify).toBe(4)
    expect(state.modelStepCount).toBe(7)
    expect(state.lastStepAtMs).toBe(1_700_000_000_000)
    expect(state.mutatedCodeModeCallIds.has('cm-1')).toBe(true)
    expect(state.anchors).toBe(originalAnchors)
    expect(state.hotCacheContext).toBe(originalHotCache)
    expect(state.lastEstimatedInputTokens).toBe(18_000)
    expect(state.lastCacheHitRate).toBe(0.75)
  })

  it('user escalates or resets session sensitivity when running a session, then privateDataRead derives live from sensitivityTier', () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')

    expect(state.sensitivityTier).toBe('none')
    expect(state.privateDataRead).toBe(false)
    expect(Object.keys(state)).toContain('privateDataRead')
    expect(Object.getOwnPropertyDescriptor(state, 'privateDataRead')?.enumerable).toBe(true)

    state.sensitivityTier = 'workspace_source'
    expect(state.privateDataRead).toBe(true)

    state.sensitivityTier = 'sensitive_secret'
    expect(state.privateDataRead).toBe(true)

    state.sensitivityTier = 'none'
    expect(state.privateDataRead).toBe(false)

    state.sensitivityTier = 'sensitive_secret'
    expect(state.privateDataRead).toBe(true)
    runtime.resetForNewSession('session-1')
    expect(state.sensitivityTier).toBe('none')
    expect(state.privateDataRead).toBe(false)
  })
})
