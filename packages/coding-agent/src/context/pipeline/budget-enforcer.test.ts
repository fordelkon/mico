import type {
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import {
  MAX_SUMMARY_INPUT_BYTES,
  prepareSummaryRequest,
  ProviderInputLimitExceeded,
  renderSummarySource,
  SUMMARY_TASK_ANCHOR
} from '../compaction/summary-envelope'
import { TurnObservations } from '../observations/observations'
import { computeMessageDigest, ReplayAnchors } from '../projection/replay-anchors'
import { prepareTextRequest } from '../text-request'
import { prepareTurnInput } from './prepare-turn-input'

describe('summary budget projection', () => {
  it('user prepares summary text input when compacting, then user message ends with plain-text task anchor outside the conversation block', () => {
    const request = prepareSummaryRequest({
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
    const request = prepareTextRequest({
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

  it('user projects multi-step tool history when observations shrink, then part references and digests stay stable', () => {
    const observations = new TurnObservations()
    const replayAnchors = new ReplayAnchors()
    const declaredTools: readonly ChatProviderTool[] = [
      {
        name: 'Read',
        description: 'Read a file.',
        inputSchema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path']
        }
      }
    ]
    const oversizedReadOutput = Array.from(
      { length: 1_200 },
      (_, idx) => `line ${idx}: const value_${idx} = ${idx};`
    ).join('\n')

    const baseHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Inspect large module' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-big-read',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/large.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-big-read',
            toolName: 'Read',
            output: oversizedReadOutput,
            isError: false
          }
        ]
      }
    ]

    const step1 = prepareTurnInput({
      prepareMessages: (messages) => [...messages],
      toolContext: {
        observations,
        definitions: declaredTools,
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      history: baseHistory,
      stepIndex: 1,
      thinkingEffort: 'medium',
      signal: new AbortController().signal
    })
    replayAnchors.reconcile(step1.request.messages, step1.request.tools, false)

    const step2History: ChatProviderMessage[] = [
      ...baseHistory,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-small-read',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/small.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-small-read',
            toolName: 'Read',
            output: 'export const small = 1;\n',
            isError: false
          }
        ]
      }
    ]

    const step2 = prepareTurnInput({
      prepareMessages: (messages) => [...messages],
      toolContext: {
        observations,
        definitions: [...declaredTools],
        historyBudgets: new Map([['Read', 64 * 1024]])
      },
      history: step2History,
      stepIndex: 2,
      thinkingEffort: 'medium',
      signal: new AbortController().signal
    })
    const reconciled2 = replayAnchors.reconcile(step2.request.messages, step2.request.tools, false)
    expect(reconciled2.firstDivergenceIndex).toBeNull()
    expect(reconciled2.toolsDigestChanged).toBe(false)
    expect(reconciled2.prefixCacheStableBlocks).toBe(3)

    const step1ToolMsg = step1.request.messages[2]
    const step2ToolMsg = step2.request.messages[2]
    expect(step1ToolMsg.role).toBe('tool')
    expect(step2ToolMsg.role).toBe('tool')
    // Shortened ChatProviderToolResultPart reference is strictly preserved across steps.
    expect(step2ToolMsg.parts[0]).toBe(step1ToolMsg.parts[0])
    expect(computeMessageDigest(step2ToolMsg)).toBe(computeMessageDigest(step1ToolMsg))

    // In-place parts[0] replacement (matching sawtooth-eviction.ts) produces a fresh digest without mutating baseHistory.
    const digestBeforeEviction = computeMessageDigest(step2ToolMsg)
    const evictedPreview: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'call-big-read',
      toolName: 'Read',
      output: '[Evicted preview]',
      isError: false
    }
    if (step2ToolMsg.role === 'tool') {
      step2ToolMsg.parts[0] = evictedPreview
    }
    expect(computeMessageDigest(step2ToolMsg)).not.toBe(digestBeforeEviction)
    expect(baseHistory[2].parts[0]).toMatchObject({ output: oversizedReadOutput })
  })
})
