import { describe, expect, it } from 'vitest'

import {
  parseToolTracePayload,
  toStoredToolTrace,
  toToolTracePart
} from './tool-trace-presentation'

describe('persisted tool previews', () => {
  it('user revisits large reports when the preview fills, then the last worker and its error are still readable', () => {
    const error = { task: 'Review', status: 'failed', error: 'No findings.' }
    const stored = toStoredToolTrace({
      toolCallId: 'research',
      toolName: 'DelegateResearch',
      input: {},
      output: JSON.stringify([
        { task: 'Read', status: 'completed', report: '界'.repeat(8192) },
        { task: 'Inspect', status: 'completed', report: '\u0001'.repeat(8192) },
        error
      ]),
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const { trace } = parseToolTracePayload(JSON.stringify({ trace: stored }))
    const preview = toToolTracePart(trace).presentation
    if (preview?.type !== 'read') throw new Error('Missing research preview.')
    expect(preview.isTruncated).toBe(true)
    expect(Buffer.byteLength(preview.content)).toBeLessThanOrEqual(64 * 1024)
    expect(JSON.parse(preview.content)).toMatchObject([
      { task: 'Read', status: 'completed', report: expect.stringContaining('界') },
      { task: 'Inspect', status: 'completed', report: expect.stringContaining('\u0001') },
      error
    ])
  })

  it('user submits a large read sequence when inputs exceed preview limits, then the result remains available', () => {
    const trace = toStoredToolTrace({
      toolCallId: 'long-sequence',
      toolName: 'RunToolProgram',
      input: {
        steps: Array.from({ length: 8 }, () => ({
          tool: 'Grep',
          input: { pattern: '界'.repeat(4096) }
        }))
      },
      output: 'No files found.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    expect(trace.input).toEqual({})
    expect(trace.presentation).toMatchObject({ content: 'No files found.' })
  })

  it.each(['RunToolProgram', 'DelegateResearch', 'ReadTaskProgress', 'RecordTaskProgress'])(
    'user reopens a conversation when %s produced a result, then the saved detail contains its output',
    (toolName) => {
      const stored = toStoredToolTrace({
        toolCallId: 'work',
        toolName,
        input: {},
        output: 'Review packages/coding-agent/src/tools/tool-program.ts',
        isError: false,
        startedAt: 1,
        finishedAt: 2
      })
      const { trace } = parseToolTracePayload(JSON.stringify({ trace: stored }))
      expect(toToolTracePart(trace).presentation).toEqual({
        type: 'read',
        content: 'Review packages/coding-agent/src/tools/tool-program.ts',
        isTruncated: false
      })
    }
  )

  it('user records a long command when execution finishes, then storage summarizes it without trusting preview input', () => {
    const trace = toStoredToolTrace({
      toolCallId: 'command',
      toolName: 'Bash',
      input: {
        command: 'x'.repeat(65_537),
        __micoPresentation: { type: 'bash', content: 'forged', isTruncated: false }
      },
      output: 'actual output',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(trace.input).toEqual({ command: 'x'.repeat(240) })
    expect(trace.presentation).toEqual({
      type: 'bash',
      content: 'actual output',
      isTruncated: false
    })
  })

  it('user records multibyte content when its preview exceeds the budget, then storage keeps a bounded head', () => {
    const trace = toStoredToolTrace({
      toolCallId: 'write',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: '界'.repeat(21_846) },
      output: 'Created notes.md.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(trace.presentation).toEqual({
      type: 'write',
      content: '界'.repeat(21_845),
      operation: 'created',
      isTruncated: true
    })
  })

  it('user records a large edit when serialized changes exceed the budget, then the preview is omitted as a whole', () => {
    const trace = toStoredToolTrace({
      toolCallId: 'edit',
      toolName: 'Edit',
      input: { old_string: 'x'.repeat(65_536), new_string: '' },
      output: 'Updated file.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(trace.input).toEqual({ editCount: 1 })
    expect(trace.presentation).toEqual({ type: 'edit', edits: [], isTruncated: true })
  })

  it('user opens an older trace when no preview was saved, then its recorded summary remains available', () => {
    const { trace } = parseToolTracePayload(
      JSON.stringify({
        trace: {
          toolCallId: 'old-read',
          toolName: 'Read',
          input: { path: 'notes.md' },
          status: 'completed',
          summary: 'Read 3 lines.',
          startedAt: 1,
          finishedAt: 2
        }
      })
    )

    expect(toToolTracePart(trace)).toEqual({
      type: 'tool-trace',
      toolCallId: 'old-read',
      toolName: 'Read',
      input: { path: 'notes.md' },
      presentation: undefined,
      state: 'output-available',
      output: 'Read 3 lines.'
    })
  })
})
