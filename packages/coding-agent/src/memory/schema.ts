/**
 * Shared memory contracts and Zod schemas.
 *
 * Architectural rationale:
 * - Symbol-level evidence fields (`symbol`, `snippetSha256`, `normalizedTokenSha`,
 *   `gitBranch`) follow `ClickHouse/loom` and `mex-memory/mex` so staleness checks
 *   verify the exact bound symbol block with comment/whitespace tolerance and
 *   rename/move tracking instead of false-firing on unrelated edits.
 * - Typed knowledge classification (`knowledgeClass`, `enforcement`, `conditions`,
 *   `exceptions`, `pinned`) enables `TypeRetrieve` budget partitioning and
 *   deterministic `taskPhase` routing.
 * - `verificationState` (`verified` / `unverified` / `rejected`) follows
 *   `evolving-profile` process-memory verification and explicit dead-end marking.
 * - `MemoryToolRememberInputSchema` strictly omits `provenance` and `taintLevel`
 *   so model tool calls cannot spoof `sourceKind: 'user'` or launder untrusted
 *   taint, while `MemoryRememberInputSchema` remains backward-compatible for
 *   internal/UI callers.
 * - `MemorySearchResult` structured abstention (`abstained`, `unmatchedTerms`,
 *   `corpusMissing`, `termFrequencies`, `perRecordMissingTerms`) follows
 *   `Brain4Agent` evidence-first diagnostics.
 * - `MemoryContext.checkRevisions` supports PlanFence revision invalidation.
 */
import * as z from 'zod'

const MAX_MEMORY_CONTENT_BYTES = 4 * 1024
const MAX_MEMORY_SEARCH_BYTES = 16 * 1024
const MAX_MEMORY_EVIDENCE_ITEMS = 8
const MAX_MEMORY_EVIDENCE_FILE_BYTES = 1024 * 1024
const MAX_MEMORY_CLAUSE_ITEMS = 8

const MemoryScopeSchema = z.enum(['user', 'project'])
const MemoryCategorySchema = z.enum(['user', 'feedback', 'project', 'reference'])
const MemoryVerificationStateSchema = z.enum(['verified', 'unverified', 'rejected'])
const MemoryKnowledgeClassSchema = z.enum([
  'constraint',
  'procedural',
  'belief',
  'preference',
  'episodic'
])
const MemoryEnforcementSchema = z.enum(['hard_guardrail', 'default_policy', 'soft_style'])
const MemoryDriftStateSchema = z.enum([
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
])
const MemoryTaskPhaseSchema = z.enum(['focused_execution', 'planning_or_qa', 'verification'])
const MemoryTaintLevelSchema = z.enum(['clean', 'untrusted_context'])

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
const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/)
const MemoryEvidenceSchema = z.strictObject({
  filePath: z.string().trim().min(1).max(512),
  sha256: Sha256HexSchema,
  symbol: z.string().trim().min(1).max(128).optional(),
  snippetSha256: Sha256HexSchema.optional(),
  normalizedTokenSha: Sha256HexSchema.optional(),
  gitBranch: z.string().trim().min(1).max(128).optional()
})
const MemoryEvidencePathsSchema = z
  .array(z.string().trim().min(1).max(641))
  .max(MAX_MEMORY_EVIDENCE_ITEMS)
const MemoryProvenanceSchema = z.strictObject({
  sourceSessionId: z.string().trim().min(1).max(128).optional(),
  sourceKind: z.enum(['user', 'assistant']).optional()
})
const MemoryClauseListSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(MAX_MEMORY_CLAUSE_ITEMS)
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
  verificationState: MemoryVerificationStateSchema.optional(),
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  pinned: z.boolean().optional(),
  sourceQuote: z.string().trim().min(1).max(320).optional(),
  taintLevel: MemoryTaintLevelSchema.optional()
})
/**
 * Model-facing tool schema for `RememberMemory`. Strictly omits `provenance`
 * and `taintLevel` so model tool calls cannot spoof `sourceKind: 'user'` or
 * clear untrusted taint; the host stamps provenance and taint authoritatively.
 */
const MemoryToolRememberInputSchema = MemoryRememberInputSchema.omit({
  provenance: true,
  taintLevel: true
})
const MemoryForgetInputSchema = z.strictObject({
  scope: MemoryScopeSchema,
  key: MemoryKeySchema,
  expectedRevision: MemoryRevisionSchema
})

type MemoryScope = z.infer<typeof MemoryScopeSchema>
type MemoryCategory = z.infer<typeof MemoryCategorySchema>
type MemoryVerificationState = z.infer<typeof MemoryVerificationStateSchema>
type MemoryKnowledgeClass = z.infer<typeof MemoryKnowledgeClassSchema>
type MemoryEnforcement = z.infer<typeof MemoryEnforcementSchema>
type MemoryDriftState = z.infer<typeof MemoryDriftStateSchema>
type MemoryTaskPhase = z.infer<typeof MemoryTaskPhaseSchema>
type MemoryTaintLevel = z.infer<typeof MemoryTaintLevelSchema>
type MemoryEvidence = z.infer<typeof MemoryEvidenceSchema>
type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>
type MemorySearchInput = z.infer<typeof MemorySearchInputSchema>
type MemoryRememberInput = z.infer<typeof MemoryRememberInputSchema>
type MemoryToolRememberInput = z.infer<typeof MemoryToolRememberInputSchema>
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
  knowledgeClass?: MemoryKnowledgeClass
  enforcement?: MemoryEnforcement
  conditions?: string[]
  exceptions?: string[]
  pinned?: boolean
  driftState?: MemoryDriftState
  driftDetail?: string
  resolvedFilePath?: string
  resolvedSymbol?: string
  taintLevel?: MemoryTaintLevel
  sourceQuote?: string
}

interface MemorySearchResult {
  records: MemoryRecord[]
  truncated: boolean
  abstained?: boolean
  unmatchedTerms?: string[]
  corpusMissing?: string[]
  termFrequencies?: Record<string, number>
  perRecordMissingTerms?: Record<string, string[]>
}

interface MemoryReceipt {
  scope: MemoryScope
  key: string
  revision: number
  deleted: boolean
  relatedActiveKeys?: string[]
}

interface MemoryQueryOptions {
  cwd?: string
  taskPhase?: MemoryTaskPhase
  snapshotCommitSeq?: number
}

interface MemoryRevisionDependency {
  scope: MemoryScope
  key: string
  revision: number
}

interface MemoryRevisionCheckResult {
  scope: MemoryScope
  key: string
  expectedRevision: number
  currentRevision: number | null
  stale: boolean
}

interface MemoryContext {
  /** One JSON line per summary with scope, key and revision enables in-turn invalidation. */
  preferences(requestText?: string, options?: MemoryQueryOptions): Promise<string>
  search(input: MemorySearchInput, options?: MemoryQueryOptions): Promise<MemorySearchResult>
  remember(input: MemoryRememberInput, signal?: AbortSignal): Promise<MemoryReceipt>
  forget(input: MemoryForgetInput, signal?: AbortSignal): Promise<MemoryReceipt>
  /** Returns project memories bound via evidence to `filePath`, with staleness verified. */
  forFilePath?(filePath: string, options?: MemoryQueryOptions): Promise<readonly MemoryRecord[]>
  /** Verifies whether plan-fenced memory dependencies still match current head revisions. */
  checkRevisions?(
    deps: readonly MemoryRevisionDependency[]
  ): Promise<readonly MemoryRevisionCheckResult[]>
}

export type {
  MemoryCategory,
  MemoryContext,
  MemoryDriftState,
  MemoryEnforcement,
  MemoryEvidence,
  MemoryForgetInput,
  MemoryKnowledgeClass,
  MemoryProvenance,
  MemoryQueryOptions,
  MemoryReceipt,
  MemoryRecord,
  MemoryRememberInput,
  MemoryRevisionCheckResult,
  MemoryRevisionDependency,
  MemoryScope,
  MemorySearchInput,
  MemorySearchResult,
  MemoryTaintLevel,
  MemoryTaskPhase,
  MemoryToolRememberInput,
  MemoryVerificationState
}
export {
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_SEARCH_BYTES,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryEvidencePathsSchema,
  MemoryEvidenceSchema,
  MemoryForgetInputSchema,
  MemoryKnowledgeClassSchema,
  MemoryProvenanceSchema,
  MemoryRememberInputSchema,
  MemorySearchInputSchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryToolRememberInputSchema,
  MemoryVerificationStateSchema,
  MemoryVersionSchema
}
