import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'

import { computeFoldableSpans } from './folding'

describe('computeFoldableSpans for RunCode', () => {
  it('user runs read-only and workspace-mutating RunCode calls when scanning foldable spans, then only read-only runs fold', () => {
    const history: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Inspect and update app' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'rc-read',
            toolName: 'RunCode',
            argumentsJson: JSON.stringify({
              code: 'return await tools.read({ file_path: "a.ts" });'
            })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'rc-read',
            toolName: 'RunCode',
            output: 'read-only summary output\n'.repeat(10),
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'rc-write',
            toolName: 'RunCode',
            argumentsJson: JSON.stringify({
              code: 'return await tools.write({ file_path: "a.ts", content: "x" });'
            })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'rc-write',
            toolName: 'RunCode',
            output: 'wrote a.ts',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'rc-tail',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'b.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'rc-tail',
            toolName: 'Read',
            output: 'latest trailing read',
            isError: false
          }
        ]
      }
    ]

    const spansBySet = computeFoldableSpans(history, undefined, {
      mutatedToolCallIds: new Set(['rc-write'])
    })
    expect(spansBySet).toHaveLength(1)
    expect(spansBySet[0]?.toolCallIds).toEqual(['rc-read'])

    const spansByDetails = computeFoldableSpans(history, undefined, {
      toolDetailsByCallId: new Map([
        ['rc-read', { mutatedWorkspace: false }],
        ['rc-write', { mutatedWorkspace: true }]
      ])
    })
    expect(spansByDetails).toHaveLength(1)
    expect(spansByDetails[0]?.toolCallIds).toEqual(['rc-read'])
  })

  it('user reads a file with leading dot-slash and backslashes when scanning foldable spans, then span key and label normalize relative path', () => {
    const history: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Check auth file' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'read-win',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: '.\\src\\auth.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read-win',
            toolName: 'Read',
            output: 'export const auth = true;\n',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'read-tail',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/tail.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read-tail',
            toolName: 'Read',
            output: 'export const tail = true;\n',
            isError: false
          }
        ]
      }
    ]

    const spans = computeFoldableSpans(history)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      spanKey: 'explore-1-auth',
      label: 'Read src/auth.ts (1 call)',
      toolCallIds: ['read-win']
    })
  })
})
