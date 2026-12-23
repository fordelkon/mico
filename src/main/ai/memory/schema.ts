/**
 * Pure V1 MVCC SQLite memory store constants, enums, and version record contracts.
 *
 * Architectural rationale:
 * - MVCC SQLite (`memory.db`) enforces a high per-scope safety cap
 *   (`MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE = 10_000`) while prompt projection
 *   stays strictly bounded to 8 KiB (`MAX_MEMORY_PREFERENCES_BYTES`) with a
 *   dedicated 2.5 KiB Slot 0 reservation (`MAX_SLOT0_GUARDRAIL_BYTES`) for
 *   pinned constraints and hard guardrails.
 */

import type { MemoryContext, MemoryRecord, MemoryScope } from '@mico/coding-agent'
import { MAX_MEMORY_RECORDS } from '@shared/ipc/schemas/memory'
import * as z from 'zod'

const MAX_MEMORY_TOMBSTONES = 1_000
const MAX_MEMORY_PREFERENCES_BYTES = 8 * 1024
const MAX_SLOT0_GUARDRAIL_BYTES = 2_560
const MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE = 10_000

type MemoryCategory = MemoryRecord['category']
type MemoryKnowledgeClass = NonNullable<MemoryRecord['knowledgeClass']>
type MemoryEnforcement = NonNullable<MemoryRecord['enforcement']>
type MemoryDriftState = NonNullable<MemoryRecord['driftState']>
type MemoryTaintLevel = NonNullable<MemoryRecord['taintLevel']>
type MemoryEvidence = NonNullable<MemoryRecord['evidence']>[number]
type MemoryProvenance = NonNullable<MemoryRecord['provenance']>
type MemoryQueryOptions = NonNullable<Parameters<MemoryContext['preferences']>[1]>
type MemoryTaskPhase = NonNullable<MemoryQueryOptions['taskPhase']>
type MemoryRevisionDependency = Parameters<NonNullable<MemoryContext['checkRevisions']>>[0][number]
type MemoryRevisionCheckResult = Awaited<
  ReturnType<NonNullable<MemoryContext['checkRevisions']>>
>[number]

const MemoryCategoryEnumSchema: z.ZodType<MemoryCategory> = z.enum([
  'user',
  'feedback',
  'project',
  'reference'
])
const MemoryKnowledgeClassEnumSchema: z.ZodType<MemoryKnowledgeClass> = z.enum([
  'constraint',
  'procedural',
  'belief',
  'preference',
  'episodic'
])
const MemoryEnforcementEnumSchema: z.ZodType<MemoryEnforcement> = z.enum([
  'hard_guardrail',
  'default_policy',
  'soft_style'
])
const MemoryDriftStateEnumSchema: z.ZodType<MemoryDriftState> = z.enum([
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
])
const MemoryTaintLevelEnumSchema: z.ZodType<MemoryTaintLevel> = z.enum([
  'clean',
  'untrusted_context'
])

const CATEGORY_DEFAULT_CLASS = {
  feedback: 'constraint',
  user: 'preference',
  project: 'procedural',
  reference: 'belief'
} satisfies Record<MemoryCategory, MemoryKnowledgeClass>

const CATEGORY_DEFAULT_ENFORCEMENT = {
  feedback: 'default_policy',
  user: 'soft_style',
  project: 'default_policy',
  reference: 'soft_style'
} satisfies Record<MemoryCategory, MemoryEnforcement>

interface KnowledgeDefaults {
  knowledgeClass: MemoryKnowledgeClass
  enforcement: MemoryEnforcement
}

/** Resolves default `knowledgeClass` and `enforcement` from legacy `category` when omitted. */
function resolveKnowledgeDefaults(
  category: MemoryCategory,
  knowledgeClass?: MemoryKnowledgeClass,
  enforcement?: MemoryEnforcement
): KnowledgeDefaults {
  return {
    knowledgeClass: knowledgeClass ?? CATEGORY_DEFAULT_CLASS[category],
    enforcement: enforcement ?? CATEGORY_DEFAULT_ENFORCEMENT[category]
  }
}

interface MemoryVersionRecord {
  versionId: string
  entryId: string
  scope: MemoryScope
  projectId?: string
  key: string
  revision: number
  commitSeq: number
  category: MemoryCategory
  knowledgeClass: MemoryKnowledgeClass
  enforcement: MemoryEnforcement
  summary: string
  content: string
  contentSha256: string
  conditions?: string[]
  exceptions?: string[]
  verificationState?: MemoryRecord['verificationState']
  provenance?: MemoryProvenance
  sourceEventSeq?: number
  sourceQuote?: string
  taintLevel: MemoryTaintLevel
  validFromAt: number
  validToAt: number | null
  recordedAt: number
  supersededByVer: string | null
  supersededCommitSeq: number | null
  lastVerifiedAt: number | null
  evidence?: MemoryEvidence[]
}

export type {
  MemoryCategory,
  MemoryDriftState,
  MemoryEnforcement,
  MemoryEvidence,
  MemoryKnowledgeClass,
  MemoryProvenance,
  MemoryQueryOptions,
  MemoryRevisionCheckResult,
  MemoryRevisionDependency,
  MemoryTaintLevel,
  MemoryTaskPhase,
  MemoryVersionRecord
}
export {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_MEMORY_RECORDS,
  MAX_MEMORY_TOMBSTONES,
  MAX_SLOT0_GUARDRAIL_BYTES,
  MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE,
  MemoryCategoryEnumSchema,
  MemoryDriftStateEnumSchema,
  MemoryEnforcementEnumSchema,
  MemoryKnowledgeClassEnumSchema,
  MemoryTaintLevelEnumSchema,
  resolveKnowledgeDefaults
}
