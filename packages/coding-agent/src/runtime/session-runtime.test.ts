import { describe, expect, it } from 'vitest'
import { SessionRuntime } from './session-runtime'

describe('SessionRuntime skill extraction dismissal state', () => {
  it('user dismisses SaveSkill when compacting or resetting, then quiet mode survives compaction and clears on reset', () => {
    const runtime = new SessionRuntime()
    const state = runtime.forTurn('session-1')
    expect(state.skillExtractionDismissed).toBe(false)

    state.skillExtractionDismissed = true
    runtime.reset('session-1')
    expect(runtime.get('session-1')?.skillExtractionDismissed).toBe(true)

    runtime.resetForNewSession('session-1')
    expect(runtime.get('session-1')?.skillExtractionDismissed).toBe(false)

    runtime.forTurn('session-1').skillExtractionDismissed = true
    runtime.delete('session-1')
    expect(runtime.forTurn('session-1').skillExtractionDismissed).toBe(false)
  })
})
