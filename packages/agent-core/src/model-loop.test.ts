import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import {
  runModelLoop,
  type AgentStep,
  type ExecutionJournal,
  type ModelLoopInput,
  type ToolExecutionPort
} from './index'

function scriptedInput(
  turns: ProviderStreamPart[][],
  requests: ChatProviderStreamInput[] = []
): ModelLoopInput {
  const provider: ChatProvider = {
    getModelCapabilities: async () => null,
    stream: async (input) => {
      const turn = turns[requests.length]
      requests.push(input)
      return (async function* () {
        yield* turn
      })()
    }
  }
  return {
    provider,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Answer fully.' }] }],
    thinkingEffort: 'none',
    signal: new AbortController().signal,
    emit: () => undefined
  }
}

describe('runModelLoop', () => {
  it('user gets a completed answer when the output limit is hit, then the run resumes', async () => {
    const requests: ChatProviderStreamInput[] = []
    const input = scriptedInput(
      [
        [
          { type: 'text-delta', id: 'answer', delta: 'Partial answer. ' },
          { type: 'finish', finishReason: 'length' }
        ],
        [{ type: 'text-delta', id: 'answer', delta: 'Completed.' }]
      ],
      requests
    )

    const deltas: string[] = []
    await runModelLoop({
      ...input,
      emit: (chunk) => {
        if (chunk.type === 'text-delta') deltas.push(chunk.delta)
      }
    })

    expect(deltas).toEqual(['Partial answer. ', 'Completed.'])
    expect(requests).toHaveLength(2)
    expect(requests[1]?.messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Answer fully.' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Partial answer. ' }] },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'
          }
        ]
      }
    ])
  })

  it('user requests a tool when recording model intent fails, then dispatch never starts', async () => {
    const input = scriptedInput([
      [
        {
          type: 'tool-input-available',
          toolCallId: 'read-1',
          toolName: 'Read',
          input: { path: 'notes.md' }
        }
      ]
    ])
    const executeBatch = vi.fn<ToolExecutionPort['executeBatch']>()
    const failure = new Error('Session storage is unavailable.')

    await expect(
      runModelLoop({
        ...input,
        registry: { executeBatch },
        journal: {
          recordModelStep: () => {
            throw failure
          },
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {}
        }
      })
    ).rejects.toBe(failure)
    expect(executeBatch).not.toHaveBeenCalled()
  })

  it('user sees a failure when the output limit is hit twice, then the run stops', async () => {
    const input = scriptedInput([
      [{ type: 'finish', finishReason: 'length' }],
      [{ type: 'finish', finishReason: 'length' }]
    ])

    await expect(runModelLoop(input)).rejects.toThrow('output token limit twice')
  })

  it('user encounters repeated invalid calls when a model ignores the final prompt, then further tools cannot run', async () => {
    const requests: ChatProviderStreamInput[] = []
    const steps: AgentStep[] = []
    const dispatch = vi.fn<ToolExecutionPort['executeBatch']>(async () => [])
    const settle = vi.fn<ExecutionJournal['recordToolExecutionSettled']>()
    const invalid: ProviderStreamPart[][] = Array.from({ length: 5 }, (_, index) => [
      {
        type: 'tool-input-error',
        toolName: 'Read',
        toolCallId: `invalid-${index}`,
        input: '{',
        errorText: 'Invalid JSON.'
      }
    ])
    const input = scriptedInput(
      [
        ...invalid,
        [
          {
            type: 'tool-input-available',
            toolName: 'Write',
            toolCallId: 'late',
            input: { path: 'x' }
          }
        ]
      ],
      requests
    )
    await expect(
      runModelLoop({
        ...input,
        registry: { executeBatch: dispatch },
        onStep: (step) => steps.push(step),
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: settle
        }
      })
    ).rejects.toThrow(/repeated tool failures/i)
    expect(dispatch).not.toHaveBeenCalled()
    expect(settle).toHaveBeenLastCalledWith(
      expect.objectContaining({
        index: 6,
        result: expect.objectContaining({ toolCallId: 'late', isError: true }),
        trace: expect.objectContaining({ input: { path: 'x' } })
      })
    )
    expect(steps[2].continuationPrompt).toMatch(/different approach/i)
    expect(steps[4].continuationPrompt).toMatch(/summarize/i)
    expect(requests[5].messages.slice(-2)).toEqual([
      { role: 'tool', parts: steps[4].toolResults },
      { role: 'user', parts: [{ type: 'text', text: steps[4].continuationPrompt }] }
    ])
  })
})
