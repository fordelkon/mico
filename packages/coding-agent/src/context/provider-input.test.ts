import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from './context-estimator'
import { TurnObservations } from './observations'
import { prepareTextInput, prepareTurnInput, ProviderInputLimitExceeded } from './provider-input'

describe('tool history projection', () => {
  it.each([
    ['SearchMemory', 'records'],
    ['SearchMcpTools', 'tools'],
    ['SearchSkills', 'skills']
  ])(
    'user searches with %s when space runs low, then the model gets only whole entries and a truncation notice',
    (toolName, key) => {
      const matches = [
        { name: 'exact', description: 'A complete match' },
        { name: 'other', description: 'partial'.repeat(2000) }
      ]
      const output = JSON.stringify({ [key]: matches, nextOffset: 50 })
      const { request, measurement } = prepareTurnInput({
        history: [
          {
            role: 'tool',
            parts: [{ type: 'tool-result', toolName, toolCallId: 'query', isError: false, output }]
          }
        ],
        prepareMessages: (messages) => [...messages],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        applicationInputBudgetTokens: 200
      })
      const result = request.messages[0].parts[0]
      if (result.type !== 'tool-result') throw new Error('Expected a search result')
      const page = JSON.parse(result.output)
      expect(page[key]).toEqual(matches.slice(0, 1))
      expect(page.truncated).toBe(true)
      expect(page.nextOffset).toBeUndefined()
      expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(200)
    }
  )

  it.each([false, true])(
    'user reviews an edit when tools are available (%s), then only successful paired arguments can be archived',
    (toolsAllowed) => {
      const argumentsJson = JSON.stringify({
        file_path: 'file',
        old_string: 'x'.repeat(2000),
        new_string: 'changed'
      })
      const calls = ['denied', 'success', 'missing'].map((toolCallId) => ({
        type: 'tool-call' as const,
        toolName: 'Edit',
        toolCallId,
        argumentsJson
      }))
      const history: ChatProviderMessage[] = [
        {
          role: 'assistant',
          parts: calls,
          replay: { provider: 'openai-responses', responseId: 'old' }
        },
        {
          role: 'tool',
          parts: ['denied', 'success'].map((toolCallId) => ({
            type: 'tool-result',
            toolName: 'Edit',
            toolCallId,
            isError: toolCallId === 'denied',
            output: toolCallId
          }))
        }
      ]
      const observations = new TurnObservations()
      const { request, measurement } = prepareTurnInput({
        history,
        toolsAllowed,
        toolContext: { observations, definitions: [], historyBudgets: new Map() },
        prepareMessages: (messages) => [...messages],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        applicationInputBudgetTokens: 1200
      })
      const message = request.messages[0]
      expect(message.parts).toMatchObject([
        calls[0],
        { toolCallId: 'success', argumentsJson: expect.stringContaining('archivedArguments') },
        calls[2]
      ])
      expect(message).not.toHaveProperty('replay')
      expect(request.messages[1]).toEqual(history[1])
      expect(measurement.archivedToolInputs).toBe(1)
      expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1200)
      expect(measurement.estimatedInputTokens).toBe(
        estimatePreparedContextTokens(request.messages).estimatedInputTokens
      )
      expect(calls[1].argumentsJson).toBe(argumentsJson)
    }
  )

  it('user retrieves evidence when a page exceeds the remaining budget, then the next page starts after the last intact character', () => {
    const text = '😀"'.repeat(500)
    const output = JSON.stringify({ offset: 33, text, nextOffset: null })
    const { request, measurement } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'page',
              toolName: 'ReadToolResult',
              output,
              isError: false
            }
          ]
        }
      ],
      prepareMessages: (messages) => [...messages],
      applicationInputBudgetTokens: 100,
      signal: new AbortController().signal,
      thinkingEffort: 'none'
    })
    const part = request.messages[0].parts[0]
    if (part.type !== 'tool-result') throw new Error('Expected a retrieved page')
    const page = JSON.parse(part.output)
    expect(page.offset).toBe(33)
    expect(page.text.length).toBeGreaterThan(0)
    expect(page.text.isWellFormed()).toBe(true)
    expect(page.text).toBe(text.slice(0, page.nextOffset - 33))
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(100)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
  })

  it('user repeats a large read when call IDs are reused, then one copy stays visible and exact evidence is scoped', () => {
    const output = 'x'.repeat(16_384)
    const read = (output: string): ChatProviderMessage => ({
      role: 'tool',
      parts: [{ type: 'tool-result', toolName: 'Read', toolCallId: 'same', output, isError: false }]
    })
    const observations = new TurnObservations()
    const history = [read(output), read(output + 'changed'), read(output)]
    const { measurement, request } = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext: { definitions: [], historyBudgets: new Map(), observations },
      signal: new AbortController().signal,
      thinkingEffort: 'none'
    })
    const outputs = request.messages.flatMap((message) =>
      message.role === 'tool' ? message.parts.map((part) => part.output) : []
    )
    expect(Buffer.byteLength(outputs[0])).toBeLessThanOrEqual(128)
    expect(outputs.slice(1)).toEqual([output + 'changed', output])
    const handle = /handle=([a-f0-9]+)/.exec(outputs[0])?.[1] ?? ''
    expect(observations.get(handle)).toBe(output)
    expect(new TurnObservations().get(handle)).toBeUndefined()
    expect(measurement.shortenedToolResults).toBe(1)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
  })
  it('user delegates when long reports exceed the budget, then reports shrink and worker errors stay intact', () => {
    const failed = { task: 'Second', status: 'failed', error: 'Could not read file.' }
    const report = 'start' + '界'.repeat(8000) + 'end'
    const output = JSON.stringify([{ task: 'First', status: 'completed', report }, failed])
    const { request, measurement } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'delegate',
              toolName: 'DelegateResearch',
              output,
              isError: false
            }
          ]
        }
      ],
      prepareMessages: (history) => [...history],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      applicationInputBudgetTokens: 1000
    })
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1000)
    const result = request.messages[0].parts[0]
    if (result.type !== 'tool-result') throw new Error('Expected a research result')
    expect(JSON.parse(result.output)).toEqual([
      {
        task: 'First',
        status: 'completed',
        report: expect.stringMatching(/^start.*shortened.*end$/s)
      },
      failed
    ])
  })
  it('user reaches the input budget when reading files, then earlier observations shrink before recent evidence', () => {
    const read = (toolCallId: string, output: string): ChatProviderToolResultPart => ({
      type: 'tool-result',
      toolCallId,
      toolName: 'Read',
      output,
      isError: false
    })
    const first = read('first', 'start-' + '界'.repeat(1_000) + '-end')
    const failed = { ...read('error', 'failure'.repeat(100)), isError: true }
    const receipt = { ...read('edit', 'commit'.repeat(100)), toolName: 'Edit' }
    const last = read('last', 'new evidence'.repeat(100))
    const history: ChatProviderMessage[] = [
      { role: 'tool', parts: [first, failed, receipt] },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'previous' },
        parts: [{ type: 'tool-call', toolCallId: 'last', toolName: 'Read', argumentsJson: '{}' }]
      },
      { role: 'tool', parts: [last] }
    ]
    const { request, measurement } = prepareTurnInput({
      history,
      prepareMessages: (messages) => [
        { role: 'system', parts: [{ type: 'text', text: 'Extra instructions.'.repeat(50) }] },
        ...messages
      ],
      applicationInputBudgetTokens: 1_400,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(measurement).toMatchObject({
      applicationInputBudgetTokens: 1_400,
      shortenedToolResults: 1
    })
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1_400)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
    expect(request.messages[1]).toMatchObject({
      parts: [
        {
          toolCallId: 'first',
          output: expect.stringMatching(/^start-界+\n\n.*shortened.*\n\n界+-end$/)
        },
        failed,
        receipt
      ]
    })
    expect(request.messages[2]).not.toHaveProperty('replay')
    expect(request.messages[3]).toEqual(history[2])
    expect(first.output).toHaveLength(1_010)
  })

  it('user continues a long tool chain when old observations fill context, then recent evidence and failures survive', () => {
    const output = 'start-' + '界'.repeat(17_000) + '-end'
    const result = (
      toolCallId: string,
      toolName: string,
      isError = false
    ): ChatProviderToolResultPart => ({
      type: 'tool-result',
      toolCallId,
      toolName,
      isError,
      output
    })
    const old = result('old', 'Read')
    const preserved = [result('instructions', 'LoadSkill'), result('failed', 'Bash', true)]
    const recent = [result('recent-a', 'Read'), result('recent-b', 'Grep')]
    const history: ChatProviderMessage[] = [
      { role: 'tool', parts: [old, ...preserved] },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'previous' },
        parts: recent.map(({ toolCallId, toolName }) => ({
          type: 'tool-call',
          toolCallId,
          toolName,
          argumentsJson: '{}'
        }))
      },
      { role: 'tool', parts: recent }
    ]
    const { request } = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const first = request.messages[0]
    if (first.role !== 'tool') throw new Error('Expected replayed tool results.')
    expect(first.parts[0]).toMatchObject({
      toolCallId: 'old',
      toolName: 'Read',
      isError: false,
      output: expect.stringMatching(/^start-.*shortened.*-end$/s)
    })
    expect(Buffer.byteLength(first.parts[0].output)).toBeLessThanOrEqual(512)
    expect(first.parts[0].output).not.toContain('\uFFFD')
    expect(first.parts.slice(1)).toEqual(preserved)
    expect(request.messages[1]).not.toHaveProperty('replay')
    expect(request.messages[2]).toEqual(history[2])
    expect(old.output).toBe(output)
    expect(history[1]).toHaveProperty('replay.responseId', 'previous')
  })

  it('user replays multibyte tool output when the budget splits a character, then both ends stay readable', () => {
    const output = '界'.repeat(40)
    const result: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'read-1',
      toolName: 'Read',
      output,
      isError: false
    }
    const { request } = prepareTurnInput({
      history: [{ role: 'tool', parts: [result] }],
      prepareMessages: (history) => [...history],
      toolContext: { definitions: [], historyBudgets: new Map([['Read', 64]]) },
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    expect(request.messages).toMatchObject([
      {
        role: 'tool',
        parts: [
          {
            output: '界界界界\n\n[Tool output shortened for model context.]\n\n界'
          }
        ]
      }
    ])
    expect(result.output).toBe(output)
  })
})

describe('summary resource policy', () => {
  function history(output: string): ChatProviderMessage[] {
    return [
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'read', toolName: 'Read', output, isError: false }
        ]
      }
    ]
  }

  it('user summarizes a large tool result when input fits, then the summary receives its complete evidence', () => {
    const output = `${'x'.repeat(40 * 1024)}MIDDLE-EVIDENCE${'y'.repeat(40 * 1024)}`
    const request = prepareTextInput({
      purpose: 'summary',
      instructions: 'Summarize.',
      history: history(output),
      signal: new AbortController().signal
    })

    const source = request.messages[1].parts[0]
    expect(source.type === 'text' ? source.text : '').toContain(output)
  })

  it.each([
    { name: 'multibyte evidence', output: '界'.repeat(400_000), instructions: 'Summarize.' },
    {
      name: 'instructions and evidence combined',
      output: 'x'.repeat(600_000),
      instructions: 'x'.repeat(500_000)
    }
  ])(
    'user summarizes oversized $name when it exceeds the byte budget, then request preparation refuses it',
    ({ output, instructions }) => {
      const source = history(output)

      expect(() =>
        prepareTextInput({
          purpose: 'summary',
          instructions,
          history: source,
          signal: new AbortController().signal
        })
      ).toThrow(ProviderInputLimitExceeded)
      expect(source).toEqual(history(output))
    }
  )
})
