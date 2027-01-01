import { describe, expect, it } from 'vitest'
import { ensureSessionCodeModeStore } from './code-mode-state'
import { ensureSubagentTreeState } from './subagent-state'
import { SessionRuntime } from './runtime'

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
        workerId: 'worker',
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
})
