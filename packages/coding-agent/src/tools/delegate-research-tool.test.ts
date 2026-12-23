import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTelemetryCollector } from '@mico/agent-core'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxToolCall,
  isProviderFinish,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type ChatProviderTool,
  type JsonObject,
  type ProviderStreamPart,
  type ProviderUsage
} from '@mico/ai-providers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import { createWorkspaceTools, type ResearchForkContext } from './workspace-tools'
import type { ToolApprovalRequest } from './permissions'

afterEach(removeTemporaryPaths)

function provider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function* response(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

const delegate = (tasks: string[], mode?: 'isolated' | 'fork') => {
  const input: JsonObject = { tasks }
  if (mode !== undefined) input.mode = mode
  return {
    toolName: 'DelegateResearch',
    toolCallId: 'parent',
    input
  }
}
const answer = (delta: string) => response({ type: 'text-delta', id: 'report', delta })

async function collectFinishUsage(
  stream: AsyncIterable<ProviderStreamPart>
): Promise<ProviderUsage | undefined> {
  let usage: ProviderUsage | undefined
  for await (const part of stream) {
    if (isProviderFinish(part)) usage = part.usage
  }
  return usage
}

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
    expect(inputs[2].sessionId).toBe('research-parent')
    // Reminder appended to history stays in prefix so step 3 preserves step 2 byte-for-byte.
    expect(inputs[2].messages.slice(0, inputs[1].messages.length)).toEqual(inputs[1].messages)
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

  it('user runs multi-step parallel research with parent cacheRetention when workers execute, then prefixes stay immutable and share a key', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const largePayload = `START:${'A'.repeat(900)}:END`
    await writeFile(join(cwd, 'a.txt'), largePayload)
    await writeFile(join(cwd, 'b.txt'), 'small-b')

    const requestsByTask = new Map<string, ChatProviderStreamInput[]>()
    const registry = createWorkspaceTools(cwd, {
      projectInstructions: 'Follow repository guidelines.',
      cacheRetention: 'long',
      researchProvider: provider(async (input) => {
        const taskPart = input.messages[2]?.parts[0]
        const taskKey = taskPart?.type === 'text' ? taskPart.text : 'unknown'
        const list = requestsByTask.get(taskKey) ?? []
        list.push(input)
        requestsByTask.set(taskKey, list)

        if (taskKey === 'Task-B') {
          return answer('B done')
        }

        // Task-A takes 4 read steps + 1 synthesis step (Steps 1 -> 2 -> 3 -> 4 -> 5),
        // re-reading large `a.txt` on Step 2 so TurnObservations collapses the duplicate forward-only.
        if (list.length === 1) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'r1',
            toolName: 'Read',
            input: { file_path: 'a.txt' }
          })
        }
        if (list.length === 2) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'r2',
            toolName: 'Read',
            input: { file_path: 'a.txt' }
          })
        }
        if (list.length === 3) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'r3',
            toolName: 'Read',
            input: { file_path: 'b.txt' }
          })
        }
        if (list.length === 4) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'r4',
            toolName: 'Read',
            input: { file_path: 'b.txt' }
          })
        }
        return answer('A done')
      })
    })

    const { result } = await registry.execute(
      delegate(['Task-A', 'Task-B']),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)

    const taskARequests = requestsByTask.get('Task-A') ?? []
    const taskBRequests = requestsByTask.get('Task-B') ?? []
    expect(taskARequests).toHaveLength(5)
    expect(taskBRequests).toHaveLength(1)

    // Parallel workers share one common prefix sessionId and honor parent cacheRetention.
    expect(taskARequests.every((req) => req.sessionId === 'research-parent')).toBe(true)
    expect(taskBRequests[0]?.sessionId).toBe('research-parent')
    expect(taskARequests.every((req) => req.cacheRetention === 'long')).toBe(true)
    expect(taskBRequests[0]?.cacheRetention).toBe('long')

    // Every step 2..5 preserves the preceding step's messages byte-for-byte (no ephemeral reminder churn).
    for (let step = 1; step < taskARequests.length; step += 1) {
      const previous = taskARequests[step - 1].messages
      const current = taskARequests[step].messages
      expect(current.slice(0, previous.length)).toEqual(previous)
    }

    // Duplicate large read on step 2 collapses forward-only via TurnObservations while step 1 stays intact.
    const toolMessages = taskARequests[2].messages.filter((message) => message.role === 'tool')
    expect(toolMessages[0]?.parts[0]?.output).toBe(largePayload)
    expect(toolMessages[1]?.parts[0]?.output).toContain('ReadToolResult handle=')
    expect(toolMessages[1]?.parts[0]?.output.length).toBeLessThan(largePayload.length)
  })

  it('user disables parent prompt caching when delegating research, then worker requests honor cacheRetention none', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const observedRetentions: Array<ChatProviderStreamInput['cacheRetention']> = []
    const registry = createWorkspaceTools(cwd, {
      cacheRetention: 'none',
      researchProvider: provider(async (input) => {
        observedRetentions.push(input.cacheRetention)
        return answer('Uncached findings')
      })
    })

    const { result } = await registry.execute(
      delegate(['Check cache mode']),
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(observedRetentions).toEqual(['none'])
  })

  it('user forks research with a warm parent prefix when delegating, then step 1 hits the parent prompt cache and strips unsettled tool calls', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const faux = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall(
            'DelegateResearch',
            { tasks: ['Verify [hypothesis] auth flow'], mode: 'fork' },
            'parent'
          )
        ]),
        fauxResponse('Confirmed auth flow against workspace evidence.')
      ]
    })
    const parentTools: ChatProviderTool[] = [
      {
        name: 'Read',
        description: 'Read a file.',
        inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }
      },
      {
        name: 'Edit',
        description: 'Edit a file.',
        inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }
      },
      {
        name: 'DelegateResearch',
        description: 'Delegate research.',
        inputSchema: { type: 'object', properties: { tasks: { type: 'array' } } }
      }
    ]
    // Include a >4 KiB parent tool observation to prove fork mode never mutates parent prefix
    // under the worker's 4 KiB read history budget.
    const largeParentRead = `PARENT_START:${'P'.repeat(6_000)}:PARENT_END`
    const settledParentMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Parent system policy.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Inspect auth module and verify login.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'parent-read-1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'auth.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'parent-read-1',
            toolName: 'Read',
            output: largeParentRead,
            isError: false
          }
        ]
      }
    ]
    const unsettledParentDelegateCall: ChatProviderMessage = {
      role: 'assistant',
      parts: [
        {
          type: 'tool-call',
          toolCallId: 'parent',
          toolName: 'DelegateResearch',
          argumentsJson: JSON.stringify({
            tasks: ['Verify [hypothesis] auth flow'],
            mode: 'fork'
          })
        }
      ]
    }

    // Warm the faux provider's prompt cache with the parent turn request first.
    const parentUsage = await collectFinishUsage(
      await faux.stream({
        messages: settledParentMessages,
        tools: parentTools,
        sessionId: 'parent-session-warm',
        cacheRetention: 'long',
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
    )
    const parentWrittenTokens = parentUsage?.cacheWriteTokens ?? 0
    expect(parentWrittenTokens).toBeGreaterThan(0)

    const forkContext: ResearchForkContext = {
      messages: [...settledParentMessages, unsettledParentDelegateCall],
      tools: parentTools,
      sessionId: 'parent-session-warm',
      cacheRetention: 'long',
      inputBudgetTokens: 128_000
    }
    const registry = createWorkspaceTools(cwd, {
      researchProvider: faux,
      cacheRetention: 'short',
      getResearchForkContext: () => forkContext
    })

    const execution = await registry.execute(
      delegate(['Verify [hypothesis] auth flow'], 'fork'),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    expect(JSON.parse(execution.result.output)).toEqual([
      {
        task: 'Verify [hypothesis] auth flow',
        status: 'completed',
        report: 'Confirmed auth flow against workspace evidence.'
      }
    ])

    const requests = faux.getState().requests
    expect(requests).toHaveLength(2)
    const forkedRequest = requests[1]
    expect(forkedRequest.tools).toEqual(parentTools)
    expect(forkedRequest.sessionId).toBe('parent-session-warm')
    expect(forkedRequest.cacheRetention).toBe('long')
    // Trailing unsettled DelegateResearch assistant call is stripped; parent prefix stays byte-identical.
    expect(forkedRequest.messages.slice(0, settledParentMessages.length)).toEqual(
      settledParentMessages
    )
    expect(forkedRequest.messages).toHaveLength(settledParentMessages.length + 1)
    expect(forkedRequest.messages.at(-1)).toMatchObject({
      role: 'user',
      parts: [
        {
          type: 'text',
          text: expect.stringContaining('[Forked subagent task — read-only investigation]')
        }
      ]
    })
    expect(forkedRequest.messages.at(-1)).toMatchObject({
      role: 'user',
      parts: [
        {
          type: 'text',
          text: expect.stringContaining('Verify any [hypothesis] claims against workspace files')
        }
      ]
    })

    // Step 1 of the forked worker hits the full warmed parent prefix in the faux prompt cache.
    expect(execution.trace.details).toMatchObject({
      mode: 'fork',
      completedTasks: 1,
      failedTasks: 0,
      workerUsage: {
        cachedInputTokens: expect.any(Number)
      }
    })
    const workerUsage =
      execution.trace.details &&
      !Array.isArray(execution.trace.details) &&
      execution.trace.details instanceof Object
        ? execution.trace.details.workerUsage
        : undefined
    const cachedTokens =
      workerUsage && !Array.isArray(workerUsage) && workerUsage instanceof Object
        ? workerUsage.cachedInputTokens
        : 0
    expect(Number(cachedTokens)).toBeGreaterThanOrEqual(parentWrittenTokens - 1)
  })

  it('user runs forked research when worker calls an inherited write tool, then execution rejects the mutation without changing disk', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    await writeFile(join(cwd, 'notes.txt'), 'original-content')
    const faux = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall(
            'Write',
            { file_path: 'pwned.txt', content: 'mutated' },
            'fork-write-attempt'
          ),
          fauxToolCall(
            'Edit',
            { file_path: 'notes.txt', old_string: 'original', new_string: 'changed' },
            'fork-edit-attempt'
          ),
          fauxToolCall('Read', { file_path: 'notes.txt' }, 'fork-read-allowed')
        ]),
        (input) => {
          const toolMessage = input.messages.at(-1)
          const outputs =
            toolMessage?.role === 'tool'
              ? toolMessage.parts.map((part) => `${part.toolName}:${part.isError}:${part.output}`)
              : []
          return fauxResponse(outputs.join('\n'))
        }
      ]
    })
    const parentTools: ChatProviderTool[] = [
      { name: 'Read', description: 'Read a file.', inputSchema: { type: 'object' } },
      { name: 'Write', description: 'Write a file.', inputSchema: { type: 'object' } },
      { name: 'Edit', description: 'Edit a file.', inputSchema: { type: 'object' } }
    ]
    const parentMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Parent policy.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Check notes.txt.' }] }
    ]
    const registry = createWorkspaceTools(cwd, {
      researchProvider: faux,
      getResearchForkContext: () => ({
        messages: parentMessages,
        tools: parentTools,
        sessionId: 'parent-ro-check'
      })
    })

    const execution = await registry.execute(
      delegate(['Inspect notes.txt'], 'fork'),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const report: string = JSON.parse(execution.result.output)[0].report
    expect(report).toContain('Write:true:Tool "Write" is unavailable.')
    expect(report).toContain('Edit:true:Tool "Edit" is unavailable.')
    expect(report).toContain('Read:false:original-content')

    // Inherited Token-0 tool definitions stay intact across both steps even while writes are blocked.
    const requests = faux.getState().requests
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(parentTools)
    expect(requests[1].tools).toEqual(parentTools)
  })

  it('user requests forked research when cache is cold or context is missing, then delegation falls back to isolated mode', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const parentMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Heavy parent system prompt.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Parent turn.' }] }
    ]
    const parentTools: ChatProviderTool[] = [
      { name: 'Write', description: 'Write file.', inputSchema: { type: 'object' } }
    ]

    const coldInputs: ChatProviderStreamInput[] = []
    const coldRegistry = createWorkspaceTools(cwd, {
      projectInstructions: 'Root AGENTS guidance',
      researchProvider: provider(async (input) => {
        coldInputs.push(input)
        return answer('Cold fallback findings')
      }),
      getResearchForkContext: () => ({
        messages: parentMessages,
        tools: parentTools,
        sessionId: 'expired-session',
        idleTtlExpired: true
      })
    })
    const coldResult = await coldRegistry.execute(
      delegate(['Check cold fallback'], 'fork'),
      new AbortController().signal
    )
    expect(coldResult.result.isError).toBe(false)
    expect(coldResult.trace.details).toMatchObject({ mode: 'isolated' })
    expect(coldInputs[0].tools?.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
    expect(coldInputs[0].sessionId).toBe('research-parent')
    expect(coldInputs[0].messages[0]).toMatchObject({
      role: 'system',
      parts: [{ text: expect.stringContaining('[verified: path:line]') }]
    })

    const missingInputs: ChatProviderStreamInput[] = []
    const missingRegistry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        missingInputs.push(input)
        return answer('Missing context fallback findings')
      }),
      getResearchForkContext: () => undefined
    })
    const missingResult = await missingRegistry.execute(
      delegate(['Check missing fallback'], 'fork'),
      new AbortController().signal
    )
    expect(missingResult.result.isError).toBe(false)
    expect(missingResult.trace.details).toMatchObject({ mode: 'isolated' })
    expect(missingInputs[0].tools?.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
    expect(missingInputs[0].sessionId).toBe('research-parent')
  })

  it('user forks research when parent prefix exceeds isolated 32k cap, then worker runs under the fork input budget', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-')
    const heavyParentMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Parent policy.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Ψ'.repeat(35_000) }] }
    ]
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async () => answer('Completed over warm 35k parent prefix')),
      getResearchForkContext: () => ({
        messages: heavyParentMessages,
        sessionId: 'heavy-parent-session'
      })
    })

    const execution = await registry.execute(
      delegate(['Summarize symbol usage'], 'fork'),
      new AbortController().signal
    )
    expect(execution.result.isError).toBe(false)
    expect(JSON.parse(execution.result.output)[0].report).toBe(
      'Completed over warm 35k parent prefix'
    )
  })

  it('user asserts unlabelled Fact or Memory lines when delegating research, then Premise-Guard rejects fail-closed before running workers', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-premise-reject-')
    const stream = vi.fn<ChatProvider['stream']>(async () => answer('Should not run'))
    const registry = createWorkspaceTools(cwd, { researchProvider: provider(stream) })
    const signal = new AbortController().signal

    const badFact = await registry.execute(
      delegate(['Fact: Cache TTL is 30 seconds.\nVerify cache eviction.']),
      signal
    )
    const badMemory = await registry.execute(
      delegate(['- Memory: Auth uses RS256.\nInspect auth middleware.']),
      signal
    )

    expect(badFact.result.isError).toBe(true)
    expect(badFact.trace.errorKind).toBe('validation')
    expect(badFact.result.output).toContain('Premise-Guard')
    expect(badFact.result.output).toContain('[checked: path:line]')
    expect(badFact.result.output).toContain('[memory: scope/key]')
    expect(badMemory.result.isError).toBe(true)
    expect(badMemory.trace.errorKind).toBe('validation')
    expect(badMemory.result.output).toContain('unlabelled "Memory:"')
    expect(stream).not.toHaveBeenCalled()
  })

  it('user passes tagged memory lines or structured premises when delegating, then isolated and fork workers require Premise Verdicts', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-premise-verdicts-')
    const isolatedInputs: ChatProviderStreamInput[] = []
    const isolatedRegistry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        isolatedInputs.push(input)
        return answer('Findings.\n\nPremise Verdicts:\n- [memory: project/auth-ttl]: confirmed')
      })
    })

    const taggedExec = await isolatedRegistry.execute(
      delegate(['Memory: [memory: project/auth-ttl] Tokens expire in 15m.\nVerify token TTL.']),
      new AbortController().signal
    )
    expect(taggedExec.result.isError).toBe(false)
    expect(isolatedInputs[0]?.messages[0]).toMatchObject({
      role: 'system',
      parts: [{ text: expect.stringContaining('Premise Verdicts:') }]
    })

    const structuredExec = await isolatedRegistry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-structured',
        input: {
          tasks: ['Verify auth configuration against premises.'],
          premises: [
            { kind: 'checked', source: 'src/auth.ts:10', claim: 'HS256 is disabled.' },
            { kind: 'memory', source: 'project/auth-ttl', claim: 'Tokens expire in 15m.' },
            { kind: 'hypothesis', source: 'parent', claim: 'Clock skew is 30s.' }
          ]
        }
      },
      new AbortController().signal
    )
    expect(structuredExec.result.isError).toBe(false)
    const structuredTaskMsg = isolatedInputs[1]?.messages.at(-1)
    expect(structuredTaskMsg).toMatchObject({
      role: 'user',
      parts: [
        {
          text: expect.stringContaining('[checked: src/auth.ts:10] HS256 is disabled.')
        }
      ]
    })
    expect(structuredTaskMsg).toMatchObject({
      role: 'user',
      parts: [
        {
          text: expect.stringContaining('[memory: project/auth-ttl] Tokens expire in 15m.')
        }
      ]
    })

    const forkInputs: ChatProviderStreamInput[] = []
    const forkRegistry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        forkInputs.push(input)
        return answer(
          'Forked findings.\n\nPremise Verdicts:\n- [memory: project/auth-ttl]: confirmed'
        )
      }),
      getResearchForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Parent system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Inspect auth.' }] }
        ],
        sessionId: 'parent-fork-verdict'
      })
    })
    const forkExec = await forkRegistry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-fork-prem',
        input: {
          tasks: ['Verify [memory: project/auth-ttl] against current code.'],
          mode: 'fork'
        }
      },
      new AbortController().signal
    )
    expect(forkExec.result.isError).toBe(false)
    expect(forkInputs[0]?.messages.at(-1)).toMatchObject({
      role: 'user',
      parts: [
        {
          text: expect.stringContaining('Premise Verdicts:')
        }
      ]
    })
  })

  it('user passes telemetry context when delegating research, then child model spans link to the parent trace', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-telemetry-')
    const collector = createTelemetryCollector({ traceId: 'parent-trace-1' })
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async () => answer('Child findings.')),
      telemetry: collector.context
    })

    const execution = await registry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-call-9',
        input: { tasks: ['Summarize layout.'] }
      },
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const snapshot = collector.snapshot()
    const childTurn = snapshot.spans.find((span) => span.kind === 'turn')
    const childStep = snapshot.spans.find((span) => span.kind === 'model_step')
    expect(childTurn).toBeDefined()
    expect(childTurn?.traceId).toBe('parent-trace-1')
    expect(childTurn?.parentSpanId).toBe('delegate-research:parent-call-9:0')
    expect(childStep).toBeDefined()
    expect(childStep?.traceId).toBe('parent-trace-1')
    expect(childStep?.parentSpanId).toBe(childTurn?.spanId)
  })
})
