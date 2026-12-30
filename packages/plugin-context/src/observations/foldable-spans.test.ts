import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'

import { computeFoldableSpans } from './foldable-spans'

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
})
