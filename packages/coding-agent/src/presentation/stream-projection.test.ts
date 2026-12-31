import { emptyAggregatedUsage, type AgentEvent, type ToolExecution } from '@mico/agent-core'
import { describe, expect, it } from 'vitest'
import { projectAgentEventToTurnChunk } from './stream-projection'

function makeToolExecution(isError: boolean, output: string): ToolExecution {
  return {
    result: {
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'Read',
      output,
      isError
    },
    trace: {
      toolCallId: 'call-1',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
      output,
      isError,
      startedAt: 10,
      finishedAt: 20
    }
  }
}

describe('projectAgentEventToTurnChunk', () => {
  it('user receives text and thinking stream events when providerMetadata is absent or present, then chunks mirror metadata presence cleanly', () => {
    const metadata = { anthropic: { signature: 'sig-1' } }

    const withoutMetadataCases: Array<{
      event: AgentEvent
      expected: ReturnType<typeof projectAgentEventToTurnChunk>
    }> = [
      {
        event: { type: 'text_start', step: 1, id: 't1' },
        expected: { type: 'text-start', id: 't1' }
      },
      {
        event: { type: 'text_delta', step: 1, id: 't1', delta: 'Hello' },
        expected: { type: 'text-delta', id: 't1', delta: 'Hello' }
      },
      {
        event: { type: 'text_end', step: 1, id: 't1' },
        expected: { type: 'text-end', id: 't1' }
      },
      {
        event: { type: 'thinking_start', step: 1, id: 'r1' },
        expected: { type: 'reasoning-start', id: 'r1' }
      },
      {
        event: { type: 'thinking_delta', step: 1, id: 'r1', delta: 'Plan' },
        expected: { type: 'reasoning-delta', id: 'r1', delta: 'Plan' }
      },
      {
        event: { type: 'thinking_end', step: 1, id: 'r1' },
        expected: { type: 'reasoning-end', id: 'r1' }
      }
    ]

    for (const { event, expected } of withoutMetadataCases) {
      const projected = projectAgentEventToTurnChunk(event)
      expect(projected).toEqual(expected)
      expect(Object.hasOwn(projected ?? {}, 'providerMetadata')).toBe(false)
    }

    const withMetadataCases: Array<{
      event: AgentEvent
      expected: ReturnType<typeof projectAgentEventToTurnChunk>
    }> = [
      {
        event: { type: 'text_start', step: 1, id: 't1', providerMetadata: metadata },
        expected: { type: 'text-start', id: 't1', providerMetadata: metadata }
      },
      {
        event: {
          type: 'text_delta',
          step: 1,
          id: 't1',
          delta: 'Hello',
          providerMetadata: metadata
        },
        expected: { type: 'text-delta', id: 't1', delta: 'Hello', providerMetadata: metadata }
      },
      {
        event: { type: 'text_end', step: 1, id: 't1', providerMetadata: metadata },
        expected: { type: 'text-end', id: 't1', providerMetadata: metadata }
      },
      {
        event: { type: 'thinking_start', step: 1, id: 'r1', providerMetadata: metadata },
        expected: { type: 'reasoning-start', id: 'r1', providerMetadata: metadata }
      },
      {
        event: {
          type: 'thinking_delta',
          step: 1,
          id: 'r1',
          delta: 'Plan',
          providerMetadata: metadata
        },
        expected: { type: 'reasoning-delta', id: 'r1', delta: 'Plan', providerMetadata: metadata }
      },
      {
        event: { type: 'thinking_end', step: 1, id: 'r1', providerMetadata: metadata },
        expected: { type: 'reasoning-end', id: 'r1', providerMetadata: metadata }
      }
    ]

    for (const { event, expected } of withMetadataCases) {
      expect(projectAgentEventToTurnChunk(event)).toEqual(expected)
    }
  })

  it('user receives tool streaming and settlement events when executing tools, then chunks carry dynamic flags and wire shapes', () => {
    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_input_start',
        step: 1,
        toolCallId: 'call-1',
        toolName: 'Read'
      })
    ).toEqual({
      type: 'tool-input-start',
      toolCallId: 'call-1',
      toolName: 'Read',
      dynamic: true
    })

    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_input_delta',
        step: 1,
        toolCallId: 'call-1',
        delta: '{"file_path":'
      })
    ).toEqual({
      type: 'tool-input-delta',
      toolCallId: 'call-1',
      inputTextDelta: '{"file_path":'
    })

    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_call',
        step: 1,
        call: { toolCallId: 'call-1', toolName: 'Read', input: { file_path: 'a.ts' } }
      })
    ).toEqual({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'Read',
      input: { file_path: 'a.ts' },
      dynamic: true
    })

    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_call_error',
        step: 1,
        toolCallId: 'call-2',
        toolName: 'Read',
        input: '{bad',
        errorText: 'Invalid JSON.'
      })
    ).toEqual({
      type: 'tool-input-error',
      toolCallId: 'call-2',
      toolName: 'Read',
      input: '{bad',
      errorText: 'Invalid JSON.',
      dynamic: true
    })

    const delta = {
      toolCallId: 'call-1',
      toolName: 'Bash',
      stream: 'stdout' as const,
      delta: 'line 1\n'
    }
    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_execution_update',
        step: 1,
        delta
      })
    ).toEqual({
      type: 'data-tool-output-delta',
      data: delta
    })

    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_execution_end',
        step: 1,
        execution: makeToolExecution(false, 'file contents')
      })
    ).toEqual({
      type: 'tool-output-available',
      toolCallId: 'call-1',
      output: 'file contents',
      dynamic: true
    })

    expect(
      projectAgentEventToTurnChunk({
        type: 'tool_execution_end',
        step: 1,
        execution: makeToolExecution(true, 'ENOENT')
      })
    ).toEqual({
      type: 'tool-output-error',
      toolCallId: 'call-1',
      errorText: 'ENOENT',
      dynamic: true
    })
  })

  it('user receives non-stream lifecycle events when running a turn, then projection returns null', () => {
    const lifecycleEvents: AgentEvent[] = [
      { type: 'agent_start' },
      { type: 'step_start', step: 1 },
      {
        type: 'tool_execution_start',
        step: 1,
        call: { toolCallId: 'call-1', toolName: 'Read', input: {} },
        startedAt: 100
      },
      { type: 'loop_paused', step: 1, reason: 'approval' },
      { type: 'loop_resumed', step: 1, reason: 'approval', pausedMs: 50 },
      { type: 'steering_applied', step: 2, texts: ['Focus on tests.'] },
      { type: 'continuation_injected', step: 1, text: 'Resume.' },
      { type: 'retry', attempt: 2, maxAttempts: 5, retryDelayMs: 1000 },
      {
        type: 'step_end',
        step: {
          index: 1,
          assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] },
          toolResults: []
        }
      },
      {
        type: 'agent_end',
        steps: 1,
        messages: [],
        usage: emptyAggregatedUsage()
      }
    ]

    for (const event of lifecycleEvents) {
      expect(projectAgentEventToTurnChunk(event)).toBeNull()
    }
  })
})
