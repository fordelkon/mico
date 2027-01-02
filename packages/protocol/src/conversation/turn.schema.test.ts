import { describe, expect, it } from 'vitest'
import { decodeToolOutputDeltaData } from '../tools/output'
import { TurnStreamEventSchema } from './turn.schema'

describe('Tool output deltas', () => {
  const call = { toolCallId: 'outer', toolName: 'RunCode', stream: 'preview' }
  const paused = {
    ...call,
    delta: '',
    nestedCall: {
      toolCallId: 'inner',
      toolName: 'Bash',
      phase: 'paused_approval',
      summary: 'x'.repeat(4096)
    }
  }

  it('user waits for approval when a nested tool emits no text, then progress survives', () => {
    expect(decodeToolOutputDeltaData(paused)).toEqual(paused)
    expect(decodeToolOutputDeltaData({ ...call, delta: '' })).toBeUndefined()
    expect(
      TurnStreamEventSchema.safeParse({
        type: 'chunk',
        requestId: 'request',
        chunk: { type: 'data-tool-output-delta', data: paused }
      }).success
    ).toBe(true)
  })

  it.each([
    { ...call, delta: '' },
    { ...call, delta: 'x'.repeat(65_537) },
    { ...call, toolName: 'a'.repeat(101), delta: 'x' },
    { ...paused, nestedCall: { ...paused.nestedCall, phase: 'other' } },
    { ...paused, nestedCall: { ...paused.nestedCall, summary: 'x'.repeat(4097) } }
  ])('user receives invalid tool data when streaming, then the frame is rejected', (data) => {
    expect(decodeToolOutputDeltaData(data)).toBeUndefined()
    const event = {
      type: 'chunk',
      requestId: 'request',
      chunk: { type: 'data-tool-output-delta', data }
    }
    expect(TurnStreamEventSchema.safeParse(event).success).toBe(false)
  })
})
