import * as z from 'zod'
import { utf8ByteLength } from '../text-truncation'
import {
  MAX_MEMORY_CLAUSE_ITEMS,
  MAX_MEMORY_CONTENT_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_EVIDENCE_PATH_CHARS,
  MAX_MEMORY_EVIDENCE_SYMBOL_CHARS,
  MAX_MEMORY_KEY_CHARS,
  MAX_MEMORY_SOURCE_QUOTE_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  MEMORY_CATEGORIES,
  MEMORY_DRIFT_STATES,
  MEMORY_ENFORCEMENTS,
  MEMORY_KNOWLEDGE_CLASSES,
  MEMORY_SCOPES,
  MEMORY_SOURCE_KINDS,
  MEMORY_TAINT_LEVELS,
  MEMORY_TASK_PHASES,
  MEMORY_VERIFICATION_STATES,
  type MemoryEvidence,
  type MemoryForgetInput,
  type MemoryProvenance,
  type MemoryRememberInput,
  type MemoryRevisionDependency,
  type MemorySearchInput,
  type MemoryToolRememberInput
} from '../types/memory'

const MemoryScopeSchema = z.enum(MEMORY_SCOPES)
const MemoryCategorySchema = z.enum(MEMORY_CATEGORIES)
const MemoryVerificationStateSchema = z.enum(MEMORY_VERIFICATION_STATES)
const MemoryKnowledgeClassSchema = z.enum(MEMORY_KNOWLEDGE_CLASSES)
const MemoryEnforcementSchema = z.enum(MEMORY_ENFORCEMENTS)
const MemoryDriftStateSchema = z.enum(MEMORY_DRIFT_STATES)
const MemoryTaskPhaseSchema = z.enum(MEMORY_TASK_PHASES)
const MemoryTaintLevelSchema = z.enum(MEMORY_TAINT_LEVELS)
const MemorySourceKindSchema = z.enum(MEMORY_SOURCE_KINDS)

const MemoryKeySchema = z
  .string()
  .min(1)
  .max(MAX_MEMORY_KEY_CHARS)
  .regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    'Use a stable lowercase key with letters, digits, dots, underscores, or hyphens.'
  )

const MemoryRevisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

const memoryVersionFields = {
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  revision: MemoryRevisionSchema
}
const MemoryVersionSchema = z.object(
  memoryVersionFields
) satisfies z.ZodType<MemoryRevisionDependency>

const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/)

const MemoryEvidenceSchema = z.strictObject({
  filePath: z.string().trim().min(1).max(MAX_MEMORY_EVIDENCE_PATH_CHARS),
  sha256: Sha256HexSchema,
  symbol: z.string().trim().min(1).max(MAX_MEMORY_EVIDENCE_SYMBOL_CHARS).optional(),
  snippetSha256: Sha256HexSchema.optional(),
  normalizedTokenSha: Sha256HexSchema.optional(),
  gitBranch: z.string().trim().min(1).max(128).optional()
}) satisfies z.ZodType<MemoryEvidence>

const MemoryEvidencePathsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(MAX_MEMORY_EVIDENCE_PATH_CHARS + 1 + MAX_MEMORY_EVIDENCE_SYMBOL_CHARS)
  )
  .max(MAX_MEMORY_EVIDENCE_ITEMS)

const MemoryProvenanceSchema = z.strictObject({
  sourceSessionId: z.string().trim().min(1).max(128).optional(),
  sourceEventSeq: z.int().positive().optional(),
  sourceKind: MemorySourceKindSchema.optional()
}) satisfies z.ZodType<MemoryProvenance>

const MemoryClauseListSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(MAX_MEMORY_CLAUSE_ITEMS)

/** A projected summary can include an evidence notice beyond the stored summary limit. */
const MemoryRecallSummarySchema = z.strictObject({
  ...memoryVersionFields,
  projectId: z.string().optional(),
  category: MemoryCategorySchema,
  summary: z.string(),
  verificationState: MemoryVerificationStateSchema.optional(),
  sourceKind: MemorySourceKindSchema.optional(),
  hasSource: z.boolean().optional(),
  hasEvidence: z.boolean().optional(),
  taintLevel: MemoryTaintLevelSchema.optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  pinned: z.boolean().optional(),
  driftState: MemoryDriftStateSchema.optional()
})
type MemoryRecallSummary = z.infer<typeof MemoryRecallSummarySchema>

const MemorySearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(256),
  scope: MemoryScopeSchema.optional(),
  limit: z.number().int().min(1).max(20).optional()
}) satisfies z.ZodType<MemorySearchInput>

const MemorySummarySchema = z.string().trim().min(1).max(MAX_MEMORY_SUMMARY_CHARS)

const MemoryContentSchema = z
  .string()
  .min(1)
  .max(MAX_MEMORY_CONTENT_BYTES)
  .refine((content) => utf8ByteLength(content) <= MAX_MEMORY_CONTENT_BYTES, {
    message: 'Memory content must not exceed 4 KiB of UTF-8 text.'
  })

const MemorySourceQuoteSchema = z.string().trim().min(1).max(MAX_MEMORY_SOURCE_QUOTE_CHARS)

const MemoryRememberInputSchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  category: MemoryCategorySchema,
  summary: MemorySummarySchema,
  content: MemoryContentSchema,
  expectedRevision: MemoryRevisionSchema.optional(),
  evidence: z.array(MemoryEvidenceSchema).max(MAX_MEMORY_EVIDENCE_ITEMS).optional(),
  provenance: MemoryProvenanceSchema.optional(),
  verificationState: MemoryVerificationStateSchema.optional(),
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  pinned: z.boolean().optional(),
  sourceQuote: MemorySourceQuoteSchema.optional().describe(
    'Optional exact excerpt of the current user message supporting this memory. Omit it when no exact quote applies.'
  ),
  taintLevel: MemoryTaintLevelSchema.optional()
}) satisfies z.ZodType<MemoryRememberInput>

/** The model supplies paths. The host computes evidence and stamps provenance and taint. */
const MemoryToolRememberInputSchema = MemoryRememberInputSchema.omit({
  evidence: true,
  provenance: true,
  taintLevel: true
}).extend({
  evidencePaths: MemoryEvidencePathsSchema.optional().describe(
    'Project scope only. Optional workspace-relative files ("path/to/file.ts") or symbols ("path/to/file.ts#symbolName") bound as drift-checked evidence.'
  )
}) satisfies z.ZodType<MemoryToolRememberInput>

const MemoryForgetInputSchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  expectedRevision: MemoryRevisionSchema
}) satisfies z.ZodType<MemoryForgetInput>

export {
  MemoryCategorySchema,
  MemoryClauseListSchema,
  MemoryContentSchema,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryEvidenceSchema,
  MemoryForgetInputSchema,
  MemoryKeySchema,
  MemoryKnowledgeClassSchema,
  MemoryProvenanceSchema,
  type MemoryRecallSummary,
  MemoryRecallSummarySchema,
  MemoryRememberInputSchema,
  MemoryRevisionSchema,
  MemoryScopeSchema,
  MemorySearchInputSchema,
  MemorySourceKindSchema,
  MemorySourceQuoteSchema,
  MemorySummarySchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryToolRememberInputSchema,
  MemoryVerificationStateSchema,
  MemoryVersionSchema,
  Sha256HexSchema
}
