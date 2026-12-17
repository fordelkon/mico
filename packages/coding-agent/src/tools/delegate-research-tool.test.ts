import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import { createWorkspaceTools } from './workspace-tools'
import type { ToolApprovalRequest } from './permissions'

afterEach(removeTemporaryPaths)

function provider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* response(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

const delegate = (tasks: string[]) => ({
  toolName: 'DelegateResearch',
  toolCallId: 'parent',
  input: { tasks }
})
const answer = (delta: string) => response({ type: 'text-delta', id: 'report', delta })

describe('Delegated research', () => {
  it('user delegates broad research when one read remains, then the worker sees its remaining allowance', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    await writeFile(join(cwd, 'notes.txt'), 'observed fact')
    const inputs: ChatProviderStreamInput[] = []
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        inputs.push(input)
        if (inputs.length === 1)
          return response(
            ...Array.from({ length: 7 }, (_, index) => ({
              type: 'tool-input-available' as const,
              toolCallId: 'child-' + index,
              toolName: 'Read',
              input: { file_path: 'notes.txt' }
            }))
          )
        if (inputs.length === 2)
          return response({
            type: 'tool-input-available',
            toolCallId: 'last',
            toolName: 'Read',
            input: { file_path: 'notes.txt' }
          })
        return answer('Finished')
      })
    })
    const { result } = await registry.execute(
      delegate(['Read notes']),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(inputs[1].tools).toBeDefined()
    expect(inputs[1].messages.at(-1)).toMatchObject({
      role: 'user',
      parts: [{ text: expect.stringMatching(/1 read call/) }]
    })
    expect(inputs[2].tools).toEqual(inputs[0].tools)
    expect(inputs[2].toolChoice).toBe('none')
    expect(inputs[2].cacheRetention).toBe('short')
    expect(inputs[2].sessionId).toBe('research-parent-0')
  })

  it('user delegates a large read when space runs low, then the worker keeps bounded evidence', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    await writeFile(join(cwd, 'notes.txt'), 'first' + 'Ψ'.repeat(2_000) + 'last')
    const inputs: ChatProviderStreamInput[] = []
    const registry = createWorkspaceTools(cwd, {
      projectInstructions: 'Ψ'.repeat(30_000),
      researchProvider: provider(async (input) => {
        inputs.push(input)
        const message = input.messages.find((entry) => entry.role === 'tool')
        if (message) return answer(message.parts[0].output)
        return response({
          type: 'tool-input-available',
          toolCallId: 'child',
          toolName: 'Read',
          input: { file_path: 'notes.txt' }
        })
      })
    })
    const { result } = await registry.execute(
      delegate(['Read notes']),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.output)[0].report).toMatch(/^first.*shortened.*last$/s)
    expect(inputs).toHaveLength(2)
    for (const { messages, tools } of inputs)
      expect(
        estimatePreparedContextTokens(messages, tools).estimatedInputTokens
      ).toBeLessThanOrEqual(32_000)
  })

  it('user delegates independent questions when one worker fails, then sibling findings survive in order', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    await writeFile(join(cwd, 'notes.txt'), 'observed fact')
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const inputs: ChatProviderStreamInput[] = []
    const registry = createWorkspaceTools(cwd, {
      projectInstructions: 'Project guidance from AGENTS.md',
      researchProvider: provider(async (input) => {
        inputs.push(input)
        const message = input.messages.at(-1)
        if (message?.role === 'tool') return answer(message.parts[0].output)
        if (message?.parts[0]?.type === 'text' && message.parts[0].text === 'Inspect notes') {
          first.resolve()
          await second.promise
          return response({
            type: 'tool-input-available',
            toolCallId: 'child',
            toolName: 'Read',
            input: { file_path: 'notes.txt' }
          })
        }
        second.resolve()
        await first.promise
        throw new Error('upstream credential details')
      })
    })
    const progress: string[] = []
    const result = await registry.execute(
      delegate(['Inspect notes', 'Inspect settings']),
      new AbortController().signal,
      ({ delta }) => progress.push(delta)
    )
    expect(progress).toEqual([
      'Started research task 1.\n',
      'Started research task 2.\n',
      'Failed research task 2.\n',
      'Completed research task 1.\n'
    ])
    expect(result.result.isError).toBe(false)
    expect(JSON.parse(result.result.output)).toEqual([
      { task: 'Inspect notes', status: 'completed', report: 'observed fact' },
      {
        task: 'Inspect settings',
        status: 'failed',
        error: expect.not.stringContaining('credential')
      }
    ])
    for (const input of inputs) {
      expect(input.tools?.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
      expect(input.messages[1]).toMatchObject({
        role: 'user',
        parts: [{ text: 'Project guidance from AGENTS.md' }]
      })
      expect(JSON.stringify(input.messages)).not.toMatch(
        /Inspect notes.*Inspect settings|Inspect settings.*Inspect notes/
      )
    }
  })

  it('user denies a worker read when it requests approval, then nested access stays restricted', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    await writeFile(join(cwd, 'notes.txt'), 'must stay private')
    const approve = vi.fn<(request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean>>(
      async () => false
    )
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        const message = input.messages.at(-1)
        if (message?.role === 'tool')
          return answer(message.parts.map((part) => part.output).join('\n'))
        return response(
          {
            type: 'tool-input-available',
            toolName: 'Read',
            toolCallId: 'child-read',
            input: { file_path: 'notes.txt' }
          },
          {
            type: 'tool-input-available',
            toolName: 'DelegateResearch',
            toolCallId: 'recurse',
            input: { tasks: ['Another worker'] }
          }
        )
      }),
      requestApproval: approve,
      interceptors: {
        beforeToolCall: async ({ toolName }) =>
          toolName === 'Read' ? { action: 'ask', reason: 'Review this read.' } : undefined
      }
    })
    const result = await registry.execute(delegate(['Inspect notes']), new AbortController().signal)
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'Read',
        toolCallId: 'parent',
        input: { file_path: 'notes.txt' }
      }),
      expect.anything()
    )
    expect(result.result.output).toContain('Permission denied')
    expect(result.result.output).toContain('unavailable')
    expect(result.result.output).not.toContain('must stay private')
  })

  it('user delegates repeatedly when the turn budget is spent, then extra workers cannot start', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const stream = vi.fn<ChatProvider['stream']>(async () => answer('Done'))
    const registry = createWorkspaceTools(cwd, { researchProvider: provider(stream) })
    const signal = new AbortController().signal
    for (let index = 0; index < 2; index++)
      await registry.execute(delegate(['One', 'Two', 'Three']), signal)
    const result = await registry.execute(delegate(['Seven']), signal)
    expect(result.result).toMatchObject({
      isError: true,
      output: expect.stringContaining('0 research worker')
    })
    expect(stream).toHaveBeenCalledTimes(6)
  })

  it('user stops a delegation when workers are waiting, then all worker requests drain', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const controller = new AbortController()
    const active = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async ({ signal }) => {
        signals.push(signal)
        if (signals.length === 2) active.resolve()
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        signal.throwIfAborted()
        return answer('Done')
      })
    })
    const progress: string[] = []
    const pending = registry.execute(delegate(['One', 'Two']), controller.signal, ({ delta }) =>
      progress.push(delta)
    )
    try {
      await active.promise
    } finally {
      controller.abort()
    }
    await expect(pending).rejects.toThrow(/abort/i)
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    expect(progress).toEqual(['Started research task 1.\n', 'Started research task 2.\n'])
  })

  it('user receives a bounded failure when a worker sends oversized complete arguments, then no read starts', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const stream = vi.fn<ChatProvider['stream']>(async () =>
      response({
        type: 'tool-input-available',
        toolName: 'Read',
        toolCallId: 'oversized',
        input: { file_path: 'x'.repeat(512 * 1024) }
      })
    )
    const registry = createWorkspaceTools(cwd, { researchProvider: provider(stream) })
    const result = await registry.execute(delegate(['Inspect notes']), new AbortController().signal)
    expect(result.result).toMatchObject({
      isError: true,
      output: expect.stringContaining('output budget')
    })
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('user waits on a stalled worker when its deadline expires, then the provider request aborts', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const started = Promise.withResolvers<AbortSignal>()
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async ({ signal }) => {
        started.resolve(signal)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        signal.throwIfAborted()
        return answer('Done')
      })
    })
    vi.useFakeTimers()
    try {
      const pending = registry.execute(delegate(['Inspect notes']), new AbortController().signal)
      const signal = await started.promise
      await vi.advanceTimersByTimeAsync(120_000)
      expect(signal.aborted).toBe(true)
      expect((await pending).result).toMatchObject({
        isError: true,
        output: expect.stringContaining('timed out')
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
