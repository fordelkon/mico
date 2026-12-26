import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTelemetryCollector } from '@mico/agent-core'
import {
  isProviderFinish,
  providerFinish,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type ChatProviderTool,
  type JsonObject,
  type ProviderStreamPart,
  type ProviderUsage
} from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { createAgentSession } from '../../presets/create-agent-session'
import { registerTool } from '../../tools/contract'
import { createDelegateResearchTool, type DelegateResearchToolOptions } from './index'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../../tools/filesystem/search-tool'
import { ToolRegistry } from '../../tools/registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { createWorkspaceTools, type ResearchForkContext } from '../../runtime/workspace-tools'
import type { AuthorizationAuditRecord, ToolApprovalRequest } from '../../governance/policy'
import type { ProgramTaintSummary } from '../../tools/code-mode/tool-program'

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
      projectInstructions: 'Ψ'.repeat(28_000),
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
      expect(input.tools?.map((tool) => tool.name)).toEqual([
        'Read',
        'Glob',
        'Grep',
        'ReadToolResult',
        'RunToolProgram'
      ])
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
    expect(coldResult.trace.details).toMatchObject({
      mode: 'isolated',
      forkFallbackReason: 'cold_cache'
    })
    expect(coldInputs[0].tools?.map((tool) => tool.name)).toEqual([
      'Read',
      'Glob',
      'Grep',
      'ReadToolResult',
      'RunToolProgram'
    ])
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
    expect(missingResult.trace.details).toMatchObject({
      mode: 'isolated',
      forkFallbackReason: 'missing_context'
    })
    expect(missingInputs[0].tools?.map((tool) => tool.name)).toEqual([
      'Read',
      'Glob',
      'Grep',
      'ReadToolResult',
      'RunToolProgram'
    ])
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

  it('user delegates repeated large reads when worker invokes ReadToolResult, then folded observations resolve without error', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-read-obs-')
    const largePayload = `START_MARKER:${'Z'.repeat(900)}:END_MARKER`
    await writeFile(join(cwd, 'big.txt'), largePayload)

    let step = 0
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        step += 1
        if (step === 1) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'read-1',
            toolName: 'Read',
            input: { file_path: 'big.txt' }
          })
        }
        if (step === 2) {
          return response({
            type: 'tool-input-available',
            toolCallId: 'read-2',
            toolName: 'Read',
            input: { file_path: 'big.txt' }
          })
        }
        if (step === 3) {
          const toolMessages = input.messages.filter((message) => message.role === 'tool')
          const foldedOutput =
            toolMessages[1]?.role === 'tool' ? (toolMessages[1].parts[0]?.output ?? '') : ''
          const match = /ReadToolResult handle=([a-f0-9]{24})/.exec(foldedOutput)
          return response({
            type: 'tool-input-available',
            toolCallId: 'recover-obs',
            toolName: 'ReadToolResult',
            input: { handle: match?.[1] ?? '000000000000000000000000', offset: 0, limit: 64 }
          })
        }
        const lastTool = input.messages.filter((message) => message.role === 'tool').at(-1)
        const recovered =
          lastTool?.role === 'tool'
            ? `${lastTool.parts[0]?.isError}:${lastTool.parts[0]?.output}`
            : 'missing'
        return answer(recovered)
      })
    })

    const execution = await registry.execute(
      delegate(['Inspect big.txt twice and recover handle']),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const report: string = JSON.parse(execution.result.output)[0].report
    expect(report.startsWith('false:')).toBe(true)
    expect(report).toContain('START_MARKER:')
  })

  it('user delegates multi-file lookups when worker runs RunToolProgram, then chained reads succeed and enforce approvals', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-tool-program-')
    await writeFile(join(cwd, 'alpha.txt'), 'alpha-secret-line')
    await writeFile(join(cwd, 'beta.txt'), 'beta-denied-line')

    const approvalCalls: string[] = []
    let step = 0
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        step += 1
        if (step === 1) {
          return response(
            {
              type: 'tool-input-available',
              toolCallId: 'prog-ok',
              toolName: 'RunToolProgram',
              input: {
                steps: [
                  { tool: 'Glob', input: { pattern: 'alpha*.txt' }, select: { skip: 1, take: 1 } },
                  { tool: 'Read', input: { file_path: { from_step: 1 } } }
                ]
              }
            },
            {
              type: 'tool-input-available',
              toolCallId: 'prog-denied',
              toolName: 'RunToolProgram',
              input: {
                steps: [{ tool: 'Read', input: { file_path: 'beta.txt' } }]
              }
            }
          )
        }
        const lastTool = input.messages.at(-1)
        const outputs =
          lastTool?.role === 'tool'
            ? lastTool.parts.map((part) => `${part.toolCallId}:${part.isError}:${part.output}`)
            : []
        return answer(outputs.join('\n'))
      }),
      requestApproval: async (request) => {
        approvalCalls.push(`${request.toolCallId}:${request.toolName}`)
        return false
      },
      interceptors: {
        beforeToolCall: async ({ toolName, input }) =>
          toolName === 'Read' && input.file_path === 'beta.txt'
            ? { action: 'ask', reason: 'Approve beta read.' }
            : undefined
      }
    })

    const execution = await registry.execute(
      delegate(['Find alpha and attempt beta via RunToolProgram']),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const report: string = JSON.parse(execution.result.output)[0].report
    expect(report).toContain('prog-ok:false:alpha-secret-line')
    expect(report).toContain('prog-denied:true:')
    expect(report).toContain('Permission denied')
    expect(report).not.toContain('beta-denied-line')
    expect(approvalCalls).toEqual(['parent:Read'])
  })

  it('user forks research with ReadToolResult and RunToolProgram when delegating, then Token-0 stays intact and writes reject', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-fork-program-')
    await writeFile(join(cwd, 'spec.txt'), 'forked-spec-evidence')

    const parentTools: ChatProviderTool[] = [
      { name: 'Read', description: 'Read file.', inputSchema: { type: 'object' } },
      { name: 'Write', description: 'Write file.', inputSchema: { type: 'object' } }
    ]
    const faux = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunToolProgram',
            {
              steps: [{ tool: 'Read', input: { file_path: 'spec.txt' } }]
            },
            'fork-prog'
          ),
          fauxToolCall('Write', { file_path: 'out.txt', content: 'nope' }, 'fork-write')
        ]),
        (input) => {
          const lastTool = input.messages.at(-1)
          const lines =
            lastTool?.role === 'tool'
              ? lastTool.parts.map((part) => `${part.toolName}:${part.isError}:${part.output}`)
              : []
          return fauxResponse(lines.join('\n'))
        }
      ]
    })

    const registry = createWorkspaceTools(cwd, {
      researchProvider: faux,
      getResearchForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Parent policy.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Inspect spec.txt.' }] }
        ],
        tools: parentTools,
        sessionId: 'fork-program-session'
      })
    })

    const execution = await registry.execute(
      delegate(['Read spec.txt via RunToolProgram'], 'fork'),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const report: string = JSON.parse(execution.result.output)[0].report
    expect(report).toContain('RunToolProgram:false:forked-spec-evidence')
    expect(report).toContain('Write:true:Tool "Write" is unavailable.')
    const requests = faux.getState().requests
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(parentTools)
    expect(requests[1].tools).toEqual(parentTools)
  })

  it('user delegates memory premises when worker omits Premise Verdicts, then one synthesis turn appends verdicts cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-verdict-repair-')
    const requests: ChatProviderStreamInput[] = []
    const registry = createWorkspaceTools(cwd, {
      researchProvider: provider(async (input) => {
        requests.push(input)
        if (requests.length === 1) {
          return answer('Checked auth.ts: tokens expire in 30 minutes.')
        }
        return answer(
          'Premise Verdicts:\n- [memory: project/auth-ttl]: contradicted (auth.ts sets 30m)\n- [memory: project/issuer]: confirmed'
        )
      })
    })

    const execution = await registry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-repair',
        input: {
          tasks: ['Verify [memory: project/auth-ttl] and [memory: project/issuer] in auth.ts.']
        }
      },
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    expect(requests).toHaveLength(2)
    expect(requests[1].toolChoice).toBe('none')
    expect(requests[1].tools).toEqual(requests[0].tools)
    expect(requests[1].messages.at(-1)).toMatchObject({
      role: 'user',
      parts: [{ text: expect.stringContaining('[memory: project/auth-ttl]') }]
    })
    const parsed = JSON.parse(execution.result.output)
    expect(parsed[0].report).toContain('Premise Verdicts:')
    expect(parsed[0].report).toContain('[memory: project/auth-ttl]: contradicted')
    expect(parsed[0].unverifiedPremises).toBeUndefined()
    expect(execution.trace.details).not.toHaveProperty('unverifiedPremises')
  })

  it('user delegates memory premises when budget ends without verdicts, then unverifiedPremises surfaces in output and details', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-verdict-unverified-')
    const singleStepRequests: ChatProviderStreamInput[] = []
    const exhaustedRegistry = createWorkspaceTools(cwd, {
      researchLimits: {
        maxTasks: 6,
        maxSteps: 1,
        timeoutMs: 120_000,
        allowFork: true
      },
      researchProvider: provider(async (input) => {
        singleStepRequests.push(input)
        return answer('Summary without any verdict section.')
      })
    })

    const exhaustedExec = await exhaustedRegistry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-unverified-budget',
        input: {
          tasks: ['Check [memory: project/cache-ttl] against cache.ts.']
        }
      },
      new AbortController().signal
    )

    expect(exhaustedExec.result.isError).toBe(false)
    expect(singleStepRequests).toHaveLength(1)
    const exhaustedParsed = JSON.parse(exhaustedExec.result.output)
    expect(exhaustedParsed[0].unverifiedPremises).toEqual(['[memory: project/cache-ttl]'])
    expect(exhaustedExec.trace.details).toMatchObject({
      unverifiedPremises: ['[memory: project/cache-ttl]']
    })

    const stillMissingRegistry = createWorkspaceTools(cwd, {
      researchProvider: provider(async () => answer('Still omitted the verdict list.'))
    })
    const stillMissingExec = await stillMissingRegistry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-unverified-followup',
        input: {
          tasks: ['Verify auth rules.'],
          premises: [
            { kind: 'memory', source: 'project/auth-alg', claim: 'Uses EdDSA.' },
            { kind: 'memory', source: 'project/clock-skew', claim: 'Allows 30s skew.' }
          ]
        }
      },
      new AbortController().signal
    )
    expect(stillMissingExec.result.isError).toBe(false)
    const missingParsed = JSON.parse(stillMissingExec.result.output)
    expect(missingParsed[0].unverifiedPremises).toEqual([
      '[memory: project/auth-alg]',
      '[memory: project/clock-skew]'
    ])
    expect(stillMissingExec.trace.details).toMatchObject({
      unverifiedPremises: ['[memory: project/auth-alg]', '[memory: project/clock-skew]']
    })
  })

  it('user selects per-task roles and json output when delegating, then workers route roles and merge JSON premiseVerdicts', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-roles-json-')
    const readRegistryFactory = () =>
      new ToolRegistry(cwd, [
        registerTool(createReadTool()),
        registerTool(createGlobTool()),
        registerTool(createGrepTool())
      ])

    const explorerRequests: ChatProviderStreamInput[] = []
    const auditorRequests: ChatProviderStreamInput[] = []
    const explorerProvider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        (input) => {
          explorerRequests.push(input)
          return fauxResponse(JSON.stringify({ findings: ['router.ts uses zod'] }))
        },
        (input) => {
          explorerRequests.push(input)
          return fauxResponse(
            JSON.stringify({ premiseVerdicts: { 'project/router': 'confirmed' } })
          )
        }
      ]
    })
    const auditorProvider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        (input) => {
          auditorRequests.push(input)
          return fauxResponse('Audit complete: no bypass found.')
        }
      ]
    })

    const options: DelegateResearchToolOptions = {
      roles: [
        {
          id: 'explorer',
          name: 'Fast Explorer',
          instructions: 'Map symbols quickly.',
          modelKey: 'fast-model',
          thinkingEffort: 'low'
        },
        {
          id: 'auditor',
          name: 'Security Auditor',
          instructions: 'Check trust boundaries rigorously.',
          modelKey: 'deep-model',
          thinkingEffort: 'high'
        }
      ],
      resolveProvider: (roleId) => {
        if (roleId === 'explorer') {
          return { provider: explorerProvider, modelKey: 'fast-model', thinkingEffort: 'low' }
        }
        if (roleId === 'auditor') {
          return { provider: auditorProvider, modelKey: 'deep-model', thinkingEffort: 'high' }
        }
        return undefined
      }
    }

    const registry = new ToolRegistry(cwd, [
      registerTool(
        createDelegateResearchTool(
          createFauxChatProvider({ responses: [] }),
          readRegistryFactory,
          'Root AGENTS guidance.',
          options
        )
      )
    ])

    const execution = await registry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-roles',
        input: {
          tasks: [
            'Check [memory: project/router] in router.ts.',
            'Audit auth checks in middleware.ts.'
          ],
          taskRoles: ['explorer', 'auditor'],
          taskOutputFormats: ['json', 'markdown']
        }
      },
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    expect(explorerRequests).toHaveLength(2)
    expect(explorerRequests[0].thinkingEffort).toBe('low')
    expect(explorerRequests[1].toolChoice).toBe('none')
    expect(auditorRequests).toHaveLength(1)
    expect(auditorRequests[0].thinkingEffort).toBe('high')
    expect(JSON.stringify(auditorRequests[0].messages)).toContain('Security Auditor')

    const parsed = JSON.parse(execution.result.output)
    expect(parsed[0]).toMatchObject({
      status: 'completed',
      roleUsed: 'explorer',
      outputFormat: 'json'
    })
    expect(parsed[0].unverifiedPremises).toBeUndefined()
    expect(JSON.parse(parsed[0].report)).toEqual({
      findings: ['router.ts uses zod'],
      premiseVerdicts: { 'project/router': 'confirmed' }
    })
    expect(parsed[1]).toMatchObject({
      status: 'completed',
      roleUsed: 'auditor',
      outputFormat: 'markdown',
      report: 'Audit complete: no bypass found.'
    })
    expect(execution.trace.details).toMatchObject({
      completedTasks: 2,
      failedTasks: 0,
      workerUsage: { stepsWithUsage: 3 },
      taskDetails: [
        { taskIndex: 0, roleUsed: 'explorer', workerUsage: { stepsWithUsage: 2 } },
        { taskIndex: 1, roleUsed: 'auditor', workerUsage: { stepsWithUsage: 1 } }
      ]
    })
  })

  it('user requests fork mode when role resolves a different model, then worker falls back to isolated with heterogeneous_model', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-hetero-fork-')
    const readRegistryFactory = () =>
      new ToolRegistry(cwd, [
        registerTool(createReadTool()),
        registerTool(createGlobTool()),
        registerTool(createGrepTool())
      ])

    const fastProvider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [fauxResponse('Isolated fast-model findings.')]
    })
    const parentTools: ChatProviderTool[] = [
      { name: 'Write', description: 'Parent write tool.', inputSchema: { type: 'object' } }
    ]
    const registry = new ToolRegistry(cwd, [
      registerTool(
        createDelegateResearchTool(
          createFauxChatProvider({ responses: [] }),
          readRegistryFactory,
          'Project instructions.',
          {
            parentModelKey: 'anthropic:claude-opus',
            roles: [
              {
                id: 'scout',
                name: 'Fast Scout',
                instructions: 'Skim quickly.',
                modelKey: 'anthropic:claude-haiku',
                thinkingEffort: 'low'
              }
            ],
            resolveProvider: (roleId) =>
              roleId === 'scout'
                ? {
                    provider: fastProvider,
                    modelKey: 'anthropic:claude-haiku',
                    thinkingEffort: 'low'
                  }
                : undefined,
            getForkContext: () => ({
              messages: [
                { role: 'system', parts: [{ type: 'text', text: 'PARENT_KV_PREFIX_SECRET' }] },
                { role: 'user', parts: [{ type: 'text', text: 'Parent turn context.' }] }
              ],
              tools: parentTools,
              sessionId: 'parent-warm-session'
            })
          }
        )
      )
    ])

    const execution = await registry.execute(
      {
        toolName: 'DelegateResearch',
        toolCallId: 'parent-hetero',
        input: { tasks: ['Inspect module layout.'], mode: 'fork', role: 'scout' }
      },
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    const fastRequest = fastProvider.getState().requests[0]
    expect(JSON.stringify(fastRequest.messages)).not.toContain('PARENT_KV_PREFIX_SECRET')
    expect(fastRequest.tools?.map((tool) => tool.name)).toEqual([
      'Read',
      'Glob',
      'Grep',
      'ReadToolResult',
      'RunToolProgram'
    ])
    expect(fastRequest.sessionId).toBe('research-parent-hetero')
    expect(fastRequest.thinkingEffort).toBe('low')

    const parsed = JSON.parse(execution.result.output)
    expect(parsed[0]).toMatchObject({
      status: 'completed',
      roleUsed: 'scout',
      forkFallbackReason: 'heterogeneous_model'
    })
    expect(execution.trace.details).toMatchObject({
      mode: 'isolated',
      forkFallbackReason: 'heterogeneous_model',
      workerUsage: { stepsWithUsage: 1 }
    })
  })

  it('user sets maxTotalWorkerTokens when cumulative worker usage hits budget, then subsequent delegations are rejected', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-token-budget-')
    const readRegistryFactory = () =>
      new ToolRegistry(cwd, [
        registerTool(createReadTool()),
        registerTool(createGlobTool()),
        registerTool(createGrepTool())
      ])

    const stream = vi.fn<ChatProvider['stream']>(async () =>
      response(
        { type: 'text-delta', id: 'r', delta: 'Budgeted report.' },
        providerFinish({
          reason: 'stop',
          usage: { inputTokens: 600, outputTokens: 200, totalTokens: 800 }
        })
      )
    )
    const registry = new ToolRegistry(cwd, [
      registerTool(
        createDelegateResearchTool(provider(stream), readRegistryFactory, undefined, {
          maxTotalWorkerTokens: 750
        })
      )
    ])

    const first = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'tok-1', input: { tasks: ['First lookup'] } },
      new AbortController().signal
    )
    expect(first.result.isError).toBe(false)
    expect(first.trace.details).toMatchObject({
      workerUsage: { totalTokens: 800, stepsWithUsage: 1 },
      totalTurnWorkerTokens: 800
    })

    const second = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'tok-2', input: { tasks: ['Second lookup'] } },
      new AbortController().signal
    )
    expect(second.result.isError).toBe(true)
    expect(second.result.output).toContain('research token budget')
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('user sets maxConsecutiveFailures when workers hit identical errors, then circuit breaker stops further calls', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-circuit-breaker-')
    const readRegistryFactory = () =>
      new ToolRegistry(cwd, [
        registerTool(createReadTool()),
        registerTool(createGlobTool()),
        registerTool(createGrepTool())
      ])

    let callIndex = 0
    const stream = vi.fn<ChatProvider['stream']>(async () => {
      callIndex += 1
      if (callIndex === 2) return answer('Recovered once')
      throw new Error('upstream 503 overloaded')
    })
    const registry = new ToolRegistry(cwd, [
      registerTool(
        createDelegateResearchTool(provider(stream), readRegistryFactory, undefined, {
          maxConsecutiveFailures: 2
        })
      )
    ])
    const signal = new AbortController().signal

    // Failure 1 -> Success (resets consecutive failure counter) -> Failure 2 -> Failure 3 (opens breaker).
    const firstFail = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'cb-1', input: { tasks: ['Task 1'] } },
      signal
    )
    expect(firstFail.result.isError).toBe(true)

    const recovery = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'cb-2', input: { tasks: ['Task 2'] } },
      signal
    )
    expect(recovery.result.isError).toBe(false)

    const secondFail = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'cb-3', input: { tasks: ['Task 3'] } },
      signal
    )
    expect(secondFail.result.isError).toBe(true)

    const thirdFail = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'cb-4', input: { tasks: ['Task 4'] } },
      signal
    )
    expect(thirdFail.result.isError).toBe(true)
    expect(stream).toHaveBeenCalledTimes(4)

    const blocked = await registry.execute(
      { toolName: 'DelegateResearch', toolCallId: 'cb-5', input: { tasks: ['Task 5'] } },
      signal
    )
    expect(blocked.result.isError).toBe(true)
    expect(blocked.result.output).toContain('circuit breaker')
    expect(stream).toHaveBeenCalledTimes(4)
  })

  it('user enables full profile on createAgentSession when delegating research, then isolated and forked calls succeed', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-l3-harness-')
    await writeFile(join(cwd, 'guide.txt'), 'headless-l3-fact', 'utf8')

    const faux = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        // Turn 1 Step 1 (parent): delegates a forked investigation.
        fauxResponse([
          fauxToolCall(
            'DelegateResearch',
            { tasks: ['Read guide.txt and report its content.'], mode: 'fork' },
            'l3-delegate-fork'
          )
        ]),
        // Forked worker Step 1: reads guide.txt.
        fauxResponse([fauxToolCall('Read', { file_path: 'guide.txt' }, 'l3-worker-read')]),
        // Forked worker Step 2: reports findings.
        (input) => {
          const toolMessage = input.messages.at(-1)
          const output =
            toolMessage?.role === 'tool' ? (toolMessage.parts[0]?.output ?? '') : 'missing'
          return fauxResponse(`Found: ${output}`)
        },
        // Turn 1 Step 2 (parent): finishes turn.
        fauxResponse('Turn 1 complete using forked research.'),
        // Turn 2 Step 1 (parent): delegates an isolated investigation (confirming per-turn budget reset).
        fauxResponse([
          fauxToolCall(
            'DelegateResearch',
            { tasks: ['Summarize layout.'], mode: 'isolated' },
            'l3-delegate-isolated'
          )
        ]),
        // Isolated worker Step 1.
        fauxResponse('Isolated worker summary.'),
        // Turn 2 Step 2 (parent): finishes turn.
        fauxResponse('Turn 2 complete using isolated research.')
      ]
    })

    const harness = await createAgentSession({
      provider: faux,
      cwd,
      toolProfile: 'full',
      discoverGuidance: false,
      discoverSkills: false,
      cacheRetention: 'short',
      approval: 'auto-approve'
    })

    try {
      expect(harness.getActiveTools()).toContain('DelegateResearch')

      const turn1 = await harness.prompt('Investigate guide.txt with forked research.')
      expect(turn1.text).toBe('Turn 1 complete using forked research.')
      const forkTrace = turn1.toolTraces.find((trace) => trace.toolName === 'DelegateResearch')
      expect(forkTrace?.isError).toBe(false)
      expect(forkTrace?.output).toContain('headless-l3-fact')
      expect(forkTrace?.details).toMatchObject({ mode: 'fork', completedTasks: 1 })

      // Forked worker Step 1 inherited the parent's exact Token-0 tools and warm prefix.
      const requests = faux.getState().requests
      expect(requests[1].tools).toEqual(requests[0].tools)
      expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(
        requests[0].messages
      )

      const turn2 = await harness.prompt('Now run an isolated summary.')
      expect(turn2.text).toBe('Turn 2 complete using isolated research.')
      const isolatedTrace = turn2.toolTraces.find((trace) => trace.toolName === 'DelegateResearch')
      expect(isolatedTrace?.isError).toBe(false)
      expect(isolatedTrace?.details).toMatchObject({ mode: 'isolated', completedTasks: 1 })
    } finally {
      await harness.dispose()
    }
  })

  it('user runs parallel research with hooks and taint tracking when workers call tools, then extraRegistry enforces hooks and isolates approvals', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegate-extra-hooks-')
    await writeFile(join(cwd, 'a.txt'), 'alpha-file', 'utf8')
    await writeFile(join(cwd, 'b.txt'), 'beta-file', 'utf8')

    const interceptedTools: string[] = []
    const auditedTools: AuthorizationAuditRecord[] = []
    const observedTaints: ProgramTaintSummary[] = []
    const approvalRequests: ToolApprovalRequest[] = []

    const registry = createWorkspaceTools(cwd, {
      onProgramTaintObserved: (summary) => observedTaints.push(summary),
      onAuthorizationDecision: (record) => auditedTools.push(record),
      interceptors: {
        beforeToolCall({ toolName, input }) {
          interceptedTools.push(toolName)
          if (toolName === 'Read' && input.file_path === 'b.txt') {
            return { action: 'ask', reason: 'Approve read of b.txt' }
          }
          return { action: 'allow' }
        }
      },
      requestApproval: async (request) => {
        approvalRequests.push(request)
        // Deny worker 0, allow worker 1 so denial isolation is proved across parallel workers.
        return request.toolCallId.includes('research-1')
      },
      researchProvider: provider(async (input) => {
        const lastMessage = input.messages.at(-1)
        if (lastMessage?.role === 'tool') {
          return answer(lastMessage.parts.map((part) => `${part.isError}:${part.output}`).join('|'))
        }
        const taskText = lastMessage?.parts[0]?.type === 'text' ? lastMessage.parts[0].text : ''
        if (taskText === 'Task-0') {
          return response({
            type: 'tool-input-available',
            toolCallId: 'prog-0',
            toolName: 'RunToolProgram',
            input: { steps: [{ tool: 'Read', input: { file_path: 'b.txt' } }] }
          })
        }
        return response({
          type: 'tool-input-available',
          toolCallId: 'prog-1',
          toolName: 'RunToolProgram',
          input: {
            steps: [
              { tool: 'Read', input: { file_path: 'a.txt' } },
              { tool: 'Read', input: { file_path: 'b.txt' } }
            ]
          }
        })
      })
    })

    const execution = await registry.execute(
      delegate(['Task-0', 'Task-1']),
      new AbortController().signal
    )

    expect(execution.result.isError).toBe(false)
    // extraRegistry enforced parent's interceptors and onAuthorizationDecision for RunToolProgram.
    expect(interceptedTools).toContain('RunToolProgram')
    expect(auditedTools.some((record) => record.toolName === 'RunToolProgram')).toBe(true)
    // Taint observed in worker reads propagated back to parent.
    expect(observedTaints.some((summary) => summary.privateDataRead)).toBe(true)
    // Parallel research workers received distinct attributed toolCallIds and isolated denial caches.
    const approvalIds = approvalRequests.map((req) => req.toolCallId)
    expect(approvalIds).toHaveLength(2)
    expect(approvalIds.some((id) => id.startsWith('parent::worker:research-0:'))).toBe(true)
    expect(approvalIds.some((id) => id.startsWith('parent::worker:research-1:'))).toBe(true)
    const parsedResults = JSON.parse(execution.result.output)
    expect(parsedResults[0].report).toContain('Permission denied')
    expect(parsedResults[1].report).toContain('beta-file')
  })
})
