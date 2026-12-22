/**
 * Shared memory contracts and Zod schemas.
 *
 * Architectural rationale:
 * - Symbol-level evidence fields (`symbol`, `snippetSha256`, `gitBranch`) follow
 *   `ClickHouse/loom` and `mex-memory/mex` so staleness checks verify the exact
 *   bound symbol block instead of false-firing on unrelated file edits.
 * - `verificationState` (`verified` / `unverified` / `rejected`) follows
 *   `evolving-profile` process-memory verification and explicit dead-end marking.
 * - `MemorySearchResult` structured abstention (`abstained`, `unmatchedTerms`)
 *   follows `Brain4Agent` so low-signal or mismatched queries signal abstention
 *   explicitly rather than forcing guesses.
 * - `MemoryContext.forFilePath` enables `mex-memory/mex`-style pre-edit lookup
 *   of project lessons bound to a workspace-relative path.
 */
import * as z from 'zod'

const MAX_MEMORY_CONTENT_BYTES = 4 * 1024
const MAX_MEMORY_SEARCH_BYTES = 16 * 1024
const MAX_MEMORY_EVIDENCE_ITEMS = 8
const MAX_MEMORY_EVIDENCE_FILE_BYTES = 1024 * 1024

const MemoryScopeSchema = z.enum(['user', 'project'])
const MemoryCategorySchema = z.enum(['user', 'feedback', 'project', 'reference'])
const MemoryVerificationStateSchema = z.enum(['verified', 'unverified', 'rejected'])
const MemoryKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    'Use a stable lowercase key with letters, digits, dots, underscores, or hyphens.'
  )
const MemoryRevisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const MemoryVersionSchema = z.object({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  revision: MemoryRevisionSchema
})
const MemoryEvidenceSchema = z.strictObject({
  filePath: z.string().trim().min(1).max(512),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  symbol: z.string().trim().min(1).max(128).optional(),
  snippetSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  gitBranch: z.string().trim().min(1).max(128).optional()
})
const MemoryEvidencePathsSchema = z
  .array(z.string().trim().min(1).max(641))
  .max(MAX_MEMORY_EVIDENCE_ITEMS)
const MemoryProvenanceSchema = z.strictObject({
  sourceSessionId: z.string().trim().min(1).max(128).optional(),
  sourceKind: z.enum(['user', 'assistant']).optional()
})
const MemorySearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(256),
  scope: MemoryScopeSchema.optional(),
  limit: z.number().int().min(1).max(20).optional()
})
const MemorySummarySchema = z.string().trim().min(1).max(160)
const MemoryContentSchema = z
  .string()
  .min(1)
  .max(MAX_MEMORY_CONTENT_BYTES)
  .refine((content) => Buffer.byteLength(content, 'utf8') <= MAX_MEMORY_CONTENT_BYTES, {
    message: 'Memory content must not exceed 4 KiB of UTF-8 text.'
  })
const MemoryRememberInputSchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  category: MemoryCategorySchema,
  summary: MemorySummarySchema,
  content: MemoryContentSchema,
  expectedRevision: MemoryRevisionSchema.optional(),
  evidence: z.array(MemoryEvidenceSchema).max(MAX_MEMORY_EVIDENCE_ITEMS).optional(),
  provenance: MemoryProvenanceSchema.optional(),
  verificationState: MemoryVerificationStateSchema.optional()
})
const MemoryForgetInputSchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  expectedRevision: MemoryRevisionSchema
})
type MemoryScope = z.infer<typeof MemoryScopeSchema>
type MemoryCategory = z.infer<typeof MemoryCategorySchema>
type MemoryVerificationState = z.infer<typeof MemoryVerificationStateSchema>
type MemoryEvidence = z.infer<typeof MemoryEvidenceSchema>
type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>
type MemorySearchInput = z.infer<typeof MemorySearchInputSchema>
type MemoryRememberInput = z.infer<typeof MemoryRememberInputSchema>
type MemoryForgetInput = z.infer<typeof MemoryForgetInputSchema>

interface MemoryRecord {
  scope: MemoryScope
  projectId?: string
  key: string
  category: MemoryCategory
  summary: string
  content: string
  revision: number
  updatedAt: number
  evidence?: MemoryEvidence[]
  createdAt?: string
  lastVerifiedAt?: string
  provenance?: MemoryProvenance
  verificationState?: MemoryVerificationState
}

interface MemorySearchResult {
  records: MemoryRecord[]
  truncated: boolean
  abstained?: boolean
  unmatchedTerms?: string[]
}

interface MemoryReceipt {
  scope: MemoryScope
  key: string
  revision: number
  deleted: boolean
}

interface MemoryQueryOptions {
  cwd?: string
}

interface MemoryContext {
  /** One JSON line per summary with scope, key and revision enables in-turn invalidation. */
  preferences(requestText?: string, options?: MemoryQueryOptions): Promise<string>
  search(input: MemorySearchInput, options?: MemoryQueryOptions): Promise<MemorySearchResult>
  remember(input: MemoryRememberInput, signal?: AbortSignal): Promise<MemoryReceipt>
  forget(input: MemoryForgetInput, signal?: AbortSignal): Promise<MemoryReceipt>
  /** Returns project memories bound via evidence to `filePath`, with staleness verified. */
  forFilePath?(filePath: string, options?: MemoryQueryOptions): Promise<readonly MemoryRecord[]>
}

export {
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_SEARCH_BYTES,
  MemoryEvidencePathsSchema,
  MemoryEvidenceSchema,
  MemoryProvenanceSchema,
  MemoryVerificationStateSchema,
  MemoryVersionSchema,
  MemorySearchInputSchema,
  MemoryRememberInputSchema,
  MemoryForgetInputSchema
}
export type {
  MemoryScope,
  MemoryCategory,
  MemoryVerificationState,
  MemoryEvidence,
  MemoryProvenance,
  MemoryQueryOptions,
  MemorySearchInput,
  MemoryRememberInput,
  MemoryForgetInput,
  MemoryRecord,
  MemorySearchResult,
  MemoryReceipt,
  MemoryContext
}
