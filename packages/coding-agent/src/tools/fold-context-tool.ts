import * as z from 'zod'
import { defineAgentTool, type AgentTool } from './contract'

const MAX_FOLD_SPAN_KEY_CHARS = 128
const MAX_FOLD_GIST_CHARS = 2_048
const MAX_FOLD_COVERED_CALL_IDS = 128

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

      let resolvedCallIds = coveredToolCallIds
      if (resolvedCallIds === undefined && listFoldableSpans) {
        const match = listFoldableSpans().find((span) => span.spanKey === spanKey)
        if (match?.toolCallIds?.length) {
          resolvedCallIds = [...match.toolCallIds]
        }
      }

      const request: FoldContextRequest =
        resolvedCallIds !== undefined
          ? { spanKey, gist, coveredToolCallIds: resolvedCallIds }
          : { spanKey, gist }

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
