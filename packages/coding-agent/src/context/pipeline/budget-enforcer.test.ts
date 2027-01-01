import type {
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolCallPart,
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
import { estimatePreparedContextTokens } from '../context-estimator'
import { TurnObservations } from '../observations/observations'
import { computeMessageDigest, ReplayAnchors } from '../projection/replay-anchors'
import { prepareTextRequest } from '../text-request'
import { enforceBudgetAndArchive } from './budget-enforcer'
import { prepareTurnInput } from './prepare-turn-input'
import { computeToolBatchDistances } from './snip'
import { isShrinkableObservationTool, renderLatchedResearchPreview } from './tool-shortener'
import { archiveSettledWrites, settledWriteFilePath } from './write-archival'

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

describe('pipeline helpers and deduplicated passes', () => {
  it('user enforces budget when Pass 2 already snipped, then Pass 3 skips re-running snip on the same messages', () => {
    const observations = new TurnObservations()
    const history: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-old',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/dup.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-old',
            toolName: 'Read',
            output: `old-${'a'.repeat(2_000)}`,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'e-new',
            toolName: 'Edit',
            argumentsJson: '{"file_path":"src/dup.ts","old_string":"a","new_string":"b"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'e-new',
            toolName: 'Edit',
            output: 'Edited src/dup.ts',
            isError: false
          }
        ]
      }
    ]
    const requestMessages = structuredClone(history)
    const batchInfo = computeToolBatchDistances(history)
    const initialMeasurement = estimatePreparedContextTokens(requestMessages)

    enforceBudgetAndArchive({
      request: {
        messages: requestMessages,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      },
      initialMeasurement,
      budget: 50,
      history,
      toolContext: { definitions: [], historyBudgets: new Map(), observations },
      alreadySnipped: true,
      occurrences: new Map(),
      retroactivelyMutatedIndices: new Set(),
      batchInfo,
      archivedTracker: { count: 0 }
    })

    // Because alreadySnipped=true skipped snip, sawtooth eviction handled r-old instead of producing a [Snipped ...] receipt.
    const toolMsg = requestMessages[1]
    expect(toolMsg.role).toBe('tool')
    expect(toolMsg.role === 'tool' ? toolMsg.parts[0].output : '').not.toContain('[Snipped ')
  })

  it('user archives settled writes when excluding a precomputed lastToolMessageIndex, then only settled older writes archive', () => {
    const writeCall: ChatProviderToolCallPart = {
      type: 'tool-call',
      toolCallId: 'w-1',
      toolName: 'Write',
      argumentsJson: JSON.stringify({ file_path: 'src/a.ts', content: 'x'.repeat(2_000) })
    }
    const writeOk: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'w-1',
      toolName: 'Write',
      output: 'ok',
      isError: false
    }
    expect(settledWriteFilePath(writeCall, writeOk)).toBe('src/a.ts')
    expect(settledWriteFilePath(writeCall, { ...writeOk, isError: true })).toBeUndefined()
    expect(settledWriteFilePath(writeCall, { ...writeOk, toolCallId: 'other' })).toBeUndefined()
    expect(
      settledWriteFilePath({ ...writeCall, toolName: 'Read' }, { ...writeOk, toolName: 'Read' })
    ).toBeUndefined()

    const latestWriteCall: ChatProviderToolCallPart = {
      type: 'tool-call',
      toolCallId: 'w-2',
      toolName: 'Write',
      argumentsJson: JSON.stringify({ file_path: 'src/b.ts', content: 'y'.repeat(2_000) })
    }
    const latestWriteOk: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'w-2',
      toolName: 'Write',
      output: 'ok',
      isError: false
    }
    const messages: ChatProviderMessage[] = [
      { role: 'assistant', parts: [writeCall] },
      { role: 'tool', parts: [writeOk] },
      { role: 'assistant', parts: [latestWriteCall] },
      { role: 'tool', parts: [latestWriteOk] }
    ]
    const observations = new TurnObservations()
    const batchInfo = computeToolBatchDistances(messages)
    const archived = archiveSettledWrites(messages, observations, Number.MAX_SAFE_INTEGER, {
      excludeLastBatch: true,
      lastToolMessageIndex: batchInfo.lastToolMessageIndex
    })
    expect(archived).toBe(1)
    expect(messages[0].parts[0]).toMatchObject({
      toolCallId: 'w-1',
      argumentsJson: expect.stringContaining('archivedArguments')
    })
    expect(messages[2].parts[0]).toBe(latestWriteCall)
  })

  it('user renders latched DelegateResearch previews when checking shrinkable observation tools, then only valid bounded reports render', () => {
    expect(isShrinkableObservationTool('Read')).toBe(true)
    expect(isShrinkableObservationTool('DelegateResearch')).toBe(true)
    expect(isShrinkableObservationTool('Write')).toBe(false)

    const researchPart: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'dr-1',
      toolName: 'DelegateResearch',
      output: JSON.stringify([
        { task: 'Inspect', status: 'completed', report: `head-${'r'.repeat(4_000)}-tail` }
      ]),
      isError: false
    }
    const rendered = renderLatchedResearchPreview(researchPart, 200, 1_000)
    expect(rendered).toBeDefined()
    expect(rendered?.crusher).toBe('research_preview')
    expect(Buffer.byteLength(rendered?.part.output ?? '')).toBeLessThanOrEqual(1_000)

    expect(renderLatchedResearchPreview(researchPart, 200, 32)).toBeUndefined()
    expect(
      renderLatchedResearchPreview({ ...researchPart, isError: true }, 200, 1_000)
    ).toBeUndefined()
    expect(
      renderLatchedResearchPreview({ ...researchPart, toolName: 'Read' }, 200, 1_000)
    ).toBeUndefined()
  })
})
