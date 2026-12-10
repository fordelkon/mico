import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { prepareTextInput, prepareTurnInput, ProviderInputLimitExceeded } from './provider-input'

describe('tool history projection', () => {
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
