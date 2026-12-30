import type { TelemetryContext, TextGeneration } from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import { findSafeCutPoint } from '../../context/compaction/cut-point'
import { generateCompactionSummary } from '../../context/compaction/summarizer'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { DEFAULT_COMPACTION_MIN_REMAINING_STEPS, DEFAULT_COMPACTION_THRESHOLD_RATIO } from './types'

const SUBAGENT_KEEP_RECENT_RATIO = 0.3
const SUBAGENT_MAX_SUMMARY_CHARS = 8_000
const MAX_CONSECUTIVE_SUBAGENT_COMPACTION_FAILURES = 2

const toolSchemaTokenCache = new WeakMap<readonly ChatProviderTool[], number>()

function getCachedToolTokens(tools: readonly ChatProviderTool[] | undefined): number {
  if (!tools || tools.length === 0) return 0
  const cached = toolSchemaTokenCache.get(tools)
  if (cached !== undefined) return cached
  const computed = estimatePreparedContextTokens([], tools).estimatedInputTokens
  toolSchemaTokenCache.set(tools, computed)
  return computed
}

/**
 * O(parts) strict upper bound on message token estimates without scanning characters:
 * for every UTF-16 string `s`, `Math.ceil(ascii / 4 + nonAscii) <= s.length`.
 */
function computeMessagesTokenUpperBound(messages: readonly ChatProviderMessage[]): number {
  let upperBound = 0
  for (const message of messages) {
    upperBound += message.role.length
    for (const part of message.parts) {
      if (part.type === 'text' || part.type === 'reasoning') {
        upperBound += part.text.length
      } else if (part.type === 'tool-call') {
        upperBound += part.toolName.length + part.argumentsJson.length
      } else {
        upperBound += part.toolName.length + part.output.length
      }
    }
  }
  return upperBound
}

interface SubagentCompactionInput {
  readonly history: readonly ChatProviderMessage[]
  readonly tools?: readonly ChatProviderTool[]
  readonly maxInputTokens: number
  readonly remainingSteps: number
  readonly provider: ChatProvider
  readonly textGeneration: TextGeneration
  readonly signal: AbortSignal
  readonly thresholdRatio?: number
  readonly minRemainingSteps?: number
  readonly consecutiveFailures?: number
  readonly telemetry?: TelemetryContext
  readonly onStart?: (info: { readonly tokensBefore: number }) => void
}

type SubagentCompactionResult =
  | {
      readonly compacted: true
      readonly messages: ChatProviderMessage[]
      readonly tokensBefore: number
      readonly tokensAfter: number
      readonly retainedHandles: readonly string[]
    }
  | {
      readonly compacted: false
      readonly failed?: boolean
      readonly tokensBefore: number
    }

/**
 * Independent mid-run subagent auto-compaction executed inside `prepareNextStep()`:
 * Triggers ONLY when child estimated input tokens exceed `85%` of `maxInputTokens`
 * and `remainingSteps >= 3`, preserving leading system messages and keeping recent
 * tool-call/result pairs intact via `findSafeCutPoint` + `generateCompactionSummary`.
 */
async function maybeCompactSubagentHistory(
  input: SubagentCompactionInput
): Promise<SubagentCompactionResult> {
  const thresholdRatio = input.thresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO
  const minRemainingSteps = input.minRemainingSteps ?? DEFAULT_COMPACTION_MIN_REMAINING_STEPS
  const consecutiveFailures = input.consecutiveFailures ?? 0

  if (
    input.remainingSteps < minRemainingSteps ||
    consecutiveFailures >= MAX_CONSECUTIVE_SUBAGENT_COMPACTION_FAILURES
  ) {
    return { compacted: false, tokensBefore: 0 }
  }

  let bodyStart = 0
  while (bodyStart < input.history.length && input.history[bodyStart].role === 'system') {
    bodyStart += 1
  }
  if (input.history.length - bodyStart < 3) {
    return { compacted: false, tokensBefore: 0 }
  }

  const thresholdTokens = input.maxInputTokens * thresholdRatio
  const upperBoundTokens =
    getCachedToolTokens(input.tools) + computeMessagesTokenUpperBound(input.history)
  if (upperBoundTokens <= thresholdTokens) {
    return { compacted: false, tokensBefore: upperBoundTokens }
  }

  const tokensBefore = estimatePreparedContextTokens(
    input.history,
    input.tools
  ).estimatedInputTokens
  if (tokensBefore <= thresholdTokens) {
    return { compacted: false, tokensBefore }
  }

  const leadingSystem = input.history.slice(0, bodyStart)
  const body = input.history.slice(bodyStart)

  const keepRecentTokens = Math.max(
    512,
    Math.floor(input.maxInputTokens * SUBAGENT_KEEP_RECENT_RATIO)
  )
  const cut = findSafeCutPoint(body, { keepRecentTokens })
  const toSummarize = cut.isSplitTurn ? [...cut.toSummarize, ...cut.turnPrefix] : cut.toSummarize

  if (toSummarize.length === 0) {
    return { compacted: false, tokensBefore }
  }

  input.onStart?.({ tokensBefore })

  try {
    const generated = await generateCompactionSummary({
      textGeneration: input.textGeneration,
      provider: input.provider,
      messages: toSummarize,
      signal: input.signal,
      maxSummaryChars: SUBAGENT_MAX_SUMMARY_CHARS,
      isSplitTurn: cut.isSplitTurn,
      thinkingEffort: 'none',
      modelInputBudget: input.maxInputTokens,
      telemetry: input.telemetry
    })

    const checkpointMessage: ChatProviderMessage = {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: `[Subagent compaction checkpoint — earlier steps summarized]\n${generated.summary}`
        }
      ]
    }
    const nextMessages: ChatProviderMessage[] = [...leadingSystem, checkpointMessage, ...cut.toKeep]
    const tokensAfter = estimatePreparedContextTokens(
      nextMessages,
      input.tools
    ).estimatedInputTokens
    if (tokensAfter >= tokensBefore) {
      return { compacted: false, tokensBefore }
    }

    return {
      compacted: true,
      messages: nextMessages,
      tokensBefore,
      tokensAfter,
      retainedHandles: generated.retainedObservationHandles ?? []
    }
  } catch (error) {
    if (input.signal.aborted) throw error
    return { compacted: false, failed: true, tokensBefore }
  }
}

export {
  MAX_CONSECUTIVE_SUBAGENT_COMPACTION_FAILURES,
  maybeCompactSubagentHistory,
  SUBAGENT_KEEP_RECENT_RATIO,
  SUBAGENT_MAX_SUMMARY_CHARS,
  type SubagentCompactionInput,
  type SubagentCompactionResult
}
