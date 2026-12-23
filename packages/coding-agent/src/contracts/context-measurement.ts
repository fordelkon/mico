import * as z from 'zod'
import { ModelEntryIdSchema } from './session'

/**
 * Content-free context token attribution (`claude-devtools` waterfall taxonomy).
 * Each count uses the same application heuristic as `estimatedInputTokens` so buckets sum
 * strictly to `estimatedInputTokens` without exposing message payloads.
 */
const ContextTokenBreakdownSchema = z.object({
  systemAndTools: z.number().int().nonnegative().finite(),
  workspaceGuidance: z.number().int().nonnegative().finite(),
  skillsAndMcpCatalog: z.number().int().nonnegative().finite(),
  recalledMemory: z.number().int().nonnegative().finite(),
  compactionCheckpoint: z.number().int().nonnegative().finite().optional(),
  conversationText: z.number().int().nonnegative().finite(),
  toolObservations: z.number().int().nonnegative().finite(),
  reasoning: z.number().int().nonnegative().finite()
})

/**
 * Root instruction-file size diagnostics (`agentlint` guidance budget check).
 * Reports only byte metrics and threshold state without leaking file contents.
 */
const GuidanceDiagnosticsSchema = z.object({
  rootBytes: z.number().int().nonnegative().finite(),
  recommendedMaxBytes: z.number().int().positive().finite(),
  exceedsRecommendedBytes: z.boolean()
})

/** Approximate application-visible input projection, never model or wire usage. */
const ContextMeasurementSchema = z.object({
  policyId: z.literal('unicode-heuristic-v1'),
  estimatedInputTokens: z.number().int().nonnegative().finite(),
  modelEntryId: ModelEntryIdSchema.optional(),
  contextWindow: z.number().int().min(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  applicationInputBudgetTokens: z.number().int().positive().optional(),
  shortenedToolResults: z.number().int().positive().optional(),
  archivedToolInputs: z.number().int().positive().optional(),
  schemaTruncated: z.boolean().optional(),
  breakdown: ContextTokenBreakdownSchema.optional(),
  /** Included in systemAndTools. Only identifiers and estimated counts cross the bridge. */
  toolDefinitions: z
    .array(z.object({ name: z.string().max(128), tokens: z.number().int().nonnegative() }))
    .max(128)
    .optional(),
  cacheHitRate: z.number().min(0).max(1).finite().optional(),
  guidanceDiagnostics: GuidanceDiagnosticsSchema.optional()
})

type ContextTokenBreakdown = z.infer<typeof ContextTokenBreakdownSchema>
type GuidanceDiagnostics = z.infer<typeof GuidanceDiagnosticsSchema>
type ContextMeasurement = z.infer<typeof ContextMeasurementSchema>

export {
  type ContextMeasurement,
  ContextMeasurementSchema,
  type ContextTokenBreakdown,
  ContextTokenBreakdownSchema,
  type GuidanceDiagnostics,
  GuidanceDiagnosticsSchema
}
