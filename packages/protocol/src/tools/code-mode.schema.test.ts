import { describe, expect, it } from 'vitest'
import { hasMutatedWorkspaceFlag } from './code-mode'
import {
  CodeModeEpochPhaseSchema,
  CodeModeExecutionEventSchema,
  CodeModeInputSchema,
  CodeModeLoadoutSchema
} from './code-mode.schema'

describe('hasMutatedWorkspaceFlag', () => {
  it('user receives tool details with mutatedWorkspace true when checking mutation, then helper returns true', () => {
    expect(hasMutatedWorkspaceFlag({ mutatedWorkspace: true })).toBe(true)
    expect(hasMutatedWorkspaceFlag({ mutatedWorkspace: true, extra: 'ok' })).toBe(true)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['false flag', { mutatedWorkspace: false }],
    ['missing flag', {}],
    ['string flag', { mutatedWorkspace: 'true' }],
    ['number value', 42],
    ['string value', 'mutatedWorkspace'],
    ['array value', [true]]
  ])(
    'user receives %s when checking mutatedWorkspace flag, then helper safely returns false',
    (_label, value) => {
      expect(hasMutatedWorkspaceFlag(value)).toBe(false)
    }
  )
})

describe('code mode schemas', () => {
  it('user validates code mode input and execution events when running programs, then contracts enforce bounds and handles', () => {
    expect(CodeModeLoadoutSchema.parse('hybrid')).toBe('hybrid')
    expect(CodeModeEpochPhaseSchema.parse('replaying')).toBe('replaying')
    expect(CodeModeInputSchema.parse({ code: 'return 1 + 1', timeoutMs: 5_000 })).toEqual({
      code: 'return 1 + 1',
      timeoutMs: 5_000
    })
    expect(CodeModeInputSchema.safeParse({ code: '', timeoutMs: 5_000 }).success).toBe(false)

    const validHandle = 'a'.repeat(24)
    const completed = {
      type: 'completed' as const,
      toolCallId: 'tc-1',
      epoch: 1,
      phase: 'completed' as const,
      metrics: {
        runtimeKind: 'quickjs',
        epochsRun: 1,
        rpcCalls: 1,
        liveRpcCalls: 1,
        replayedRpcCalls: 0,
        blockedRpcCalls: 0,
        durationMs: 12,
        consoleBytes: 0,
        consoleTruncated: false,
        rawResultBytes: 10,
        selectedResultBytes: 10,
        spillHandle: validHandle
      },
      timestamp: 100
    }
    expect(CodeModeExecutionEventSchema.parse(completed)).toEqual(completed)
    expect(
      CodeModeExecutionEventSchema.safeParse({
        ...completed,
        metrics: { ...completed.metrics, spillHandle: 'not-hex' }
      }).success
    ).toBe(false)
  })
})
