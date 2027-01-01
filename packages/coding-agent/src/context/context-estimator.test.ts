import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import type { ContextMeasurement, ContextTokenBreakdown } from '@mico/protocol'
import { createToolArrayCache } from './tool-array-cache'
import {
  ROLE_TOKEN_COUNTS,
  addContextMeasurementBucket,
  applyCalibrationToMeasurement,
  estimateInputTokens,
  estimatePartPayloadTokens,
  estimatePartTokens,
  estimatePreparedContextTokens,
  estimateToolTokens,
  scaleCalibratedTokenCount,
  updateTokenCalibration
} from './context-estimator'

function userMessage(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function sumBreakdown(breakdown: ContextTokenBreakdown): number {
  return (
    breakdown.systemAndTools +
    breakdown.workspaceGuidance +
    breakdown.skillsAndMcpCatalog +
    breakdown.recalledMemory +
    (breakdown.compactionCheckpoint ?? 0) +
    breakdown.conversationText +
    breakdown.toolObservations +
    breakdown.reasoning
  )
}

describe('estimatePreparedContextTokens', () => {
  const tool: ChatProviderTool = {
    name: 'Bash',
    description: 'Run a command',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } } }
  }

  it('user measures a request when one message is prepared, then the heuristic yields its documented literal sum', () => {
    // Heuristic: 4 ASCII codepoints per token; 1 token per non-ASCII codepoint.
    // role 'user' (4 ASCII → 1) + text 'abcd' (4 ASCII → 1) = 2.
    const estimate = estimatePreparedContextTokens([userMessage('abcd')])

    expect(estimate).toEqual({
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 2,
      breakdown: {
        systemAndTools: 0,
        workspaceGuidance: 0,
        skillsAndMcpCatalog: 0,
        recalledMemory: 0,
        conversationText: 2,
        toolObservations: 0,
        reasoning: 0
      }
    })
  })

  it('user sends non-ASCII text when measuring, then codepoints weigh more than ASCII', () => {
    // role 'user' (1) + 4 non-ASCII codepoints at one token each = 5.
    const nonAscii = estimatePreparedContextTokens([userMessage('你好世界')])
    const ascii = estimatePreparedContextTokens([userMessage('abcd')])

    expect(nonAscii.estimatedInputTokens).toBe(5)
    expect(nonAscii.estimatedInputTokens).toBeGreaterThan(ascii.estimatedInputTokens)
  })

  it('user counts every prepared part when a turn spans roles, then reasoning, calls, and results are included', () => {
    // Heuristic per part, in order:
    // 'system' 6 ASCII → 2, text '12345678' → 2; 'assistant' 9 ASCII → 3,
    // reasoning 'abcd' → 1, toolName 'Bash' → 1, argumentsJson (7 ASCII) → 2;
    // 'tool' → 1, toolName 'Bash' → 1, output 'abcd' → 1. Total 14.
    const estimate = estimatePreparedContextTokens([
      { role: 'system', parts: [{ type: 'text', text: '12345678' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'abcd' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Bash',
            argumentsJson: '{"a":1}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Bash',
            output: 'abcd',
            isError: false
          }
        ]
      }
    ])

    expect(estimate.estimatedInputTokens).toBe(14)
    expect(estimate.breakdown).toEqual({
      systemAndTools: 4,
      workspaceGuidance: 0,
      skillsAndMcpCatalog: 0,
      recalledMemory: 0,
      conversationText: 3,
      toolObservations: 6,
      reasoning: 1
    })
  })

  it('user includes tool definitions when tools are prepared, then the count grows and stays deterministic', () => {
    const messages = [userMessage('read the project')]

    const withoutTools = estimatePreparedContextTokens(messages)
    const withTools = estimatePreparedContextTokens(messages, [tool])
    const repeat = estimatePreparedContextTokens(messages, [tool])

    expect(withTools.estimatedInputTokens).toBeGreaterThan(withoutTools.estimatedInputTokens)
    expect(withTools.toolDefinitions).toEqual([
      { name: 'Bash', tokens: withTools.estimatedInputTokens - withoutTools.estimatedInputTokens }
    ])
    expect(repeat).toEqual(withTools)
  })

  it('user measures a tool schema when it is deeply nested, then the traversal stays bounded', () => {
    let schema: ChatProviderTool['inputSchema'] = { type: 'string' }
    for (let depth = 0; depth < 2_000; depth += 1)
      schema = { type: 'object', properties: { a: schema } }

    expect(() =>
      estimatePreparedContextTokens(
        [userMessage('hello')],
        [{ name: 'Deep', description: 'd', inputSchema: schema }]
      )
    ).not.toThrow()
  })

  it('user prepares all 7 context categories when estimating a request, then every bucket attributes accurately and sums to total', () => {
    const messages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'Core system instructions.' }] },
      userMessage(
        'Context for the current user request; does not replace that request.\n\nProject instructions supplied by the user from /repo/AGENTS.md:\nUse pnpm.'
      ),
      userMessage('Scoped project instructions from packages/ui/AGENTS.md:\nKeep tokens semantic.'),
      userMessage('Design tokens from packages/ui/src/styles/theme.css:\n--brand'),
      userMessage('Workspace context snapshot:\nsrc/index.ts'),
      userMessage('Available skills:\n- tdd'),
      userMessage('MCP tools are available:\n- search'),
      userMessage('Remembered user and project context:\nPrefer concise diffs.'),
      userMessage('Historical conversation checkpoint:\n"Previous turn summary"'),
      userMessage('Saved task handoff:\nNext step is verification.'),
      userMessage('Please inspect src/index.ts.'),
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Check the file first before editing.' },
          { type: 'text', text: 'Reading the file now.' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/index.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'Read',
            output: 'export const ready = true\n',
            isError: false
          }
        ]
      }
    ]

    const estimate = estimatePreparedContextTokens(messages, [tool])
    expect(estimate.breakdown).toBeDefined()
    const breakdown = estimate.breakdown!
    expect(breakdown.systemAndTools).toBeGreaterThan(0)
    expect(breakdown.workspaceGuidance).toBeGreaterThan(0)
    expect(breakdown.skillsAndMcpCatalog).toBeGreaterThan(0)
    expect(breakdown.recalledMemory).toBeGreaterThan(0)
    expect(breakdown.compactionCheckpoint).toBeGreaterThan(0)
    expect(breakdown.conversationText).toBeGreaterThan(0)
    expect(breakdown.toolObservations).toBeGreaterThan(0)
    expect(breakdown.reasoning).toBeGreaterThan(0)
    expect(sumBreakdown(breakdown)).toBe(estimate.estimatedInputTokens)
  })

  it('user updates token calibration with provider usage when estimating requests, then EMA factor clamps to bounds and preserves breakdown sum', () => {
    const first = updateTokenCalibration(undefined, 1_000, 1_500)
    expect(first.factor).toBeCloseTo(1.5, 5)
    expect(first.samples).toBe(1)

    const smoothed = updateTokenCalibration(first, 1_000, 1_000, 0.3)
    expect(smoothed.factor).toBeCloseTo(1.5 * 0.7 + 1.0 * 0.3, 5)
    expect(smoothed.samples).toBe(2)

    const clampedHigh = updateTokenCalibration(undefined, 1_000, 5_000)
    expect(clampedHigh.factor).toBe(1.8)

    const clampedLow = updateTokenCalibration(undefined, 1_000, 100)
    expect(clampedLow.factor).toBe(0.6)

    // Non-positive or non-finite samples leave calibration unchanged.
    expect(updateTokenCalibration(smoothed, 0, 500)).toEqual(smoothed)

    const messages: ChatProviderMessage[] = [
      userMessage('Historical conversation checkpoint:\n"Previous summary"'),
      userMessage('Inspect src/main.ts and fix the failing assertion.')
    ]
    const baseline = estimatePreparedContextTokens(messages, [tool])
    const scaled = estimatePreparedContextTokens(messages, [tool], { calibrationFactor: 1.5 })
    expect(scaled.estimatedInputTokens).toBeGreaterThan(baseline.estimatedInputTokens)
    expect(scaled.breakdown?.compactionCheckpoint).toBeGreaterThan(
      baseline.breakdown?.compactionCheckpoint ?? 0
    )
    expect(sumBreakdown(scaled.breakdown!)).toBe(scaled.estimatedInputTokens)
    expect(estimateInputTokens(messages, [tool], { calibrationFactor: 1.5 })).toBe(
      scaled.estimatedInputTokens
    )
  })

  it('user splices optional references when calling addContextMeasurementBucket, then total and bucket stay additive', () => {
    const measurement = estimatePreparedContextTokens([userMessage('Fix tests')])
    const baseTotal = measurement.estimatedInputTokens

    addContextMeasurementBucket(measurement, 'skillsAndMcpCatalog', 45)
    addContextMeasurementBucket(measurement, 'recalledMemory', 30)
    addContextMeasurementBucket(measurement, 'conversationText', 12)
    expect(measurement.estimatedInputTokens).toBe(baseTotal + 87)
    expect(measurement.breakdown?.skillsAndMcpCatalog).toBe(45)
    expect(measurement.breakdown?.recalledMemory).toBe(30)
    expect(sumBreakdown(measurement.breakdown!)).toBe(measurement.estimatedInputTokens)

    // Negative adjustments clamp safely at zero without breaking sum invariance.
    addContextMeasurementBucket(measurement, 'recalledMemory', -100)
    expect(measurement.breakdown?.recalledMemory).toBe(0)
    expect(measurement.estimatedInputTokens).toBe(baseTotal + 57)
    expect(sumBreakdown(measurement.breakdown!)).toBe(measurement.estimatedInputTokens)

    // Measurements without breakdown still update estimatedInputTokens safely.
    const legacy: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 10
    }
    addContextMeasurementBucket(legacy, 'skillsAndMcpCatalog', 5)
    expect(legacy.estimatedInputTokens).toBe(15)
    expect(legacy.breakdown).toBeUndefined()
  })

  it('user estimates repeated parts across calibration factors when measuring context, then bucket sums stay exact', () => {
    const sharedMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'System instructions for coding agent.' }] },
      userMessage('Available skills:\n- code-review\n- tdd'),
      userMessage('Inspect packages/coding-agent/src/index.ts'),
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Checking file exports first.' },
          {
            type: 'tool-call',
            toolCallId: 'call-read-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"packages/coding-agent/src/index.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-read-1',
            toolName: 'Read',
            output: 'export * from "./runtime/coding-agent"\n'.repeat(40),
            isError: false
          }
        ]
      }
    ]
    const toolsList: readonly ChatProviderTool[] = [
      tool,
      {
        name: 'Read',
        description: 'Read a file from disk',
        inputSchema: {
          type: 'object',
          properties: { file_path: { type: 'string' }, offset: { type: 'integer' } },
          required: ['file_path']
        }
      }
    ]

    const uncalibratedFirst = estimatePreparedContextTokens(sharedMessages, toolsList)
    const highCalibrated = estimatePreparedContextTokens(sharedMessages, [...toolsList], {
      calibrationFactor: 1.45
    })
    const lowCalibrated = estimatePreparedContextTokens(sharedMessages, [...toolsList], {
      calibrationFactor: 0.65
    })
    const uncalibratedAfter = estimatePreparedContextTokens(sharedMessages, [...toolsList])

    expect(sumBreakdown(uncalibratedFirst.breakdown!)).toBe(uncalibratedFirst.estimatedInputTokens)
    expect(sumBreakdown(highCalibrated.breakdown!)).toBe(highCalibrated.estimatedInputTokens)
    expect(sumBreakdown(lowCalibrated.breakdown!)).toBe(lowCalibrated.estimatedInputTokens)
    expect(uncalibratedAfter).toEqual(uncalibratedFirst)
    expect(highCalibrated.estimatedInputTokens).toBeGreaterThan(
      uncalibratedFirst.estimatedInputTokens
    )
    expect(lowCalibrated.estimatedInputTokens).toBeLessThan(uncalibratedFirst.estimatedInputTokens)
  })

  it('user scales measurements with calibration helpers when factor changes, then bounds and breakdown sums hold', () => {
    expect(scaleCalibratedTokenCount(0, 1.8)).toBe(0)
    expect(scaleCalibratedTokenCount(-5, 1.8)).toBe(0)
    expect(scaleCalibratedTokenCount(100, 1)).toBe(100)
    expect(scaleCalibratedTokenCount(100, 1.8)).toBe(180)
    expect(scaleCalibratedTokenCount(100, 0.6)).toBe(60)
    expect(scaleCalibratedTokenCount(1, 0.6)).toBe(1)

    const raw = estimatePreparedContextTokens([userMessage('Inspect src/index.ts')], [tool])
    const expected = estimatePreparedContextTokens([userMessage('Inspect src/index.ts')], [tool], {
      calibrationFactor: 1.5
    })
    applyCalibrationToMeasurement(raw, 1.5)
    expect(raw).toEqual(expected)
    expect(sumBreakdown(raw.breakdown!)).toBe(raw.estimatedInputTokens)

    const legacy: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 200
    }
    applyCalibrationToMeasurement(legacy, 0.6)
    expect(legacy.estimatedInputTokens).toBe(120)
  })

  it('user includes branch summary, subagent checkpoint, and folded span when estimating context, then canonical registry buckets apply', () => {
    const branchMsg = userMessage('[Branch summary]\nEarlier branch explored auth.')
    const subagentMsg = userMessage(
      '[Subagent compaction checkpoint — earlier steps summarized]\nVerified parser.'
    )
    const foldedMsg = userMessage('[Folded span explore-1: inspected 3 files]')

    const branchEst = estimatePreparedContextTokens([branchMsg])
    expect(branchEst.breakdown?.compactionCheckpoint).toBe(branchEst.estimatedInputTokens)
    expect(branchEst.breakdown?.conversationText).toBe(0)

    const subagentEst = estimatePreparedContextTokens([subagentMsg])
    expect(subagentEst.breakdown?.compactionCheckpoint).toBe(subagentEst.estimatedInputTokens)
    expect(subagentEst.breakdown?.conversationText).toBe(0)

    const foldedEst = estimatePreparedContextTokens([foldedMsg])
    expect(foldedEst.breakdown?.toolObservations).toBe(foldedEst.estimatedInputTokens)
    expect(foldedEst.breakdown?.conversationText).toBe(0)
  })

  it('user queries part, role, and tool token helpers when estimating context, then memoized counts match full measurement', () => {
    expect(ROLE_TOKEN_COUNTS.user).toBe(1)
    expect(ROLE_TOKEN_COUNTS.system).toBe(2)
    expect(ROLE_TOKEN_COUNTS.assistant).toBe(3)
    expect(ROLE_TOKEN_COUNTS.tool).toBe(1)

    const textPart = { type: 'text' as const, text: 'abcdefgh' }
    expect(estimatePartTokens(textPart)).toBe(2)
    expect(estimatePartPayloadTokens(textPart)).toBe(2)

    const toolResultPart = {
      type: 'tool-result' as const,
      toolCallId: 'c1',
      toolName: 'Read',
      output: 'abcdefgh',
      isError: false
    }
    expect(estimatePartPayloadTokens(toolResultPart)).toBe(2)
    expect(estimatePartTokens(toolResultPart)).toBe(3)

    const singleToolTokens = estimateToolTokens(tool)
    expect(singleToolTokens).toBeGreaterThan(0)
    expect(estimatePreparedContextTokens([], []).estimatedInputTokens).toBe(0)
    expect(estimateInputTokens([], [tool])).toBe(singleToolTokens)
    expect(estimatePreparedContextTokens([], [tool, tool]).estimatedInputTokens).toBe(
      singleToolTokens * 2
    )
  })

  it('user reuses cloned tool arrays when caching with createToolArrayCache, then hits avoid recompute until a field changes', () => {
    const cache = createToolArrayCache<number>()
    let calls = 0
    const compute = vi.fn<(snapshot: readonly ChatProviderTool[]) => number>((snapshot) => {
      calls += 1
      return snapshot.length * 10 + calls
    })
    const mutableTool: ChatProviderTool = {
      name: 'Alpha',
      description: 'First description',
      inputSchema: { type: 'object', properties: {} }
    }
    const list1 = [mutableTool]
    const list2 = [mutableTool]

    const first = cache.getOrCompute(list1, compute)
    expect(cache.getOrCompute(list1, compute)).toBe(first)
    expect(cache.getOrCompute(list2, compute)).toBe(first)
    expect(compute).toHaveBeenCalledTimes(1)

    mutableTool.description = 'Updated description'
    const recomputed = cache.getOrCompute(list2, compute)
    expect(recomputed).not.toBe(first)
    expect(compute).toHaveBeenCalledTimes(2)
  })
})
