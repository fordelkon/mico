import type { TelemetryContext, TextGeneration } from '@mico/agent-core'
import type { ChatProvider, ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import { findSafeCutPoint } from '../../context/compaction/cut-point'
import { generateCompactionSummary } from '../../context/compaction/summarizer'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { DEFAULT_COMPACTION_MIN_REMAINING_STEPS, DEFAULT_COMPACTION_THRESHOLD_RATIO } from './types'

const SUBAGENT_KEEP_RECENT_RATIO = 0.3
const SUBAGENT_MAX_SUMMARY_CHARS = 8_000
const MAX_CONSECUTIVE_SUBAGENT_COMPACTION_FAILURES = 2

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

  const tokensBefore = estimatePreparedContextTokens(
    input.history,
    input.tools
  ).estimatedInputTokens

  if (
    input.remainingSteps < minRemainingSteps ||
    consecutiveFailures >= MAX_CONSECUTIVE_SUBAGENT_COMPACTION_FAILURES ||
    tokensBefore <= input.maxInputTokens * thresholdRatio
  ) {
    return { compacted: false, tokensBefore }
  }

  let bodyStart = 0
  while (bodyStart < input.history.length && input.history[bodyStart].role === 'system') {
    bodyStart += 1
  }
  const leadingSystem = input.history.slice(0, bodyStart)
  const body = input.history.slice(bodyStart)
  if (body.length < 3) {
    return { compacted: false, tokensBefore }
  }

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
