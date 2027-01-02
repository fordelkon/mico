import {
  type ChatProviderStreamInput,
  isProviderFinish,
  type ProviderStreamPart
} from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { defineAgentTool, registerTool, ToolRegistry } from '@mico/coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../__tests__/test-helpers'
import {
  CassetteReplayExhaustedError,
  cassetteToolOutputsToMap,
  createRecordingProvider,
  createReplayProvider,
  createToolOutputReplayInterceptor
} from './cassette'

async function collectParts(
  stream: AsyncIterable<ProviderStreamPart>
): Promise<ProviderStreamPart[]> {
  const parts: ProviderStreamPart[] = []
  for await (const part of stream) {
    parts.push(part)
  }
  return parts
}

describe('eval cassettes and tool output replay', () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user records and replays multi-step streams when using cassettes, then replay uses zero live calls and errors when exhausted', async () => {
    const customSecret = 'top-secret-api-value-999'
    const liveProvider = createFauxChatProvider({
      responses: [
        fauxResponse(
          [
            fauxThinking(`checking key ${customSecret}`),
            fauxToolCall('Read', { file_path: 'src/calc.mjs' }, 'call-1')
          ],
          {
            finishReason: 'tool-calls',
            usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 }
          }
        ),
        fauxResponse([fauxText('Fixed with Bearer abcdefghijklmnopqrstuvwx cleanly.')], {
          finishReason: 'stop',
          usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }
        })
      ]
    })

    const { provider: recordingProvider, getCassette } = createRecordingProvider(liveProvider, {
      modelId: 'claude-sonnet-4-test',
      redactSecrets: [customSecret]
    })

    const signal = new AbortController().signal
    const step1Input: ChatProviderStreamInput = {
      messages: [
        {
          role: 'user',
          parts: [{ type: 'text', text: `Inspect src/calc.mjs using ${customSecret}` }]
        }
      ],
      thinkingEffort: 'medium',
      cacheRetention: 'short',
      signal
    }
    const liveStep1 = await collectParts(await recordingProvider.stream(step1Input))
    // Live stream must stay transparent to the caller.
    expect(
      liveStep1.some((part) => part.type === 'reasoning-delta' && part.delta.includes(customSecret))
    ).toBe(true)

    const step2Input: ChatProviderStreamInput = {
      messages: [
        ...step1Input.messages,
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/calc.mjs"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'Read',
              output: `export const token = "${customSecret}"`,
              isError: false
            }
          ]
        }
      ],
      thinkingEffort: 'low',
      signal
    }
    await collectParts(await recordingProvider.stream(step2Input))
    expect(liveProvider.getState().callCount).toBe(2)

    const cassette = getCassette()
    expect(cassette.schemaVersion).toBe(1)
    expect(cassette.modelId).toBe('claude-sonnet-4-test')
    expect(cassette.steps).toHaveLength(2)
    expect(cassette.steps[0].requestSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(cassette.steps[0].finishReason).toBe('tool-calls')
    expect(cassette.steps[0].usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165
    })
    expect(cassette.steps[1].finishReason).toBe('stop')
    expect(cassette.toolOutputs.Read).toEqual([
      { output: 'export const token = "[REDACTED]"', isError: false }
    ])

    // Cassette must redact both custom and builtin secrets.
    const serializedCassette = JSON.stringify(cassette)
    expect(serializedCassette).not.toContain(customSecret)
    expect(serializedCassette).not.toContain('abcdefghijklmnopqrstuvwx')

    // Replay offline with zero calls to liveProvider.
    const replayProvider = createReplayProvider(cassette)
    const replayed1 = await collectParts(await replayProvider.stream(step1Input))
    const replayed2 = await collectParts(await replayProvider.stream(step2Input))

    expect(liveProvider.getState().callCount).toBe(2)
    expect(replayed1.some((part) => part.type === 'tool-input-available')).toBe(true)
    const finish2 = replayed2.find(isProviderFinish)
    expect(finish2?.reason).toBe('stop')
    expect(finish2?.usage).toEqual({ inputTokens: 200, outputTokens: 30, totalTokens: 230 })

    // Exceeding recorded steps throws CassetteReplayExhaustedError with step metadata.
    await expect(replayProvider.stream(step2Input)).rejects.toThrow(CassetteReplayExhaustedError)
    await expect(replayProvider.stream(step2Input)).rejects.toMatchObject({
      name: 'CassetteReplayExhaustedError',
      stepIndex: 2,
      recordedSteps: 2
    })
  })

  it('user replays tool outputs through ToolRegistry interceptors when swapping models, then recorded tools have zero side effects', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-replay-')
    let bashExecutions = 0
    let readExecutions = 0

    const bashTool = registerTool(
      defineAgentTool({
        name: 'Bash',
        description: 'Run shell command',
        inputSchema: z.strictObject({ command: z.string() }),
        isConcurrencySafe: () => false,
        operation: () => ({ kind: 'command' }),
        execute: async ({ command }) => {
          bashExecutions += 1
          return { output: `live-bash:${command}` }
        }
      })
    )
    const readTool = registerTool(
      defineAgentTool({
        name: 'Read',
        description: 'Read file',
        inputSchema: z.strictObject({ file_path: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ file_path }) => {
          readExecutions += 1
          return { output: `live-read:${file_path}` }
        }
      })
    )

    const recordedMap = new Map([
      [
        'Bash',
        [
          { output: 'ok 1 - historical pass', isError: false },
          { output: 'not ok 1 - historical fail', isError: true }
        ]
      ]
    ])
    const replay = createToolOutputReplayInterceptor(recordedMap)
    const registry = new ToolRegistry(cwd, [bashTool, readTool], {
      requestApproval: async () => true,
      interceptors: replay.interceptors
    })
    const signal = new AbortController().signal

    const firstBash = await registry.execute(
      { toolCallId: 'c1', toolName: 'Bash', input: { command: 'rm -rf /should-never-run' } },
      signal
    )
    expect(firstBash.result.output).toBe('ok 1 - historical pass')
    expect(firstBash.result.isError).toBe(false)
    expect(firstBash.trace.errorKind).toBeUndefined()
    expect(bashExecutions).toBe(0)

    const secondBash = await registry.execute(
      { toolCallId: 'c2', toolName: 'Bash', input: { command: 'node --test' } },
      signal
    )
    expect(secondBash.result.output).toBe('not ok 1 - historical fail')
    expect(secondBash.result.isError).toBe(true)
    expect(bashExecutions).toBe(0)

    // Unrecorded tool misses and falls through to live execution by default.
    const unrecordedRead = await registry.execute(
      { toolCallId: 'c3', toolName: 'Read', input: { file_path: 'src/calc.mjs' } },
      signal
    )
    expect(unrecordedRead.result.output).toBe('live-read:src/calc.mjs')
    expect(unrecordedRead.result.isError).toBe(false)
    expect(readExecutions).toBe(1)

    // Third Bash call exhausts recorded queue and increments misses.
    const thirdBash = await registry.execute(
      { toolCallId: 'c4', toolName: 'Bash', input: { command: 'echo fallback' } },
      signal
    )
    expect(thirdBash.result.output).toBe('live-bash:echo fallback')
    expect(bashExecutions).toBe(1)
    expect(replay.getSummary()).toEqual({ replayed: 2, misses: 2 })

    // Verify cassetteToolOutputsToMap bridges EvalCassette into strict zero-side-effect block mode.
    const strictReplay = createToolOutputReplayInterceptor(
      cassetteToolOutputsToMap({
        schemaVersion: 1,
        recordedAt: '2026-12-23T12:00:00.000Z',
        modelId: 'test-model',
        steps: [],
        toolOutputs: { Bash: [{ output: 'replayed-once', isError: false }] }
      }),
      { onMiss: 'block' }
    )
    const strictRegistry = new ToolRegistry(cwd, [bashTool], {
      requestApproval: async () => true,
      interceptors: strictReplay.interceptors
    })
    const strictHit = await strictRegistry.execute(
      { toolCallId: 's1', toolName: 'Bash', input: { command: 'echo hi' } },
      signal
    )
    expect(strictHit.result.output).toBe('replayed-once')
    expect(strictHit.result.isError).toBe(false)
    const strictMiss = await strictRegistry.execute(
      { toolCallId: 's2', toolName: 'Bash', input: { command: 'echo blocked' } },
      signal
    )
    expect(strictMiss.result.isError).toBe(true)
    expect(strictMiss.trace.errorKind).toBe('blocked')
    expect(bashExecutions).toBe(1)
    expect(strictReplay.getSummary()).toEqual({ replayed: 1, misses: 1 })
  })
})
