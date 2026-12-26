import { describe, expect, it } from 'vitest'
import { subagentTranscript } from './subagent-transcript'

describe('subagentTranscript', () => {
  it('user opens a worker when private replay data is present, then only public responses and tool status are projected', () => {
    const parts = subagentTranscript(
      [
        { role: 'system', parts: [{ type: 'text', text: 'System instructions' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Project instructions' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Verify the paths' }] },
        {
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: 'private', redacted: true },
            {
              type: 'reasoning',
              text: 'opaque',
              providerMetadata: { anthropic: { redactedData: 'private' } }
            },
            { type: 'reasoning', text: 'Comparing the two paths', signature: 'private' },
            { type: 'tool-call', toolCallId: 'call', toolName: 'Read', argumentsJson: 'private' }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolName: 'Read',
              toolCallId: 'call',
              output: 'private',
              isError: true
            }
          ]
        },
        {
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Checked https://api.example.com?api_key=Ab3dEf9gHi2jKl8m' }
          ]
        }
      ],
      ['Verify the paths']
    )
    expect(parts).toEqual([
      { kind: 'instruction', text: 'Verify the paths' },
      { kind: 'reasoning', text: 'Comparing the two paths' },
      { kind: 'tool', text: 'Read', toolCallId: 'call', isError: true },
      { kind: 'text', text: expect.stringContaining('Checked') }
    ])
    expect(parts.at(-1)?.text).not.toContain('Ab3dEf9gHi2jKl8m')
  })
})
