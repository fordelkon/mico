import { describe, expect, it } from 'vitest'
import { restoreInterruptedReply, TurnDisplayAssembler } from './display'
import { toStoredToolTrace } from './tool-trace'

const trace = (output: string) => ({
  toolCallId: 'same',
  toolName: 'Glob',
  input: {},
  output,
  isError: false,
  startedAt: 1,
  finishedAt: 2
})
describe('TurnDisplayAssembler', () => {
  it('user sees a reply when a worker wakes the parent, then the report starts a paragraph', () => {
    const assembler = new TurnDisplayAssembler(1000)
    const chunk = (delta: string, id = 'report') =>
      assembler.observeChunk({ type: 'text-delta', id, delta })
    chunk('Checking.', 'progress')
    assembler.continueAfterWorkerUpdate()
    expect(chunk('Review')).toMatchObject({ delta: '\n\nReview' })
    chunk(' complete.')
    expect(assembler.buildMessage('complete')?.parts).toEqual([
      { type: 'text', text: 'Checking.\n\nReview complete.' }
    ])
  })
  it('user sees reused stream IDs when a tool separates replies, then the saved text stays in execution order', () => {
    const assembler = new TurnDisplayAssembler(1000)
    assembler.observeChunk({ type: 'text-delta', id: 'text', delta: 'Before' })
    assembler.observeChunk({
      type: 'tool-input-available',
      toolCallId: 'same',
      toolName: 'Glob',
      input: {},
      dynamic: true
    })
    assembler.recordTrace(trace('result'))
    assembler.observeChunk({ type: 'text-delta', id: 'text', delta: 'After' })
    expect(assembler.buildMessage('complete')?.parts).toMatchObject([
      { text: 'Before' },
      { output: 'result' },
      { text: 'After' }
    ])
  })
  it('user sees a repeated call identity when two steps settle, then each position keeps its own result', () => {
    const assembler = new TurnDisplayAssembler(1000)
    assembler.observeChunk({
      type: 'tool-input-available',
      toolCallId: 'same',
      toolName: 'Glob',
      input: {},
      dynamic: true
    })
    assembler.recordTrace(trace('first'))
    assembler.observeChunk({
      type: 'tool-input-available',
      toolCallId: 'same',
      toolName: 'Glob',
      input: {},
      dynamic: true
    })
    assembler.recordTrace(trace('second'))
    expect(assembler.buildMessage('stopped')?.parts).toMatchObject([
      { output: 'first' },
      { output: 'second' }
    ])
  })
  it('user restores an interrupted reply when parallel calls settle in reverse, then both displays keep call order', () => {
    const assembler = new TurnDisplayAssembler(1000)
    const first = { ...trace('first'), toolCallId: 'a' }
    const second = { ...trace('second'), toolCallId: 'b' }
    for (const { toolCallId, toolName, input } of [first, second]) {
      assembler.observeChunk({ type: 'tool-input-available', toolCallId, toolName, input })
    }
    assembler.recordTrace(second)
    assembler.recordTrace(first)
    const stopped = assembler.buildMessage('stopped')
    expect(stopped?.parts).toMatchObject([{ output: 'first' }, { output: 'second' }])
    const restored = restoreInterruptedReply([
      {
        role: 'assistant',
        parts: [first, second].map(({ toolCallId, toolName }) => ({
          type: 'tool-call' as const,
          toolCallId,
          toolName,
          argumentsJson: '{}'
        }))
      },
      toStoredToolTrace(second),
      toStoredToolTrace(first)
    ])
    expect(restored).toEqual(stopped)
  })
  it('user receives invalid arguments when a tool call finishes, then its failure appears in the saved transcript', () => {
    const assembler = new TurnDisplayAssembler(1000)
    assembler.observeChunk({
      type: 'tool-input-error',
      toolCallId: 'same',
      toolName: 'Glob',
      input: '{bad',
      errorText: 'Invalid JSON',
      dynamic: true
    })
    assembler.recordTrace({ ...trace('Invalid JSON'), isError: true })
    expect(assembler.buildMessage('stopped')?.parts).toMatchObject([
      { type: 'tool-trace', state: 'output-error', errorText: 'Tool execution failed.' }
    ])
  })

  it('user streams assistant text past maxAssistantTextChars when assembling display, then overflow truncates with an ellipsis', () => {
    const assembler = new TurnDisplayAssembler(6)
    expect(assembler.observeChunk({ type: 'text-delta', id: 'p1', delta: 'abcd' })).toEqual({
      type: 'text-delta',
      id: 'p1',
      delta: 'abcd'
    })
    expect(assembler.observeChunk({ type: 'text-delta', id: 'p1', delta: 'efgh' })).toEqual({
      type: 'text-delta',
      id: 'p1',
      delta: 'e\u2026'
    })
    expect(assembler.observeChunk({ type: 'text-delta', id: 'p1', delta: 'ignored' })).toBeNull()
    expect(assembler.buildMessage('complete')).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: 'abcde\u2026' }],
      metadata: { completionState: 'complete' }
    })
  })

  it('user streams a chunk exactly filling maxAssistantTextChars when more text follows, then later deltas drop without an ellipsis', () => {
    const assembler = new TurnDisplayAssembler(6)
    expect(assembler.observeChunk({ type: 'text-delta', id: 'p1', delta: 'abcdef' })).toEqual({
      type: 'text-delta',
      id: 'p1',
      delta: 'abcdef'
    })
    expect(assembler.observeChunk({ type: 'text-delta', id: 'p1', delta: 'g' })).toBeNull()
    expect(assembler.buildMessage('complete')).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: 'abcdef' }],
      metadata: { completionState: 'complete' }
    })
  })

  it('user finishes or stops when no assistant parts arrived, then complete persists an empty text part and stopped returns undefined', () => {
    const assembler = new TurnDisplayAssembler(1000)
    expect(assembler.buildMessage('stopped')).toBeUndefined()
    expect(assembler.buildMessage('complete')).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: '' }],
      metadata: { completionState: 'complete' }
    })
  })
})
