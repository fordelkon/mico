import type { JsonObject, JsonValue } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'

import {
  parseToolTracePayload,
  toStoredToolTrace,
  toToolTracePart
} from './tool-trace-presentation'

describe('persisted tool previews', () => {
  it('user revisits a wait when live updates fill the preview, then each message keeps its sender', () => {
    const pending = Array.from({ length: 8 }, (_, index) => ({
      runId: `worker-${index}`,
      role: 'coder',
      state: 'running'
    }))
    const messages = pending.flatMap(({ runId }) =>
      Array.from({ length: 4 }, (_, index) => ({ runId, message: `${index} ${'界'.repeat(1022)}` }))
    )
    const { presentation } = toStoredToolTrace({
      toolCallId: 'wait',
      toolName: 'WaitAgents',
      input: { runIds: pending.map(({ runId }) => runId) },
      output: JSON.stringify({ completed: [], pending, messages, timedOut: false }),
      isError: false,
      startedAt: 1,
      finishedAt: 2
    })
    if (presentation?.type !== 'read') throw new Error('Missing wait preview.')
    expect(Buffer.byteLength(presentation.content)).toBeLessThanOrEqual(64 * 1024)
    expect(JSON.parse(presentation.content)).toMatchObject({
      pending,
      messages: messages.map(({ runId, message }) => ({
        runId,
        message: expect.stringContaining(message.slice(0, 3))
      }))
    })
  })

  it.each(['SpawnAgent', 'WaitAgents'])(
    'user revisits %s when reports overflow, then all workers and errors remain visible',
    (toolName) => {
      const runs = [
        {
          runId: 'r1',
          role: 'explorer',
          state: 'completed',
          summary: '界'.repeat(2400),
          structuredOutput: { findings: 'x'.repeat(80_000) }
        },
        { runId: 'r2', role: 'verifier', state: 'failed', error: '\u0001'.repeat(12_000) },
        { runId: 'r3', role: 'coder', state: 'waiting_merge', summary: 'Ready for review.' }
      ]
      const launchErrors = [{ index: 1, role: 'planner', error: 'Cannot register worker' }]
      const pending = [{ runId: 'r4', role: 'planner', state: 'running' }]
      const output = JSON.stringify(
        toolName === 'SpawnAgent'
          ? { runs, launchErrors }
          : { completed: runs, pending, timedOut: true }
      )
      const stored = toStoredToolTrace({
        toolCallId: 'batch',
        toolName,
        input: {},
        output,
        isError: false,
        startedAt: 1,
        finishedAt: 2
      })
      const { trace } = parseToolTracePayload(JSON.stringify({ trace: stored }))
      const preview = toToolTracePart(trace).presentation
      if (preview?.type !== 'read') throw new Error('Missing worker preview.')
      expect(preview.isTruncated).toBe(true)
      expect(Buffer.byteLength(preview.content)).toBeLessThanOrEqual(64 * 1024)
      const expected = [
        { runId: 'r1', summary: expect.stringContaining('界') },
        { runId: 'r2', state: 'failed', error: expect.stringContaining('\u0001') },
        { runId: 'r3', state: 'waiting_merge', summary: 'Ready for review.' }
      ]
      expect(JSON.parse(preview.content)).toMatchObject(
        toolName === 'SpawnAgent'
          ? { runs: expected, launchErrors }
          : { completed: expected, pending, timedOut: true }
      )
    }
  )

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

  it.each<{
    label: string
    toolName: string
    input: JsonObject
    output: string
    details?: JsonValue
    summary: string
    operation: 'created' | 'replaced' | 'unknown'
  }>([
    {
      label: 'write created flag',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Saved notes.md.',
      details: { created: true },
      summary: 'Created notes.md.',
      operation: 'created'
    },
    {
      label: 'write replaced flag',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Saved notes.md.',
      details: { created: false },
      summary: 'Replaced notes.md.',
      operation: 'replaced'
    },
    {
      label: 'write operation created',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Done.',
      details: { path: 'notes.md', operation: 'created', bytesWritten: 5 },
      summary: 'Created notes.md.',
      operation: 'created'
    },
    {
      label: 'write operation replaced',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Done.',
      details: { path: 'notes.md', operation: 'replaced', bytesWritten: 7 },
      summary: 'Replaced notes.md.',
      operation: 'replaced'
    },
    {
      label: 'write legacy created text',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'hello' },
      output: 'Created notes.md.',
      details: undefined,
      summary: 'Created notes.md.',
      operation: 'created'
    },
    {
      label: 'write legacy replaced text',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Replaced notes.md.',
      details: undefined,
      summary: 'Replaced notes.md.',
      operation: 'replaced'
    },
    {
      label: 'write legacy generic text',
      toolName: 'Write',
      input: { file_path: 'notes.md', content: 'updated' },
      output: 'Successfully wrote notes.md.',
      details: undefined,
      summary: 'Wrote notes.md.',
      operation: 'unknown'
    }
  ])(
    'user writes a file when $label is stored, then summary and preview operation match',
    ({ label, toolName, input, output, details, summary, operation }) => {
      const stored = toStoredToolTrace({
        toolCallId: label,
        toolName,
        input,
        output,
        details,
        isError: false,
        startedAt: 1,
        finishedAt: 2
      })
      expect(stored.summary).toBe(summary)
      expect(stored.presentation).toMatchObject({ type: 'write', operation })
    }
  )

  it.each<{
    label: string
    toolName: string
    input: JsonObject
    output: string
    details?: JsonValue
    summary: string
  }>([
    {
      label: 'Read single line detail',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'line 1\n\nline 2',
      details: { linesReturned: 1 },
      summary: 'Read 1 line.'
    },
    {
      label: 'Read multi-line detail',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'only one non-blank line',
      details: { linesReturned: 4, hasMore: true },
      summary: 'Read 4 lines.'
    },
    {
      label: 'Read zero lines detail',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: '',
      details: { linesReturned: 0 },
      summary: 'Read 0 lines.'
    },
    {
      label: 'Read legacy output parsing',
      toolName: 'Read',
      input: { file_path: 'notes.md' },
      output: 'alpha\n\nbeta\n[More content available. Use offset=4.]',
      details: undefined,
      summary: 'Read 2 lines.'
    },
    {
      label: 'Edit details with path and replacements',
      toolName: 'Edit',
      input: { file_path: 'notes.md', old_string: 'old', new_string: 'new' },
      output: 'Successfully replaced 3 occurrence(s) in notes.md.',
      details: { path: 'notes.md', replacements: 3 },
      summary: 'Edited notes.md · 3 changes.'
    },
    {
      label: 'Edit details without old_string count',
      toolName: 'Edit',
      input: { file_path: 'notes.md' },
      output: 'Updated file.',
      details: { replacements: 2 },
      summary: 'Edited notes.md · 2 changes.'
    },
    {
      label: 'Edit details without path',
      toolName: 'Edit',
      input: {},
      output: 'Updated file.',
      details: { replacements: 2 },
      summary: 'Edited file · 2 changes.'
    },
    {
      label: 'Edit legacy with editCount',
      toolName: 'Edit',
      input: { file_path: 'notes.md', old_string: 'old', new_string: 'new' },
      output: 'Updated file.',
      details: undefined,
      summary: 'Edited notes.md · 1 changes.'
    },
    {
      label: 'Edit legacy with path only',
      toolName: 'Edit',
      input: { file_path: 'notes.md' },
      output: 'Updated file.',
      details: undefined,
      summary: 'Edited notes.md.'
    },
    {
      label: 'Edit legacy without path',
      toolName: 'Edit',
      input: { old_string: 'old', new_string: 'new' },
      output: 'Updated file.',
      details: undefined,
      summary: 'Edited file.'
    }
  ])(
    'user stores $label when summarizing tool trace, then summary prefers details and preserves fallbacks',
    ({ label, toolName, input, output, details, summary }) => {
      const stored = toStoredToolTrace({
        toolCallId: label,
        toolName,
        input,
        output,
        details,
        isError: false,
        startedAt: 1,
        finishedAt: 2
      })
      expect(stored.summary).toBe(summary)
    }
  )

  it.each<{
    label: string
    toolName: string
    details?: JsonValue
    output: string
    summary: string
  }>([
    {
      label: 'SpawnAgent single settled run',
      toolName: 'SpawnAgent',
      details: {
        runs: [
          { runId: 'r1', workerId: 'w1', role: 'explorer', state: 'completed', status: 'settled' }
        ]
      },
      output: '{}',
      summary: 'Spawned explorer agent · completed.'
    },
    {
      label: 'SpawnAgent background run',
      toolName: 'SpawnAgent',
      details: {
        runs: [
          {
            runId: 'r1',
            workerId: 'w1',
            role: 'coder',
            state: 'running',
            status: 'running_in_background'
          }
        ]
      },
      output: '{}',
      summary: 'Spawned coder agent in background.'
    },
    {
      label: 'SpawnAgent promoted run',
      toolName: 'SpawnAgent',
      details: {
        runs: [
          {
            runId: 'r1',
            workerId: 'w1',
            role: 'verifier',
            state: 'running',
            status: 'running_in_background',
            promotedToBackground: true
          }
        ]
      },
      output: '{}',
      summary: 'Promoted verifier agent to background.'
    },
    {
      label: 'SpawnAgent partial launch',
      toolName: 'SpawnAgent',
      output: JSON.stringify({
        runs: [{ role: 'explorer', state: 'completed', status: 'settled' }],
        launchErrors: [{ index: 0, role: 'planner', error: 'Cannot register worker' }]
      }),
      summary: 'Started 1 of 2 agents · 1 failed to start.'
    },
    {
      label: 'SpawnAgent parallel batch with failure',
      toolName: 'SpawnAgent',
      output: JSON.stringify({
        runs: [
          { role: 'explorer', state: 'completed', status: 'settled' },
          { role: 'verifier', state: 'failed', status: 'settled' }
        ]
      }),
      summary: 'Spawned 2 agents · 1 completed, 1 failed.'
    },
    {
      label: 'SendAgent steered',
      toolName: 'SendAgent',
      details: { role: 'explorer', delivery: 'steered', state: 'running' },
      output: '{}',
      summary: 'Steered explorer agent · running.'
    },
    {
      label: 'SendAgent resumed',
      toolName: 'SendAgent',
      details: { role: 'planner', delivery: 'resumed', state: 'completed' },
      output: '{}',
      summary: 'Resumed planner agent · completed.'
    },
    {
      label: 'WaitAgents all settled',
      toolName: 'WaitAgents',
      details: { completed: [{ runId: 'r1' }, { runId: 'r2' }], pending: [], timedOut: false },
      output: '{}',
      summary: 'Waited for 2 agents · all settled.'
    },
    {
      label: 'WaitAgents timed out',
      toolName: 'WaitAgents',
      details: { completed: [{ runId: 'r1' }], pending: [{ runId: 'r2' }], timedOut: true },
      output: '{}',
      summary: 'Waited for agents · 1 settled, 1 pending (timed out).'
    },
    {
      label: 'StopAgent wrap_up',
      toolName: 'StopAgent',
      details: { workerId: 'wrk_exp_1', mode: 'wrap_up', state: 'partial_budget' },
      output: '{}',
      summary: 'Wrapped up agent (wrk_exp_1) · partial_budget.'
    },
    {
      label: 'StopAgent abort with worktree discard',
      toolName: 'StopAgent',
      details: {
        workerId: 'wrk_cod_1',
        mode: 'abort',
        state: 'discarded',
        worktreeDiscarded: true
      },
      output: '{}',
      summary: 'Stopped agent (wrk_cod_1) · discarded (worktree discarded).'
    }
  ])(
    'user reviews $label when subagent tool finishes, then trace summary is crisp and structured',
    ({ label, toolName, details, output, summary }) => {
      const stored = toStoredToolTrace({
        toolCallId: label,
        toolName,
        input: {},
        output,
        details,
        isError: false,
        startedAt: 1,
        finishedAt: 2
      })
      expect(stored.summary).toBe(summary)
      expect(stored.presentation).toEqual({
        type: 'read',
        content: output,
        isTruncated: false
      })
    }
  )

  it('user runs RunCode when persisting tool trace, then code input code-program preview and rpc summary round-trip cleanly', () => {
    const stored = toStoredToolTrace({
      toolCallId: 'rc-trace-1',
      toolName: 'RunCode',
      input: { code: 'const x = await tools.read({ file_path: "a.ts" }); return x.linesReturned;' },
      output: '12',
      details: { rpcCalls: 3, estimatedTokensSaved: 420 },
      isError: false,
      startedAt: 10,
      finishedAt: 25
    })
    const { trace } = parseToolTracePayload(JSON.stringify({ trace: stored }))
    expect(trace.input.code).toContain('tools.read')
    expect(trace.summary).toBe('Ran code · 3 calls.')
    expect(toToolTracePart(trace).presentation).toEqual({
      type: 'code-program',
      content: '12',
      isTruncated: false
    })
  })
})
