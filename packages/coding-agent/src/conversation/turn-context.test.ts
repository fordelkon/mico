import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createExtensionRunner, defineExtension } from '../extensions'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import type { TurnRunHandle } from './session-store'
import { captureTurnContext } from './turn-context'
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
})
