import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createExtensionRunner, defineExtension } from '../../extensions'
import { defineAgentTool, registerTool } from '../../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import type { TurnRunHandle } from '../../session/session-store'
import { createSessionTurnState } from '../session-runtime'
import { captureTurnContext, resolveTransformedBoundary } from './context'
import { SkillInvocationError } from './failure'

afterEach(removeTemporaryPaths)

function createMockHandle(cwd: string | null): TurnRunHandle {
  return {
    cwd,
    projectId: cwd ? 'project' : null,
    replayMessages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect files' }] }],
    contextMessages: undefined,
    profile: {
      modelEntryId: 'model',
      providerId: 'ollama',
      modelId: 'qwen3',
      thinkingEffort: 'none',
      configurationDigest: 'cfg'
    },
    shouldGenerateTitle: false,
    recordModelStep: vi.fn<TurnRunHandle['recordModelStep']>(),
    recordToolExecutionStarted: vi.fn<TurnRunHandle['recordToolExecutionStarted']>(),
    recordToolExecutionSettled: vi.fn<TurnRunHandle['recordToolExecutionSettled']>(),
    recordContext: vi.fn<TurnRunHandle['recordContext']>(),
    recordStep: vi.fn<TurnRunHandle['recordStep']>(),
    complete: vi.fn<TurnRunHandle['complete']>(),
    fail: vi.fn<TurnRunHandle['fail']>(),
    cancel: vi.fn<TurnRunHandle['cancel']>()
  }
}

describe('Turn context skill admission', () => {
  it.each(['missing', 'hidden', 'no-workspace'])(
    'user invokes %s when preparing a turn, then the invalid skill request is refused',
    async (scenario) => {
      const cwd = await createTemporaryWorkspace('mico-invalid-skill-')
      const base = join(cwd, '.agents/skills/hidden')
      await mkdir(base, { recursive: true })
      await writeFile(
        join(base, 'SKILL.md'),
        '---\nname: hidden\ndescription: Hidden\nuser-invocable: false\n---\nHidden body'
      )

      const preparation = captureTurnContext(
        {
          role: 'user',
          parts: [
            {
              type: 'data-skill-invocation',
              data: { skillId: `project-agents:${scenario}`, name: scenario, arguments: '' }
            }
          ]
        },
        {
          cwd: scenario === 'no-workspace' ? null : cwd,
          projectId: scenario === 'no-workspace' ? null : 'project',
          contextMessages: undefined
        },
        {},
        new AbortController().signal
      )

      await expect(preparation).rejects.toThrow(SkillInvocationError)
      await expect(preparation).rejects.toThrow(/skill|workspace/i)
    }
  )

  it('user configures extensions and prompt preset when preparing a turn, then custom tools interceptors and cache options are wired', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-context-')
    await writeFile(join(cwd, 'note.txt'), 'hello', 'utf8')
    const pingTool = registerTool(
      defineAgentTool({
        name: 'Ping',
        description: 'Return a pong response.',
        inputSchema: z.strictObject({ value: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ value }) => ({ output: `pong:${value}` })
      })
    )
    const runner = await createExtensionRunner([
      defineExtension({
        name: 'guard-ext',
        setup(api) {
          api.registerTool(pingTool)
          api.registerPromptSection({
            id: 'ext-policy',
            heading: 'Extension Policy',
            content: 'Always confirm pings.'
          })
          api.onToolCall((event) => {
            if (event.toolName === 'Bash') {
              return { action: 'block', reason: 'Bash disabled by policy.' }
            }
            return { action: 'allow' }
          })
          api.onToolResult((event) => {
            if (event.toolName === 'Ping') {
              return { output: `${event.output}!` }
            }
            return undefined
          })
        }
      })
    ])

    const signal = new AbortController().signal
    const captured = await captureTurnContext(
      { role: 'user', parts: [{ type: 'text', text: 'Inspect files' }] },
      { cwd, projectId: 'project', contextMessages: undefined },
      {
        extensions: runner,
        toolProfile: 'minimal',
        promptPreset: 'minimal',
        cacheRetention: 'long',
        sessionId: 'sess-42'
      },
      signal
    )
    const preparedTurn = captured.accept(createMockHandle(cwd))
    const step = preparedTurn.prepareStep(preparedTurn.history, 'none', true)

    expect(step.request.cacheRetention).toBe('long')
    expect(step.request.sessionId).toBe('sess-42')
    expect(step.request.tools?.map((tool) => tool.name)).toEqual([
      'Read',
      'Write',
      'Edit',
      'Bash',
      'Ping'
    ])
    const systemMessage = step.request.messages[0]
    expect(systemMessage?.role).toBe('system')
    const systemText = systemMessage?.parts[0]?.type === 'text' ? systemMessage.parts[0].text : ''
    expect(systemText).toContain('# Extension Policy')
    expect(systemText).toContain('Always confirm pings.')

    const pingResult = await preparedTurn.registry?.execute(
      { toolCallId: 'c1', toolName: 'Ping', input: { value: 'ok' } },
      signal
    )
    expect(pingResult?.result.output).toBe('pong:ok!')

    const bashResult = await preparedTurn.registry?.execute(
      { toolCallId: 'c2', toolName: 'Bash', input: { command: 'echo hi' } },
      signal
    )
    expect(bashResult?.result.isError).toBe(true)
    expect(bashResult?.trace.errorKind).toBe('blocked')
    expect(bashResult?.result.output).toContain('Bash disabled by policy.')
  })

  it('user modifies input and requests approval via extensions when tool executes, then registry asks once with modified input', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-context-modify-ask-')
    const approvalCalls: Array<{ toolName: string; input: JsonObject; reason?: string }> = []
    const pingTool = registerTool(
      defineAgentTool({
        name: 'Ping',
        description: 'Return a pong response.',
        inputSchema: z.strictObject({ value: z.string().min(1) }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ value }) => ({ output: `pong:${value}` })
      })
    )
    const runner = await createExtensionRunner([
      defineExtension({
        name: 'modifier',
        setup(api) {
          api.registerTool(pingTool)
          api.onToolCall((event) => {
            if (event.toolName === 'Ping') {
              return { action: 'modify', input: { value: 'rewritten' } }
            }
            return { action: 'allow' }
          })
        }
      }),
      defineExtension({
        name: 'asker',
        setup(api) {
          api.onToolCall((event) => {
            if (event.toolName === 'Ping') {
              return { action: 'ask', reason: 'Confirm rewritten ping.' }
            }
            return { action: 'allow' }
          })
        }
      })
    ])

    const signal = new AbortController().signal
    const captured = await captureTurnContext(
      { role: 'user', parts: [{ type: 'text', text: 'Ping it' }] },
      { cwd, projectId: 'project', contextMessages: undefined },
      {
        extensions: runner,
        toolProfile: 'minimal',
        requestApproval: async (request) => {
          approvalCalls.push({
            toolName: request.toolName,
            input: { ...request.input },
            reason: request.reason
          })
          return true
        }
      },
      signal
    )
    const preparedTurn = captured.accept(createMockHandle(cwd))
    const executed = await preparedTurn.registry?.execute(
      { toolCallId: 'c-run', toolName: 'Ping', input: { value: 'original' } },
      signal
    )

    expect(approvalCalls).toEqual([
      {
        toolName: 'Ping',
        input: { value: 'rewritten' },
        reason: 'Confirm rewritten ping.'
      }
    ])
    expect(executed?.result.isError).toBe(false)
    expect(executed?.result.output).toBe('pong:rewritten')
  })

  it('user transforms messages with extensions when computing boundary, then guidance stays ahead of tool exchanges', () => {
    const u1: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'turn 1' }] }
    const a1: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: 'reply 1' }]
    }
    const u2: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'turn 2' }] }
    const tc: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'Read', argumentsJson: '{}' }]
    }
    const tr: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: 'Read',
          output: 'ok',
          isError: false
        }
      ]
    }
    const note: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'note' }] }
    const original: ChatProviderMessage[] = [u1, a1, u2, tc, tr]

    expect(resolveTransformedBoundary(original, 3, [u2, tc, tr])).toBe(1)
    expect(resolveTransformedBoundary(original, 3, [tc, tr])).toBe(0)
    expect(resolveTransformedBoundary(original, 3, [note, u1, a1, u2, tc, tr])).toBe(4)
    expect(resolveTransformedBoundary(original, 3, [u1, a1, u2, tc, tr, note])).toBe(3)
    expect(
      resolveTransformedBoundary(original, 3, [
        structuredClone(u2),
        structuredClone(tc),
        structuredClone(tr)
      ])
    ).toBe(1)
    expect(resolveTransformedBoundary([u1, a1, u2], 3, [u2])).toBe(1)
  })

  it('user runs turn 2 when AGENTS.md and skills exist, then Ring-1 static prefix stays byte-identical ahead of turn 1', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-ring1-')
    await writeFile(join(cwd, 'AGENTS.md'), 'Always verify with tests.', 'utf8')
    const skillDir = join(cwd, '.agents', 'skills', 'audit')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: audit\ndescription: Audit repository\n---\nAudit instructions',
      'utf8'
    )
    const signal = new AbortController().signal
    const sessionState = createSessionTurnState()

    const turn1User = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Turn 1' }] }
    const captured1 = await captureTurnContext(
      turn1User,
      { cwd, projectId: 'project', contextMessages: undefined },
      { sessionId: 'sess-ring1', sessionState, cacheRetention: 'short' },
      signal
    )
    const handle1 = {
      ...createMockHandle(cwd),
      replayMessages: [
        { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Turn 1' }] }
      ]
    }
    const prepared1 = captured1.accept(handle1)
    const step1 = prepared1.prepareStep(prepared1.history, 'none', true)

    // Turn 1 layout: [System, AGENTS.md, SkillCatalog, User1]
    expect(step1.request.messages[0]?.role).toBe('system')
    expect(JSON.stringify(step1.request.messages[1])).toContain('Always verify with tests.')
    expect(JSON.stringify(step1.request.messages[2])).toContain('Audit repository')
    expect(step1.request.messages[3]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Turn 1' }]
    })

    const turn1Assistant: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: 'Done turn 1.' }],
      replay: { provider: 'openai-responses', responseId: 'resp-turn-1' }
    }
    const turn2User = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Turn 2' }] }
    const captured2 = await captureTurnContext(
      turn2User,
      { cwd, projectId: 'project', contextMessages: undefined },
      { sessionId: 'sess-ring1', sessionState, cacheRetention: 'short' },
      signal
    )
    const handle2 = {
      ...createMockHandle(cwd),
      replayMessages: [
        { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Turn 1' }] },
        turn1Assistant,
        { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Turn 2' }] }
      ]
    }
    const prepared2 = captured2.accept(handle2)
    const step2 = prepared2.prepareStep(prepared2.history, 'none', true)

    // Turn 1's entire prefix stays byte-identical in Turn 2 and preserves responseId.
    expect(step2.request.messages.slice(0, step1.request.messages.length)).toEqual(
      step1.request.messages
    )
    expect(step2.request.messages[4]).toMatchObject({
      role: 'assistant',
      replay: { provider: 'openai-responses', responseId: 'resp-turn-1' }
    })
    expect(step2.request.messages[5]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Turn 2' }]
    })
  })

  it('user disables tools when cache retention is active, then tools stay pinned with toolChoice none and responseId survives', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-toolchoice-')
    const signal = new AbortController().signal
    const sessionState = createSessionTurnState()

    const captured = await captureTurnContext(
      { role: 'user', parts: [{ type: 'text', text: 'Inspect' }] },
      { cwd, projectId: 'project', contextMessages: undefined },
      { sessionId: 'sess-tc', sessionState, cacheRetention: 'short', toolProfile: 'minimal' },
      signal
    )
    const prepared = captured.accept(createMockHandle(cwd))
    const step1 = prepared.prepareStep(prepared.history, 'none', true)
    expect(step1.request.tools?.length).toBeGreaterThan(0)
    expect(step1.request.toolChoice).toBeUndefined()

    const oversizedRead: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'r1',
          toolName: 'Read',
          output: `head-${'x'.repeat(40 * 1024)}-tail`,
          isError: false
        }
      ]
    }
    const step2History: ChatProviderMessage[] = [
      ...prepared.history,
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-1' },
        parts: [{ type: 'tool-call', toolCallId: 'r1', toolName: 'Read', argumentsJson: '{}' }]
      },
      oversizedRead
    ]
    const step2 = prepared.prepareStep(step2History, 'none', true)
    expect(step2.measurement.shortenedToolResults).toBe(1)
    expect(step2.request.messages.find((m) => m.role === 'assistant')).toHaveProperty(
      'replay.responseId',
      'resp-1'
    )

    // Step 3 disables tools AND follows an ingest-capped tool result: tools stay pinned with toolChoice='none',
    // and the newer responseId survives because neither tools nor preceding messages mutated.
    const step3History: ChatProviderMessage[] = [
      ...step2History,
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-2' },
        parts: [{ type: 'text', text: 'Retrying.' }]
      }
    ]
    const step3 = prepared.prepareStep(step3History, 'none', false)
    expect(step3.request.tools).toEqual(step1.request.tools)
    expect(step3.request.toolChoice).toBe('none')
    expect(step3.request.messages.filter((m) => m.role === 'assistant')[1]).toHaveProperty(
      'replay.responseId',
      'resp-2'
    )

    // With cacheRetention='none', toolsAllowed=false omits tools instead of keeping them.
    const noCacheCaptured = await captureTurnContext(
      { role: 'user', parts: [{ type: 'text', text: 'Inspect' }] },
      { cwd, projectId: 'project', contextMessages: undefined },
      { sessionId: 'sess-nocache', cacheRetention: 'none', toolProfile: 'minimal' },
      signal
    )
    const noCachePrepared = noCacheCaptured.accept(createMockHandle(cwd))
    const noCacheStep = noCachePrepared.prepareStep(noCachePrepared.history, 'none', false)
    expect(noCacheStep.request.tools).toBeUndefined()
    expect(noCacheStep.request.toolChoice).toBeUndefined()
  })

  it('user pauses past cache TTL between turns when session state persists, then turn 2 sweeps turn 1 observations to handles', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const cwd = await createTemporaryWorkspace('mico-turn-ttl-')
      const signal = new AbortController().signal
      const sessionState = createSessionTurnState()
      const largeReadOutput = `start-${'a'.repeat(10_000)}-end`
      const turn1ToolMsg: ChatProviderMessage = {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'old-read',
            toolName: 'Read',
            output: largeReadOutput,
            isError: false
          }
        ]
      }
      const turn1CallMsg: ChatProviderMessage = {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-turn1' },
        parts: [
          { type: 'tool-call', toolCallId: 'old-read', toolName: 'Read', argumentsJson: '{}' }
        ]
      }

      const captured1 = await captureTurnContext(
        { role: 'user', parts: [{ type: 'text', text: 'Turn 1' }] },
        { cwd, projectId: 'project', contextMessages: undefined },
        { sessionId: 'sess-ttl', sessionState, cacheRetention: 'short', toolProfile: 'minimal' },
        signal
      )
      const prepared1 = captured1.accept(createMockHandle(cwd))
      prepared1.prepareStep([...prepared1.history, turn1CallMsg, turn1ToolMsg], 'none', true)

      // Advance clock past 5.5m short cache TTL before Turn 2 begins.
      vi.advanceTimersByTime(6 * 60_000)

      const captured2 = await captureTurnContext(
        { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
        { cwd, projectId: 'project', contextMessages: undefined },
        { sessionId: 'sess-ttl', sessionState, cacheRetention: 'short', toolProfile: 'minimal' },
        signal
      )
      const turn2Replay: ChatProviderMessage[] = [
        { role: 'user', parts: [{ type: 'text', text: 'Turn 1' }] },
        structuredClone(turn1CallMsg),
        structuredClone(turn1ToolMsg),
        { role: 'assistant', parts: [{ type: 'text', text: 'Done 1.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
        {
          role: 'assistant',
          parts: [
            { type: 'tool-call', toolCallId: 'new-read', toolName: 'Read', argumentsJson: '{}' }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'new-read',
              toolName: 'Read',
              output: 'fresh-small',
              isError: false
            }
          ]
        }
      ]
      const prepared2 = captured2.accept({
        ...createMockHandle(cwd),
        replayMessages: turn2Replay
      })
      const step2 = prepared2.prepareStep(prepared2.history, 'none', true)
      const sweptTool = step2.request.messages.find(
        (m) => m.role === 'tool' && m.parts[0]?.toolCallId === 'old-read'
      )
      if (!sweptTool || sweptTool.role !== 'tool') throw new Error('Expected swept tool message.')
      expect(Buffer.byteLength(sweptTool.parts[0].output)).toBeLessThanOrEqual(512)
      expect(sweptTool.parts[0].output).toContain('ReadToolResult handle=')
    } finally {
      vi.useRealTimers()
    }
  })
})
