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
    expect(trace.errorKind).toBeUndefined()
    expect(trace.durationMs).toBeUndefined()
  })

  it('user inspects a failed trace when errorKind and durationMs are recorded, then structured metadata round-trips', () => {
    const stored = toStoredToolTrace({
      toolCallId: 'denied-write',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'draft' },
      output: 'Blocked by policy.',
      isError: true,
      errorKind: 'denied',
      durationMs: 12.6,
      startedAt: 100,
      finishedAt: 113
    })
    const { trace } = parseToolTracePayload(JSON.stringify({ trace: stored }))
    expect(trace.status).toBe('failed')
    expect(trace.summary).toBe('Tool execution failed.')
    expect(trace.errorKind).toBe('denied')
    expect(trace.durationMs).toBe(13)

    const clamped = toStoredToolTrace({
      toolCallId: 'clamped',
      toolName: 'Bash',
      input: { command: 'ls' },
      output: 'ok',
      isError: false,
      durationMs: -4,
      startedAt: 1,
      finishedAt: 2
    })
    expect(parseToolTracePayload(JSON.stringify({ trace: clamped })).trace.durationMs).toBe(0)

    const nonFinite = toStoredToolTrace({
      toolCallId: 'nan-duration',
      toolName: 'Bash',
      input: { command: 'ls' },
      output: 'ok',
      isError: false,
      durationMs: Number.NaN,
      startedAt: 1,
      finishedAt: 2
    })
    expect(
      parseToolTracePayload(JSON.stringify({ trace: nonFinite })).trace.durationMs
    ).toBeUndefined()
  })

  it('user writes a file when structured write details are present, then summary and preview prefer details over output text', () => {
    const createdByFlag = toStoredToolTrace({
      toolCallId: 'write-flag-created',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Saved notes.md.',
      details: { created: true },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const replacedByFlag = toStoredToolTrace({
      toolCallId: 'write-flag-replaced',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Saved notes.md.',
      details: { created: false },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const createdByOp = toStoredToolTrace({
      toolCallId: 'write-op-created',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Done.',
      details: { path: 'notes.md', operation: 'created', bytesWritten: 5 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const replacedByOp = toStoredToolTrace({
      toolCallId: 'write-op-replaced',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Done.',
      details: { path: 'notes.md', operation: 'replaced', bytesWritten: 7 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyCreated = toStoredToolTrace({
      toolCallId: 'write-legacy-created',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Created notes.md.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyReplaced = toStoredToolTrace({
      toolCallId: 'write-legacy-replaced',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Replaced notes.md.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyGeneric = toStoredToolTrace({
      toolCallId: 'write-legacy-generic',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Successfully wrote notes.md.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(createdByFlag.summary).toBe('Created notes.md.')
    expect(createdByFlag.presentation).toMatchObject({ type: 'write', operation: 'created' })
    expect(replacedByFlag.summary).toBe('Replaced notes.md.')
    expect(replacedByFlag.presentation).toMatchObject({ type: 'write', operation: 'replaced' })
    expect(createdByOp.summary).toBe('Created notes.md.')
    expect(createdByOp.presentation).toMatchObject({ type: 'write', operation: 'created' })
    expect(replacedByOp.summary).toBe('Replaced notes.md.')
    expect(replacedByOp.presentation).toMatchObject({ type: 'write', operation: 'replaced' })
    expect(legacyCreated.summary).toBe('Created notes.md.')
    expect(legacyReplaced.summary).toBe('Replaced notes.md.')
    expect(legacyGeneric.summary).toBe('Wrote notes.md.')
  })

  it('user reads a file when structured read details are present, then line count comes from details before output parsing', () => {
    const singleLine = toStoredToolTrace({
      toolCallId: 'read-one',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'line 1\n\nline 2',
      details: { linesReturned: 1 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const multiLine = toStoredToolTrace({
      toolCallId: 'read-many',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'only one non-blank line',
      details: { linesReturned: 4, hasMore: true },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const emptyRead = toStoredToolTrace({
      toolCallId: 'read-empty',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: '',
      details: { linesReturned: 0 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyRead = toStoredToolTrace({
      toolCallId: 'read-legacy',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'alpha\n\nbeta\n[More content available. Use offset=4.]',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(singleLine.summary).toBe('Read 1 line.')
    expect(multiLine.summary).toBe('Read 4 lines.')
    expect(emptyRead.summary).toBe('Read 0 lines.')
    expect(legacyRead.summary).toBe('Read 2 lines.')
  })

  it('user edits a file when replacement details are present, then summary prefers replacements while preserving fallbacks', () => {
    const withDetailsAndPath = toStoredToolTrace({
      toolCallId: 'edit-details-path',
      toolName: 'Edit',
      input: { file_path: 'notes.md', old_string: 'old', new_string: 'new' },
      output: 'Successfully replaced 3 occurrence(s) in notes.md.',
      details: { path: 'notes.md', replacements: 3 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const withDetailsNoEditCount = toStoredToolTrace({
      toolCallId: 'edit-details-no-count',
      toolName: 'Edit',
      input: { file_path: 'notes.md' },
      output: 'Updated file.',
      details: { replacements: 2 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const withDetailsNoPath = toStoredToolTrace({
      toolCallId: 'edit-details-no-path',
      toolName: 'Edit',
      input: {},
      output: 'Updated file.',
      details: { replacements: 2 },
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyWithEditCount = toStoredToolTrace({
      toolCallId: 'edit-legacy-count',
      toolName: 'Edit',
      input: { file_path: 'notes.md', old_string: 'old', new_string: 'new' },
      output: 'Updated file.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyPathOnly = toStoredToolTrace({
      toolCallId: 'edit-legacy-path',
      toolName: 'Edit',
      input: { file_path: 'notes.md' },
      output: 'Updated file.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    const legacyNoPath = toStoredToolTrace({
      toolCallId: 'edit-legacy-no-path',
      toolName: 'Edit',
      input: { old_string: 'old', new_string: 'new' },
      output: 'Updated file.',
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })

    expect(withDetailsAndPath.summary).toBe('Edited notes.md · 3 changes.')
    expect(withDetailsNoEditCount.summary).toBe('Edited notes.md · 2 changes.')
    expect(withDetailsNoPath.summary).toBe('Edited file · 2 changes.')
    expect(legacyWithEditCount.summary).toBe('Edited notes.md · 1 changes.')
    expect(legacyPathOnly.summary).toBe('Edited notes.md.')
    expect(legacyNoPath.summary).toBe('Edited file.')
  })
})
