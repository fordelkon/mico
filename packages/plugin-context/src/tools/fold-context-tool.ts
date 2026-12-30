import * as z from 'zod'
import { defineAgentTool, ToolValidationError, type AgentTool } from '@mico/coding-agent/primitives'

const MAX_FOLD_SPAN_KEY_CHARS = 128
const MAX_FOLD_GIST_CHARS = 2_048
const MAX_FOLD_COVERED_CALL_IDS = 128
const MAX_LISTED_SPAN_KEYS = 8

const FoldContextInputSchema = z.strictObject({
  spanKey: z.string().trim().min(1).max(MAX_FOLD_SPAN_KEY_CHARS),
  gist: z.string().trim().min(1).max(MAX_FOLD_GIST_CHARS),
  coveredToolCallIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(MAX_FOLD_COVERED_CALL_IDS)
    .optional()
})

type FoldContextInput = z.infer<typeof FoldContextInputSchema>

interface FoldContextRequest {
  readonly spanKey: string
  readonly gist: string
  readonly coveredToolCallIds?: readonly string[]
}

interface FoldContextOutcome {
  readonly foldedCalls: number
  readonly estimatedTokensSaved: number
  readonly note?: string
}

interface FoldableSpanSummary {
  readonly spanKey: string
  readonly label?: string
  readonly toolCallIds?: readonly string[]
  readonly estimatedTokens?: number
}

interface FoldContextOptions {
  readonly onFold: (request: FoldContextRequest) => FoldContextOutcome | Promise<FoldContextOutcome>
  readonly listFoldableSpans?: () => readonly FoldableSpanSummary[]
}

const DEFAULT_FOLD_NOTE =
  'Span folded in active context projection; durable history and raw observations remain queryable via ReadToolResult.'

function formatAvailableSpanEntry(span: FoldableSpanSummary): string {
  if (
    span.estimatedTokens !== undefined &&
    Number.isFinite(span.estimatedTokens) &&
    span.estimatedTokens > 0
  ) {
    return `${span.spanKey} (~${Math.round(span.estimatedTokens)} tokens)`
  }
  return span.spanKey
}

function buildUnknownSpanError(spanKey: string, available: readonly FoldableSpanSummary[]): string {
  const addressable = available.filter((span) => Boolean(span.toolCallIds?.length))
  if (addressable.length === 0) {
    return `Cannot fold span "${spanKey}": no completed exploration spans are currently available to fold. Wait until an earlier read-only exploration batch settles or provide explicit coveredToolCallIds.`
  }
  const listed = addressable.slice(0, MAX_LISTED_SPAN_KEYS).map(formatAvailableSpanEntry).join(', ')
  const overflow =
    addressable.length > MAX_LISTED_SPAN_KEYS
      ? ` (+${addressable.length - MAX_LISTED_SPAN_KEYS} more)`
      : ''
  return `Unknown spanKey "${spanKey}". Available foldable spanKeys: ${listed}${overflow}. Retry FoldContext with one of these spanKeys or provide explicit coveredToolCallIds.`
}

/**
 * Creates the model-initiated `FoldContext` tool (`Blockether/vis` active folding pattern).
 * Lets the model collapse a completed exploration span into a concise verified gist without
 * spending an extra LLM summarization call or mutating durable session history.
 */
function createFoldContextTool(options: FoldContextOptions): AgentTool<FoldContextInput> {
  const { onFold, listFoldableSpans } = options

  return defineAgentTool({
    name: 'FoldContext',
    description:
      'Fold a completed exploration span in the active context projection into a concise gist (<= 2048 chars) to reclaim context budget without mutating durable history. Raw observations remain queryable via ReadToolResult.',
    promptSnippet:
      'Fold completed read-only exploration spans into concise gists when context budget grows tight.',
    promptGuidelines: [
      'Use FoldContext only for completed exploration spans whose raw logs/files are no longer needed verbatim; include exact file paths, symbols, and conclusions in gist.'
    ],
    inputSchema: FoldContextInputSchema,
    isConcurrencySafe: () => false,
    operation: () => ({ kind: 'read-only' }),
    async execute({ spanKey, gist, coveredToolCallIds }, { signal }) {
      signal.throwIfAborted()

      let resolvedCallIds: string[]
      if (coveredToolCallIds !== undefined) {
        resolvedCallIds = [...new Set(coveredToolCallIds)]
      } else if (listFoldableSpans) {
        const availableSpans = listFoldableSpans()
        const match = availableSpans.find((span) => span.spanKey === spanKey)
        if (!match?.toolCallIds?.length) {
          throw new ToolValidationError(buildUnknownSpanError(spanKey, availableSpans))
        }
        resolvedCallIds = [...new Set(match.toolCallIds)]
      } else {
        throw new ToolValidationError(
          `Cannot fold span "${spanKey}" without coveredToolCallIds or a foldable-span registry. Provide a valid spanKey from the runtime meter or explicit non-empty coveredToolCallIds.`
        )
      }

      if (resolvedCallIds.length === 0) {
        throw new ToolValidationError(
          `Cannot fold span "${spanKey}": resolved coveredToolCallIds is empty. Provide a valid spanKey or explicit non-empty coveredToolCallIds.`
        )
      }

      const request: FoldContextRequest = {
        spanKey,
        gist,
        coveredToolCallIds: resolvedCallIds
      }

      const outcome = await onFold(request)
      signal.throwIfAborted()

      const payload = {
        spanKey,
        foldedCalls: Number.isFinite(outcome.foldedCalls)
          ? Math.max(0, Math.trunc(outcome.foldedCalls))
          : 0,
        estimatedTokensSaved: Number.isFinite(outcome.estimatedTokensSaved)
          ? Math.max(0, Math.trunc(outcome.estimatedTokensSaved))
          : 0,
        note: outcome.note ?? DEFAULT_FOLD_NOTE
      }

      return {
        output: JSON.stringify(payload),
        details: payload
      }
    }
  })
}

export {
  MAX_FOLD_COVERED_CALL_IDS,
  MAX_FOLD_GIST_CHARS,
  MAX_FOLD_SPAN_KEY_CHARS,
  createFoldContextTool
}
export type {
  FoldContextInput,
  FoldContextOptions,
  FoldContextOutcome,
  FoldContextRequest,
  FoldableSpanSummary
}
