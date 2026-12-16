import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createExtensionRunner, defineExtension } from '../extensions'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import type { TurnRunHandle } from './session-store'
import {
  bridgeExtensionsToToolOptions,
  captureTurnContext,
  resolveTransformedBoundary
} from './turn-context'
import { SkillInvocationError } from './turn-failure'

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

    const bridged = bridgeExtensionsToToolOptions(runner)
    expect(bridged.hooks.preToolUse).toBeUndefined()
    const signal = new AbortController().signal
    const decision = await bridged.interceptors.beforeToolCall?.({
      toolCallId: 'c-direct',
      toolName: 'Ping',
      input: { value: 'original' },
      cwd,
      signal
    })
    expect(decision).toEqual({
      action: 'modify',
      input: { value: 'rewritten' },
      askReason: 'Confirm rewritten ping.'
    })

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
})
