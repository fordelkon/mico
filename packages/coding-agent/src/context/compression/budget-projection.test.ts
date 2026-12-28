import { describe, expect, it } from 'vitest'
import {
  MAX_SUMMARY_INPUT_BYTES,
  prepareTextInput,
  ProviderInputLimitExceeded,
  renderSummarySource,
  SUMMARY_TASK_ANCHOR
} from './budget-projection'

describe('summary budget projection', () => {
  it('user prepares summary text input when compacting, then user message ends with plain-text task anchor outside the conversation block', () => {
    const request = prepareTextInput({
      purpose: 'summary',
      instructions: 'Write a continuation checkpoint.',
      history: [{ role: 'user', parts: [{ type: 'text', text: 'Keep release ID R-729.' }] }],
      signal: new AbortController().signal
    })

    expect(request.messages).toHaveLength(2)
    expect(request.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Write a continuation checkpoint.' }]
    })
    const userMessage = request.messages[1]
    expect(userMessage.role).toBe('user')
    expect(userMessage.parts).toHaveLength(2)
    const [sourcePart, anchorPart] = userMessage.parts
    if (sourcePart.type !== 'text' || anchorPart.type !== 'text') {
      throw new Error('Expected two text parts.')
    }
    expect(sourcePart.text).toMatch(/^<conversation>\n[\s\S]*\n<\/conversation>$/)
    expect(sourcePart.text).toContain('Keep release ID R-729.')
    expect(anchorPart.text).toBe(SUMMARY_TASK_ANCHOR)
    expect(SUMMARY_TASK_ANCHOR).toBe('Write the continuation checkpoint now as plain text only.')
  })

  it('user prepares plain text input when not summarizing, then no summary task anchor is appended', () => {
    const request = prepareTextInput({
      purpose: 'text',
      instructions: 'Write a short title.',
      text: 'Fix parser bug',
      signal: new AbortController().signal
    })

    expect(request.messages[1]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Fix parser bug' }]
    })
  })

  it('user nears the 1 MiB summary input cap when rendering, then anchor bytes are accounted for in the limit', () => {
    const oversizedInstructions = 'a'.repeat(MAX_SUMMARY_INPUT_BYTES - 10)
    expect(() =>
      renderSummarySource(
        [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        oversizedInstructions
      )
    ).toThrow(ProviderInputLimitExceeded)
  })
})
