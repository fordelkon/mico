import { type TextGeneration, TextGenerationRejected } from '@mico/agent-core'
import { type ChatProvider, type ChatProviderMessage, ProviderError } from '@mico/ai-providers'
import { createSessionSummaryInstructions } from '../prompt/summary-instructions'
import { estimatePreparedContextTokens } from './context-estimator'
import {
  extractFileOperations,
  formatFileOperationsSection,
  stripFileOperationsSection,
  type SerializedFileOperations
} from './cut-point'
import { ProviderInputLimitExceeded } from './provider-input'
import { SummaryInputPlan } from './summary-input'

/** Hard ceiling for one accepted summary; accumulation stops here before memory can grow unbounded. */
const DEFAULT_MAX_SUMMARY_CHARS = 20_000
const SUMMARY_INPUT_BUDGET_TOKENS = 32_000
const MAX_SUMMARY_REQUESTS = 64
const MAX_OVERFLOW_RETRIES = 4

interface CompactionSummaryInput {
  textGeneration: TextGeneration
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  signal: AbortSignal
  maxSummaryChars?: number
  priorFileOps?: SerializedFileOperations
  customInstructions?: string
  isSplitTurn?: boolean
  onBeforeBatch?: (batchIndex: number) => void
}

interface CompactionSummaryResult {
  summary: string
  fileOps: SerializedFileOperations
}

function buildSummaryInstructions(
  maxSummaryChars: number,
  customInstructions?: string,
  isSplitTurn?: boolean
): string {
  let instructions = createSessionSummaryInstructions(maxSummaryChars)
  const trimmed = customInstructions?.trim()
  if (trimmed) {
    instructions = `${instructions}\n\n# Additional instructions\n${trimmed}`
  }
  if (isSplitTurn) {
    instructions = `${instructions}\n\n# Split turn context\nThe active turn continues in kept recent messages; preserve the user request and earlier steps cleanly without repeating kept tool results.`
  }
  return instructions
}

/**
 * Summarizes compaction source messages across bounded sequential batches with
 * context-overflow halving retries, then appends cumulative file operations within
 * `maxSummaryChars`.
 */
async function generateCompactionSummary(
  input: CompactionSummaryInput
): Promise<CompactionSummaryResult> {
  const maxSummaryChars = input.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
  const instructions = buildSummaryInstructions(
    maxSummaryChars,
    input.customInstructions,
    input.isSplitTurn
  )
  const plan = new SummaryInputPlan(input.messages, instructions)
  let cursor = { index: 0, offset: 0 }
  let summary: string | undefined
  let budget = SUMMARY_INPUT_BUDGET_TOKENS
  let overflowRetries = 0
  let lastOverflow: { inputTokens: number; error: ProviderError } | undefined
  let requests = 0

  while (plan.hasRemaining(cursor)) {
    input.signal.throwIfAborted()
    if (requests >= MAX_SUMMARY_REQUESTS) {
      throw new ProviderInputLimitExceeded(
        'The conversation could not be summarized within the 64-request safety limit. The history is unchanged. Start a new conversation with the relevant details.'
      )
    }
    input.onBeforeBatch?.(requests)
    const batch = plan.next(cursor, summary, budget, input.signal)
    const inputTokens = estimatePreparedContextTokens(batch.request.messages).estimatedInputTokens
    if (lastOverflow && inputTokens >= lastOverflow.inputTokens) throw lastOverflow.error
    requests += 1
    try {
      summary = await input.textGeneration.generate({
        provider: input.provider,
        request: batch.request,
        maxOutputChars: maxSummaryChars
      })
      // Failed attempts never consume source evidence or advance the cursor.
      cursor = batch.next
      lastOverflow = undefined
    } catch (error) {
      input.signal.throwIfAborted()
      if (
        !(error instanceof ProviderError) ||
        error.kind !== 'context_overflow' ||
        overflowRetries >= MAX_OVERFLOW_RETRIES
      ) {
        throw error
      }
      overflowRetries += 1
      lastOverflow = { inputTokens, error }
      // Only evidence can shrink. Halving the entire request can leave less
      // room than the checkpoint itself, even when a smaller batch would fit.
      const fixed = plan.fixedInputTokens(summary, input.signal)
      budget = fixed + Math.floor((inputTokens - fixed) / 2)
    }
  }

  if (!summary) {
    throw new TextGenerationRejected('The model returned empty text.', 'empty')
  }

  const fileOps = extractFileOperations(input.messages, input.priorFileOps)
  const fileOpsSection = formatFileOperationsSection(fileOps)
  const cleanedSummary = stripFileOperationsSection(summary)
  let finalSummary = cleanedSummary || summary
  if (fileOpsSection) {
    const withFileOps = cleanedSummary ? `${cleanedSummary}\n\n${fileOpsSection}` : fileOpsSection
    if (withFileOps.length <= maxSummaryChars) {
      finalSummary = withFileOps
    }
  }

  return { summary: finalSummary, fileOps }
}

export {
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary,
  MAX_OVERFLOW_RETRIES,
  MAX_SUMMARY_REQUESTS,
  SUMMARY_INPUT_BUDGET_TOKENS
}
export type { CompactionSummaryInput, CompactionSummaryResult }
