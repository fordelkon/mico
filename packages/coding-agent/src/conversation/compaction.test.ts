import {
  type ChatProvider,
  type ProviderStreamPart,
  providerFinish,
  ProviderError
} from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import type { ExecutionProfileSnapshot } from '../contracts'
import { SessionCompactor } from './compaction'
import { toProviderCheckpointContext } from './provider-messages'

type Dependencies = ConstructorParameters<typeof SessionCompactor>[0]
const sessionId = 'session'
const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'model',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'default',
  configurationDigest: 'configuration'
}

async function* summaryStream(text = 'Summary.'): AsyncIterable<ProviderStreamPart> {
  yield { type: 'text-delta', id: 'summary', delta: text }
  yield providerFinish({ reason: 'stop' })
}

async function* rejectedStream(): AsyncIterable<ProviderStreamPart> {
  yield providerFinish({ reason: 'length' })
}

function setup(options: { stream?: ChatProvider['stream']; maxSummaryChars?: number } = {}) {
  // The host supplies source snapshots and synchronous persistence acknowledgements.
  // Storage, digest generation and checkpoint replay are verified by the desktop suite.
  const runtime = {
    beginCompaction: vi.fn<Dependencies['runtime']['beginCompaction']>(),
    endCompaction: vi.fn<Dependencies['runtime']['endCompaction']>(),
    getCompactionSource: vi.fn<Dependencies['runtime']['getCompactionSource']>(() => ({
      throughSequence: 4,
      sourceDigest: 'source',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect the failing test' }] }]
    })),
    getLatestCheckpointCoverage: vi.fn<Dependencies['runtime']['getLatestCheckpointCoverage']>(
      () => 0
    ),
    getDefaultProfile: vi.fn<Dependencies['runtime']['getDefaultProfile']>(() => profile),
    acceptContextCheckpoint: vi.fn<Dependencies['runtime']['acceptContextCheckpoint']>(() => {
      throw new Error('This rejected or cancelled summary must not create a checkpoint.')
    }),
    recordCompactionNotice: vi.fn<Dependencies['runtime']['recordCompactionNotice']>()
  } satisfies Dependencies['runtime']
  const stream = vi.fn<ChatProvider['stream']>(options.stream ?? (async () => rejectedStream()))
  const provider: ChatProvider = { stream, getModelCapabilities: async () => null }
  const modelProfile = {
    resolveForSession: vi.fn<Dependencies['modelProfile']['resolveForSession']>(() => ({
      provider,
      modelEntryId: profile.modelEntryId,
      configuration: { provider: 'ollama', baseUrl: 'http://localhost:11434', modelId: 'qwen3' }
    })),
    toProfile: vi.fn<Dependencies['modelProfile']['toProfile']>(
      (_configuration, _modelEntryId, thinkingEffort) => ({ ...profile, thinkingEffort })
    )
  } satisfies Dependencies['modelProfile']
  const compactor = new SessionCompactor({
    runtime,
    modelProfile,
    maxSummaryChars: options.maxSummaryChars
  })
  return { compactor, runtime, stream }
}

describe('SessionCompactor', () => {
  it('user requests a summary when no turns are completed, then the request is refused directly', async () => {
    const { compactor, runtime, stream } = setup()
    runtime.getCompactionSource.mockReturnValue(null)

    await expect(compactor.compact(sessionId)).rejects.toThrow(/no completed turns/i)

    expect(stream).not.toHaveBeenCalled()
    expect(runtime.recordCompactionNotice).not.toHaveBeenCalled()
    expect(runtime.endCompaction).toHaveBeenCalledWith(sessionId)
  })

  it('user summarizes completed history when a model rejects output, then a dedicated request yields a rejection notice', async () => {
    const { compactor, runtime, stream } = setup()

    await expect(compactor.compact(sessionId)).resolves.toMatchObject({ status: 'failed' })

    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0][0]).toMatchObject({
      thinkingEffort: 'none',
      signal: expect.any(AbortSignal),
      messages: [
        { role: 'system', parts: [{ type: 'text', text: expect.stringContaining('checkpoint') }] },
        {
          role: 'user',
          parts: [{ type: 'text', text: expect.stringContaining('Inspect the failing test') }]
        }
      ]
    })
    expect(stream.mock.calls[0][0].tools).toBeUndefined()
    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith({
      sessionId,
      coverage: { throughSequence: 4 },
      sourceDigest: 'source',
      reason: 'rejected',
      message: expect.stringContaining('summary')
    })
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
  })

  it('user receives a summary when it exceeds the length bound, then the overlong output is rejected', async () => {
    const { compactor, runtime } = setup({
      maxSummaryChars: 10,
      stream: async () => summaryStream('a'.repeat(40))
    })

    await expect(compactor.compact(sessionId)).resolves.toMatchObject({ status: 'failed' })

    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'rejected' })
    )
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
  })

  it('user summarizes several batches when a later request fails, then provisional progress never becomes a checkpoint', async () => {
    let requests = 0
    const { compactor, runtime } = setup({
      stream: async () => {
        requests += 1
        if (requests === 2) throw new Error('Provider unavailable during the next batch.')
        return summaryStream('Provisional checkpoint.')
      }
    })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 4,
      sourceDigest: 'source',
      messages: [{ role: 'user', parts: [{ type: 'text', text: '界'.repeat(80_000) }] }]
    })

    await expect(compactor.compact(sessionId)).resolves.toMatchObject({
      status: 'failed',
      message: 'Provider unavailable during the next batch.'
    })
    expect(requests).toBe(2)
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'failed', coverage: { throughSequence: 4 } })
    )
  })

  it('user compacts unchanged history when its checkpoint covers every turn, then no model request is spent', async () => {
    const { compactor, runtime, stream } = setup()
    runtime.getLatestCheckpointCoverage.mockReturnValue(4)
    await expect(compactor.compact(sessionId)).rejects.toThrow(/no new completed turns/i)
    expect(stream).not.toHaveBeenCalled()
    expect(runtime.recordCompactionNotice).not.toHaveBeenCalled()
    expect(runtime.endCompaction).toHaveBeenCalledWith(sessionId)
  })

  it('user compacts when a large provisional checkpoint precedes overflow, then smaller requests retain it and cover the remaining log', async () => {
    const previous = '进'.repeat(7_000)
    const output = '验'.repeat(5_000)
    const delivered: string[] = []
    const { compactor, runtime, stream } = setup({
      stream: async ({ messages }) => {
        const source = messages[1].parts[0]
        if (source.type !== 'text') throw new Error('Expected evidence.')
        if (!source.text.includes('<previous-checkpoint>')) return summaryStream(previous)
        if (source.text.length > 10_500) throw new ProviderError('context_overflow')
        delivered.push(source.text)
        return summaryStream(previous)
      }
    })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 4,
      sourceDigest: 'source',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: '史'.repeat(29_000) }] },
        { role: 'assistant', parts: [{ type: 'text', text: output }] }
      ]
    })
    runtime.acceptContextCheckpoint.mockReturnValue({ checkpointEventId: 'checkpoint' })

    await expect(compactor.compact(sessionId)).resolves.toMatchObject({ status: 'accepted' })

    expect(stream.mock.calls.length).toBeGreaterThan(delivered.length + 1)
    expect(delivered.length).toBeGreaterThan(1)
    for (const batch of delivered) expect(batch).toContain(previous)
    expect(delivered.flatMap((batch) => batch.match(/验+/gu) ?? []).join('')).toBe(output)
    expect(runtime.acceptContextCheckpoint).toHaveBeenCalledOnce()
  })

  it.each([
    { size: 80_000, requests: 5 },
    { size: 10, requests: 1 }
  ])(
    'user summarizes $size characters when every request overflows, then attempts stop at $requests',
    async ({ size, requests }) => {
      const { compactor, runtime, stream } = setup({
        stream: async () => {
          throw new ProviderError('context_overflow')
        }
      })
      runtime.getCompactionSource.mockReturnValue({
        throughSequence: 4,
        sourceDigest: 'source',
        messages: [{ role: 'user', parts: [{ type: 'text', text: '界'.repeat(size) }] }]
      })
      await expect(compactor.compact(sessionId)).resolves.toMatchObject({ status: 'failed' })
      expect(stream).toHaveBeenCalledTimes(requests)
      expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
      expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
        expect.objectContaining({ coverage: { throughSequence: 4 }, sourceDigest: 'source' })
      )
    }
  )

  it('user replaces a base summary when raw events stay unchanged, then the stale generated summary is discarded', async () => {
    const released = Promise.withResolvers<AsyncIterable<ProviderStreamPart>>()
    const { compactor, runtime } = setup({ stream: () => released.promise })
    const pending = compactor.compact(sessionId)
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 4,
      sourceDigest: 'source',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Revised base checkpoint.' }] }]
    })
    released.resolve(summaryStream())
    await expect(pending).resolves.toMatchObject({ status: 'failed' })
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'source_changed' })
    )
  })

  it('user changes the session model when a summary runs, then no further history reaches the old model', async () => {
    const released = Promise.withResolvers<AsyncIterable<ProviderStreamPart>>()
    const { compactor, runtime, stream } = setup({ stream: () => released.promise })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 4,
      sourceDigest: 'source',
      messages: [{ role: 'user', parts: [{ type: 'text', text: '界'.repeat(80_000) }] }]
    })

    const pending = compactor.compact(sessionId)
    runtime.getDefaultProfile.mockReturnValue({ ...profile, modelEntryId: 'other' })
    released.resolve(summaryStream())

    await expect(pending).resolves.toMatchObject({ status: 'failed' })
    expect(stream).toHaveBeenCalledOnce()
    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'profile_changed' })
    )
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
  })

  it('user cancels a summary when it is streaming, then cancellation wins over the pending output', async () => {
    const started = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const { compactor, runtime } = setup({
      stream: async () =>
        (async function* () {
          yield { type: 'text-delta' as const, id: 'summary', delta: 'Partial.' }
          started.resolve()
          await released.promise
          yield providerFinish({ reason: 'stop' })
        })()
    })

    const pending = compactor.compact(sessionId)
    await started.promise
    const cancellation = compactor.cancel(sessionId)
    released.resolve()
    await cancellation

    await expect(pending).resolves.toEqual({ status: 'cancelled' })
    expect(runtime.recordCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'cancelled' })
    )
    expect(runtime.acceptContextCheckpoint).not.toHaveBeenCalled()
  })

  it('user starts two summaries when one session is selected, then the second request is refused', async () => {
    const released = Promise.withResolvers<AsyncIterable<ProviderStreamPart>>()
    const { compactor, stream } = setup({ stream: () => released.promise })

    const pending = compactor.compact(sessionId)
    await expect(compactor.compact(sessionId)).rejects.toThrow(/already running/i)
    released.resolve(rejectedStream())
    await pending

    expect(stream).toHaveBeenCalledOnce()
  })

  it('user restarts when a rejected summary finishes, then the next summary starts immediately after await', async () => {
    const { compactor, stream } = setup()

    await compactor.compact(sessionId)
    await expect(compactor.compact(sessionId)).resolves.toMatchObject({ status: 'failed' })

    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('user quits when one notice failed and another is pending, then drain waits and reports both failures once', async () => {
    const released = Promise.withResolvers<AsyncIterable<ProviderStreamPart>>()
    const { compactor, runtime, stream } = setup()
    runtime.recordCompactionNotice.mockImplementation(() => {
      throw new Error('notice persistence failed')
    })
    await expect(compactor.compact(sessionId)).rejects.toThrow('notice persistence failed')
    stream.mockImplementation(() => released.promise)
    const pending = compactor.compact('second')
    compactor.dispose()
    let settled = false
    const draining = compactor
      .drain()
      .catch((error: Error) => error)
      .finally(() => {
        settled = true
      })
    await Promise.resolve()
    expect(settled).toBe(false)
    released.resolve(summaryStream())

    await expect(pending).rejects.toThrow('notice persistence failed')
    const failure = await draining
    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('Expected persistence failures.')
    expect(failure.errors.map((error: Error) => error.message)).toEqual([
      'notice persistence failed',
      'notice persistence failed'
    ])
    await expect(compactor.drain()).resolves.toBeUndefined()
  })

  it('user retries when notice storage keeps failing, then drain reports the total with bounded samples once', async () => {
    const { compactor, runtime } = setup()
    runtime.recordCompactionNotice.mockImplementation(() => {
      throw new Error('repeated notice failure')
    })
    const attemptCount = 100

    for (let attempt = 0; attempt < attemptCount; attempt += 1) {
      await expect(compactor.compact(sessionId)).rejects.toThrow('repeated notice failure')
    }

    const failure = await compactor.drain().catch((error: Error) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('Expected persistence failures.')
    expect(failure.message).toContain('100')
    expect(failure.errors.length).toBeGreaterThan(0)
    expect(failure.errors.length).toBeLessThan(attemptCount)
    await expect(compactor.drain()).resolves.toBeUndefined()
  })

  it('user compacts turns with file tool calls when space permits, then read and modified file sections are appended', async () => {
    const { compactor, runtime } = setup({
      stream: async () => summaryStream('Summary of edits.')
    })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 6,
      sourceDigest: 'source-files',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Inspect and update the workspace' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'Read',
              argumentsJson: JSON.stringify({ file_path: 'src/index.ts' })
            },
            {
              type: 'tool-call',
              toolCallId: 'c2',
              toolName: 'Edit',
              argumentsJson: JSON.stringify({
                file_path: 'src/app.ts',
                old_string: 'a',
                new_string: 'b'
              })
            },
            {
              type: 'tool-call',
              toolCallId: 'c3',
              toolName: 'Write',
              argumentsJson: JSON.stringify({ file_path: 'src/new.ts', content: 'hi' })
            }
          ]
        }
      ]
    })
    runtime.acceptContextCheckpoint.mockReturnValue({ checkpointEventId: 'checkpoint-files' })

    const outcome = await compactor.compact(sessionId)

    expect(outcome).toEqual({ status: 'accepted', checkpointEventId: 'checkpoint-files' })
    expect(runtime.acceptContextCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: [
          'Summary of edits.',
          '',
          '<read-files>',
          'src/index.ts',
          '</read-files>',
          '',
          '<modified-files>',
          'src/app.ts',
          'src/new.ts',
          '</modified-files>'
        ].join('\n')
      })
    )
  })

  it('user compacts turns with file tool calls when maxSummaryChars is tight, then the summary stays within the limit', async () => {
    const { compactor, runtime } = setup({
      maxSummaryChars: 24,
      stream: async () => summaryStream('Short summary.')
    })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 6,
      sourceDigest: 'source-tight',
      messages: [
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'Read',
              argumentsJson: JSON.stringify({ file_path: 'src/very-long-file-path-name.ts' })
            }
          ]
        }
      ]
    })
    runtime.acceptContextCheckpoint.mockReturnValue({ checkpointEventId: 'checkpoint-tight' })

    const outcome = await compactor.compact(sessionId)

    expect(outcome).toEqual({ status: 'accepted', checkpointEventId: 'checkpoint-tight' })
    expect(runtime.acceptContextCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ summary: 'Short summary.' })
    )
  })

  it('user runs a second compaction when prior checkpoint lists files, then prior file ops carry forward without duplicate XML blocks', async () => {
    const firstSummary = [
      'First compaction summary.',
      '',
      '<read-files>',
      'src/a.ts',
      'src/b.ts',
      '</read-files>',
      '',
      '<modified-files>',
      'src/c.ts',
      '</modified-files>'
    ].join('\n')
    const echoedModelSummary = [
      'Second compaction summary.',
      '',
      '<read-files>',
      'src/a.ts',
      '</read-files>',
      '',
      '<modified-files>',
      'src/c.ts',
      '</modified-files>'
    ].join('\n')
    const { compactor, runtime } = setup({
      stream: async () => summaryStream(echoedModelSummary)
    })
    runtime.getCompactionSource.mockReturnValue({
      throughSequence: 10,
      sourceDigest: 'source-second-compaction',
      messages: [
        toProviderCheckpointContext(firstSummary),
        { role: 'user', parts: [{ type: 'text', text: 'Update b.ts and inspect d.ts' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'Edit',
              argumentsJson: JSON.stringify({
                file_path: 'src/b.ts',
                old_string: 'old',
                new_string: 'new'
              })
            },
            {
              type: 'tool-call',
              toolCallId: 'c2',
              toolName: 'Read',
              argumentsJson: JSON.stringify({ file_path: 'src/d.ts' })
            }
          ]
        }
      ]
    })
    runtime.acceptContextCheckpoint.mockReturnValue({ checkpointEventId: 'checkpoint-second' })

    const outcome = await compactor.compact(sessionId)

    expect(outcome).toEqual({ status: 'accepted', checkpointEventId: 'checkpoint-second' })
    expect(runtime.acceptContextCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: [
          'Second compaction summary.',
          '',
          '<read-files>',
          'src/a.ts',
          'src/d.ts',
          '</read-files>',
          '',
          '<modified-files>',
          'src/b.ts',
          'src/c.ts',
          '</modified-files>'
        ].join('\n')
      })
    )
  })
})
