import type { ChatProviderMessage } from '@mico/ai-providers'
import { SubagentTranscriptPartSchema } from '@shared/ipc/schemas/agents'
import { describe, expect, it } from 'vitest'
import { subagentTranscript } from './subagents/transcript'

describe('subagentTranscript', () => {
  it('user opens a worker when private replay data is present, then private instructions, reasoning metadata, and secrets are filtered out', () => {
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
            {
              type: 'tool-call',
              toolCallId: 'call',
              toolName: 'Read',
              argumentsJson: 'not-valid-json'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolName: 'Read',
              toolCallId: 'call',
              output: 'ENOENT: missing file',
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
      {
        kind: 'tool',
        text: 'Read',
        toolCallId: 'call',
        isError: true,
        toolSummary: 'ENOENT: missing file',
        toolOutput: 'ENOENT: missing file'
      },
      { kind: 'text', text: expect.stringContaining('Checked') }
    ])
    expect(parts.at(-1)?.text).not.toContain('Ab3dEf9gHi2jKl8m')
    for (const part of parts) {
      expect(SubagentTranscriptPartSchema.safeParse(part).success).toBe(true)
    }
  })

  it('user inspects a persisted worker when tool calls pair with results, then redacted tool metadata is projected', () => {
    const messages: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'tc-read',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/app.ts', offset: 1, limit: 50 })
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-write',
            toolName: 'Write',
            argumentsJson: JSON.stringify({
              file_path: 'src/new.ts',
              content: 'const secretBody = "DO_NOT_INCLUDE_IN_TOOL_INPUT";\nline2\n'
            })
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-bash',
            toolName: 'Bash',
            argumentsJson: JSON.stringify({
              command: 'cd /tmp/worktree && curl https://api.example.com?api_key=Ab3dEf9gHi2jKl8m',
              description: 'Verify endpoint'
            })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'tc-read',
            toolName: 'Read',
            output: 'line 1\nline 2\nline 3',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'tc-write',
            toolName: 'Write',
            output: 'Created src/new.ts.',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'tc-bash',
            toolName: 'Bash',
            output: 'token=ghp_1234567890abcdef1234567890abcdef1234\nTests 4 passed',
            isError: false
          }
        ]
      }
    ]

    const parts = subagentTranscript(messages)
    expect(parts).toHaveLength(3)

    expect(parts[0]).toEqual({
      kind: 'tool',
      text: 'Read',
      toolCallId: 'tc-read',
      isError: false,
      toolDetail: 'src/app.ts',
      toolSummary: '3 lines',
      toolInput: { file_path: 'src/app.ts', offset: 1, limit: 50 },
      toolOutput: 'line 1\nline 2\nline 3'
    })

    expect(parts[1]).toEqual({
      kind: 'tool',
      text: 'Write',
      toolCallId: 'tc-write',
      isError: false,
      toolDetail: 'src/new.ts',
      toolSummary: 'Wrote 2 lines',
      toolInput: { file_path: 'src/new.ts' },
      toolOutput: 'Created src/new.ts.'
    })
    expect(JSON.stringify(parts[1].toolInput)).not.toContain('DO_NOT_INCLUDE_IN_TOOL_INPUT')

    expect(parts[2]).toMatchObject({
      kind: 'tool',
      text: 'Bash',
      toolCallId: 'tc-bash',
      isError: false,
      toolSummary: 'Tests 4 passed'
    })
    const serializedBash = JSON.stringify(parts[2])
    expect(serializedBash).not.toContain('Ab3dEf9gHi2jKl8m')
    expect(serializedBash).not.toContain('ghp_1234567890abcdef1234567890abcdef1234')
    expect(parts[2].toolDetail).toContain('[REDACTED_SECRET]')
    expect(parts[2].toolOutput).toContain('[REDACTED_SECRET]')
  })

  it('user inspects a worker when tool outputs are oversized, then outputs cap at 4096 chars within 128 KiB', () => {
    const messages: ChatProviderMessage[] = []
    for (let i = 0; i < 45; i += 1) {
      messages.push({
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: `tc-${i}`,
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: `src/file-${i}.ts` })
          }
        ]
      })
      messages.push({
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: `tc-${i}`,
            toolName: 'Read',
            output: `${'x'.repeat(10_000)}\n`,
            isError: false
          }
        ]
      })
    }

    const parts = subagentTranscript(messages)
    expect(parts.length).toBeGreaterThan(0)
    let totalChars = 0
    for (const part of parts) {
      expect(SubagentTranscriptPartSchema.safeParse(part).success).toBe(true)
      expect(part.toolOutput?.length ?? 0).toBeLessThanOrEqual(4_096)
      totalChars += part.toolOutput?.length ?? 0
      totalChars += part.text.length
      totalChars += part.toolDetail?.length ?? 0
      totalChars += part.toolSummary?.length ?? 0
      if (part.toolInput !== undefined) {
        totalChars += JSON.stringify(part.toolInput).length
      }
    }
    expect(totalChars).toBeLessThanOrEqual(128 * 1024)
  })
})
