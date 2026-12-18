import { describe, expect, it } from 'vitest'
import { TurnDisplayAssembler } from './display'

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
})
