import {
  MemoryCategorySchema,
  MemoryDriftStateSchema,
  MemoryEnforcementSchema,
  MemoryKnowledgeClassSchema,
  MemoryScopeSchema,
  MemoryTaintLevelSchema,
  MemoryTaskPhaseSchema,
  MemoryVerificationStateSchema
} from '@mico/coding-agent/contracts'
import * as z from 'zod'
import { WorkspaceProjectIdSchema } from '../../data/schemas/workspace'

const MAX_MEMORY_RECORDS = 200
const MAX_MEMORY_PAGE_LIMIT = 100
const MAX_RECALLED_TOPICS = 3
const MAX_MEMORY_HISTORY_LIMIT = 100
const MAX_MEMORY_VERIFY_TARGETS = 50

const MemorySettingsSchema = z.strictObject({
  automatic: z.boolean(),
  project: z.boolean(),
  fileReminders: z.boolean().default(true),
  topics: z.number().int().min(0).max(MAX_RECALLED_TOPICS)
})

const projectId = WorkspaceProjectIdSchema.max(512).optional()
const identity = {
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  scope: MemoryScopeSchema
}
const fields = {
  ...identity,
  summary: z.string().trim().min(1).max(160),
  content: z.string().min(1).max(4096),
  category: MemoryCategorySchema
}
const revision = z.number().int().positive()
const MemoryClauseListSchema = z.array(z.string().trim().min(1).max(200)).max(8)

const MemoryEvidenceViewSchema = z.strictObject({
  filePath: z.string(),
  sha256: z.string().optional(),
  symbol: z.string().optional(),
  gitBranch: z.string().optional()
})

const MemoryProvenanceViewSchema = z.strictObject({
  sourceKind: z.enum(['user', 'assistant']).optional(),
  sourceSessionId: z.string().optional(),
  sourceEventSeq: z.int().positive().optional()
})

const MemorySourceRequestSchema = z.strictObject({ ...identity, projectId, revision })
const MemorySourceSchema = z.strictObject({
  sessionTitle: z.string().max(256),
  turnOrdinal: z.int().positive(),
  recordedAt: z.int().nonnegative(),
  excerpt: z.string().max(640),
  truncated: z.boolean(),
  quoteMatched: z.boolean()
})
type MemorySourceRequest = z.infer<typeof MemorySourceRequestSchema>
type MemorySource = z.infer<typeof MemorySourceSchema>

const MemoryItemSchema = z.strictObject({
  ...fields,
  revision,
  updatedAt: z.number().int().nonnegative(),
  createdAt: z.string().optional(),
  lastVerifiedAt: z.string().optional(),
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  pinned: z.boolean().optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  sourceQuote: z.string().max(320).optional(),
  taintLevel: MemoryTaintLevelSchema.optional(),
  evidence: z.array(MemoryEvidenceViewSchema).optional(),
  provenance: MemoryProvenanceViewSchema.optional(),
  verificationState: MemoryVerificationStateSchema.optional(),
  driftState: MemoryDriftStateSchema.optional(),
  driftDetail: z.string().optional(),
  resolvedFilePath: z.string().optional(),
  resolvedSymbol: z.string().optional()
})

const MemoryVersionViewSchema = z.strictObject({
  revision,
  commitSeq: z.number().int().nonnegative(),
  sourceQuote: z.string().max(320).optional(),
  evidence: z.array(MemoryEvidenceViewSchema).optional(),
  taintLevel: MemoryTaintLevelSchema.optional(),
  lastVerifiedAt: z.string().optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  summary: z.string(),
  content: z.string(),
  category: MemoryCategorySchema,
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  pinned: z.boolean().optional(),
  verificationState: MemoryVerificationStateSchema.optional(),
  provenance: MemoryProvenanceViewSchema.optional(),
  recordedAt: z.number().int().nonnegative(),
  supersededAt: z.number().int().nonnegative().nullable()
})

const MemoryPreviewItemSchema = z.strictObject({
  verificationState: MemoryVerificationStateSchema.optional(),
  sourceKind: z.enum(['user', 'assistant']).optional(),
  hasSource: z.boolean().optional(),
  hasEvidence: z.boolean().optional(),
  conditions: MemoryClauseListSchema.optional(),
  exceptions: MemoryClauseListSchema.optional(),
  taintLevel: MemoryTaintLevelSchema.optional(),
  ...identity,
  summary: z.string(),
  category: MemoryCategorySchema.optional(),
  knowledgeClass: MemoryKnowledgeClassSchema.optional(),
  enforcement: MemoryEnforcementSchema.optional(),
  pinned: z.boolean().optional(),
  driftState: MemoryDriftStateSchema.optional(),
  revision: revision.optional()
})
const MemoryPreviewSchema = z.array(MemoryPreviewItemSchema).max(128)

const MemoryVerifyTargetSchema = z.strictObject(identity)

const MemoryDriftResultSchema = z.strictObject({
  revision: revision.optional(),
  ...identity,
  driftState: MemoryDriftStateSchema,
  driftDetail: z.string().optional(),
  resolvedFilePath: z.string().optional(),
  resolvedSymbol: z.string().optional()
})

const MemoryRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list'),
    projectId,
    scope: MemoryScopeSchema.optional(),
    category: MemoryCategorySchema.optional(),
    knowledgeClass: MemoryKnowledgeClassSchema.optional(),
    verificationState: MemoryVerificationStateSchema.optional(),
    pinnedOnly: z.boolean().optional(),
    search: z.string().trim().max(256).optional(),
    limit: z.number().int().min(1).max(MAX_MEMORY_PAGE_LIMIT).default(50),
    offset: z.number().int().min(0).max(20_000).default(0),
    verifyDrift: z.boolean().default(false)
  }),
  z.strictObject({
    action: z.literal('preview'),
    projectId,
    query: z.string().max(4096),
    taskPhase: MemoryTaskPhaseSchema.default('planning_or_qa')
  }),
  z.strictObject({
    action: z.literal('configure'),
    projectId,
    settings: MemorySettingsSchema
  }),
  z.strictObject({
    action: z.literal('save'),
    projectId,
    ...fields,
    expectedRevision: z.number().int().nonnegative(),
    // Omitted fields preserve the previous choice. Null restores category defaults.
    knowledgeClass: MemoryKnowledgeClassSchema.nullable().optional(),
    enforcement: MemoryEnforcementSchema.nullable().optional(),
    pinned: z.boolean().optional(),
    conditions: MemoryClauseListSchema.optional(),
    exceptions: MemoryClauseListSchema.optional(),
    sourceQuote: z.string().trim().max(320).nullable().optional(),
    verificationState: MemoryVerificationStateSchema.optional()
  }),
  z.strictObject({
    action: z.literal('forget'),
    projectId,
    ...identity,
    expectedRevision: revision
  }),
  z.strictObject({
    action: z.literal('history'),
    projectId,
    ...identity,
    limit: z.number().int().min(1).max(MAX_MEMORY_HISTORY_LIMIT).default(50)
  }),
  z.strictObject({
    action: z.literal('rollback'),
    projectId,
    ...identity,
    targetRevision: revision,
    expectedRevision: revision
  }),
  z.strictObject({
    action: z.literal('verify'),
    projectId,
    targets: z.array(MemoryVerifyTargetSchema).min(1).max(MAX_MEMORY_VERIFY_TARGETS)
  })
])

const MemoryScopeCountsSchema = z.strictObject({
  user: z.number().int().nonnegative(),
  project: z.number().int().nonnegative()
})

const MemoryResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('page'),
    settings: MemorySettingsSchema,
    records: z.array(MemoryItemSchema).max(MAX_MEMORY_PAGE_LIMIT),
    totalCount: z.number().int().nonnegative(),
    scopeCounts: MemoryScopeCountsSchema,
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    hasMore: z.boolean()
  }),
  z.strictObject({
    kind: z.literal('settings'),
    settings: MemorySettingsSchema
  }),
  z.strictObject({
    kind: z.literal('preview'),
    settings: MemorySettingsSchema,
    preview: MemoryPreviewSchema
  }),
  z.strictObject({
    kind: z.literal('saved'),
    settings: MemorySettingsSchema,
    record: MemoryItemSchema
  }),
  z.strictObject({
    kind: z.literal('forgotten'),
    settings: MemorySettingsSchema,
    scope: MemoryScopeSchema,
    key: identity.key,
    revision,
    relatedActiveKeys: z.array(z.string()).max(5).optional()
  }),
  z.strictObject({
    kind: z.literal('history'),
    scope: MemoryScopeSchema,
    key: identity.key,
    currentRevision: z.number().int().nonnegative(),
    versions: z.array(MemoryVersionViewSchema).max(MAX_MEMORY_HISTORY_LIMIT)
  }),
  z.strictObject({
    kind: z.literal('rolled-back'),
    settings: MemorySettingsSchema,
    record: MemoryItemSchema,
    targetRevision: revision
  }),
  z.strictObject({
    kind: z.literal('verified'),
    results: z.array(MemoryDriftResultSchema).max(MAX_MEMORY_VERIFY_TARGETS)
  })
])

type MemoryRequest = z.input<typeof MemoryRequestSchema>
type ParsedMemoryRequest = z.output<typeof MemoryRequestSchema>
type MemoryResult = z.output<typeof MemoryResultSchema>
type MemoryItem = z.output<typeof MemoryItemSchema>
type MemorySettings = z.output<typeof MemorySettingsSchema>
type MemoryPreviewItem = z.output<typeof MemoryPreviewItemSchema>
type MemoryVersionView = z.output<typeof MemoryVersionViewSchema>
type MemoryDriftResult = z.output<typeof MemoryDriftResultSchema>

export {
  MemorySourceRequestSchema,
  MemorySourceSchema,
  type MemorySourceRequest,
  type MemorySource,
  MAX_MEMORY_HISTORY_LIMIT,
  MAX_MEMORY_PAGE_LIMIT,
  MAX_MEMORY_RECORDS,
  MAX_MEMORY_VERIFY_TARGETS,
  MAX_RECALLED_TOPICS,
  MemoryCategorySchema,
  MemoryClauseListSchema,
  MemoryDriftResultSchema,
  MemoryEvidenceViewSchema,
  MemoryItemSchema,
  MemoryPreviewItemSchema,
  MemoryPreviewSchema,
  MemoryRequestSchema,
  MemoryResultSchema,
  MemoryScopeCountsSchema,
  MemorySettingsSchema,
  MemoryVersionViewSchema,
  type MemoryDriftResult,
  type MemoryItem,
  type MemoryPreviewItem,
  type MemoryRequest,
  type MemoryResult,
  type MemorySettings,
  type MemoryVersionView,
  type ParsedMemoryRequest
}
