import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxToolCall,
  type ProviderUsage
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createAgentController } from './agent-controller'
import type { AgentEvent, ToolCall, ToolExecutionPort } from './contracts'
import { runModelLoop, StepLimitError } from './model-loop'
import { RepeatedToolFailures } from './repeated-tool-failures'
import {
  createChildTelemetryContext,
  createTelemetryCollector,
  summarizeStepUsages
} from './telemetry'

describe('zero-ALS telemetry and loop guards', () => {
  it('user summarizes step usage when counters are absent or zero, then missing stays null and zero stays zero', () => {
    const missing = summarizeStepUsages([undefined, undefined])
    expect(missing).toMatchObject({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 0,
      usageStatus: 'missing'
    })

    const partialUsage: ProviderUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    const partial = summarizeStepUsages([partialUsage, undefined])
    expect(partial).toMatchObject({
      inputTokens: 100,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: 20,
      reasoningTokens: null,
      totalTokens: 120,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 1,
      usageStatus: 'partial'
    })

    const complete = summarizeStepUsages([
      { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, totalTokens: 120 },
      { inputTokens: 20, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 }
    ])
    expect(complete).toMatchObject({
      inputTokens: 120,
      cachedInputTokens: 80,
      cacheWriteTokens: null,
      outputTokens: 30,
      totalTokens: 230,
      totalInputTokens: 200,
      cacheHitRate: 0.4,
      stepsTotal: 2,
      stepsWithUsage: 2,
      stepsReportingCacheRead: 2,
      usageStatus: 'complete'
    })
  })

  it('user attaches TelemetryContext when running the model loop, then content-free spans link turn, steps, and tools', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-eval-1' })
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'secret.txt' }, 'call-1')]),
        fauxResponse([fauxText('TOP_SECRET_PROMPT_OUTPUT')])
      ]
    })
    const registry: ToolExecutionPort = {
      async executeBatch(calls) {
        return calls.map((call) => ({
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'TOP_SECRET_FILE_BODY',
            isError: false
          },
          trace: {
            ...call,
            output: 'TOP_SECRET_FILE_BODY',
            isError: false,
            startedAt: 10,
            finishedAt: 22,
            durationMs: 12
          }
        }))
      }
    }

    await runModelLoop({
      provider,
      registry,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'TOP_SECRET_USER_PROMPT' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      telemetry: createChildTelemetryContext(collector.context, 'root-span')
    })

    const summary = collector.snapshot()
    expect(summary.traceId).toBe('trace-eval-1')
    expect(summary.stepCount).toBe(2)
    expect(summary.toolCalls).toBe(1)
    expect(summary.toolSuccesses).toBe(1)
    expect(summary.toolFailures).toBe(0)
    expect(summary.ttftMs).not.toBeNull()
    expect(summary.usage.usageStatus).toBe('complete')

    const turnSpan = summary.spans.find((span) => span.kind === 'turn')
    const stepSpans = summary.spans.filter((span) => span.kind === 'model_step')
    const toolSpan = summary.spans.find((span) => span.kind === 'tool_execution')
    expect(turnSpan?.parentSpanId).toBe('root-span')
    expect(stepSpans[0]?.parentSpanId).toBe(turnSpan?.spanId)
    expect(toolSpan?.parentSpanId).toBe(stepSpans[0]?.spanId)

    // Privacy invariant: spans must never leak prompts, tool inputs, or outputs.
    const serialized = JSON.stringify(summary)
    expect(serialized).not.toContain('TOP_SECRET_USER_PROMPT')
    expect(serialized).not.toContain('TOP_SECRET_FILE_BODY')
    expect(serialized).not.toContain('TOP_SECRET_PROMPT_OUTPUT')
    expect(serialized).not.toContain('secret.txt')
  })

  it('user hits maxSteps when telemetry is active, then the turn span still closes with step_limit errorKind', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-limit' })
    const provider = createFauxChatProvider({
      responses: [fauxResponse([fauxToolCall('Ping', {}, 'c1')])]
    })
    const registry: ToolExecutionPort = {
      async executeBatch(calls) {
        return calls.map((call) => ({
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'ok',
            isError: false
          },
          trace: {
            ...call,
            output: 'ok',
            isError: false,
            startedAt: 1,
            finishedAt: 2,
            durationMs: 1
          }
        }))
      }
    }

    await expect(
      runModelLoop({
        provider,
        registry,
        maxSteps: 1,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Loop.' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        telemetry: collector.context
      })
    ).rejects.toBeInstanceOf(StepLimitError)

    const turnSpan = collector.snapshot().spans.find((span) => span.kind === 'turn')
    expect(turnSpan?.status).toBe('error')
    expect(turnSpan?.errorKind).toBe('step_limit')
  })

  it('user injects continuationPrompt from onAfterStep when agent tries to stop, then history stays synced across steps', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First draft.'), fauxResponse('Verified final answer.')]
    })
    const events: AgentEvent[] = []
    let nudged = false
    const controller = createAgentController({
      provider,
      onAfterStep: (step) => {
        if (step.toolResults.length === 0 && !nudged) {
          nudged = true
          return { action: 'continue', continuationPrompt: 'Run verification before finishing.' }
        }
        return undefined
      }
    })
    controller.subscribe((event) => events.push(event))

    const result = await controller.prompt('Fix bug.')

    expect(result.text).toBe('Verified final answer.')
    expect(result.steps).toHaveLength(2)
    expect(events.some((event) => event.type === 'continuation_injected')).toBe(true)
    expect(
      result.messages.some(
        (msg) =>
          msg.role === 'user' &&
          msg.parts.some(
            (part) => part.type === 'text' && part.text === 'Run verification before finishing.'
          )
      )
    ).toBe(true)
  })

  it('user oscillates between two failing tool calls when no call succeeds, then the sliding window warns on repeat', () => {
    const guard = new RepeatedToolFailures()
    const callA: ToolCall = { toolCallId: 'a', toolName: 'Edit', input: { file_path: 'a.ts' } }
    const callB: ToolCall = { toolCallId: 'b', toolName: 'Edit', input: { file_path: 'b.ts' } }
    const errA = {
      type: 'tool-result' as const,
      toolCallId: 'a',
      toolName: 'Edit',
      output: 'fail',
      isError: true
    }
    const errB = {
      type: 'tool-result' as const,
      toolCallId: 'b',
      toolName: 'Edit',
      output: 'fail',
      isError: true
    }

    expect(guard.observe([callA], [errA])).toBeUndefined()
    expect(guard.observe([callB], [errB])).toBeUndefined()
    expect(guard.observe([callA], [errA])).toBeUndefined()
    expect(guard.observe([callB], [errB])).toBeUndefined()
    const warning = guard.observe([callA], [errA])
    expect(warning).toContain('Edit')
    expect(warning).toContain('failed with identical arguments')
    expect(guard.toolsAllowed).toBe(true)
  })
})
