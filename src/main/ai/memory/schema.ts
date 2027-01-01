/**
 * MVCC SQLite memory store constants, snapshot visibility, and version record contracts.
 */

import type {
  MemoryCategory,
  MemoryEnforcement,
  MemoryEvidence,
  MemoryKnowledgeClass,
  MemoryProvenance,
  MemoryScope,
  MemoryTaintLevel,
  MemoryVerificationState
} from '@mico/protocol'

const MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE = 10_000

interface SnapshotVisibility {
  pinnedCommitSeq: number
  latestOwnCommit?: ReadonlyMap<string, number>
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
  verificationState?: MemoryVerificationState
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

export type { MemoryVersionRecord, SnapshotVisibility }
export { MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE }
