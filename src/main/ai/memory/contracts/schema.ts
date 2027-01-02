/**
 * MVCC SQLite memory store constants, recall settings, snapshot visibility,
 * and version record contracts.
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
import { MAX_RECALLED_TOPICS, type MemorySettings } from '@shared/ipc/schemas/memory'

const RECALL_SETTINGS_META_KEY = 'recall_settings'

type RecallSettings = MemorySettings

const DEFAULT_RECALL_SETTINGS: RecallSettings = {
  automatic: true,
  project: true,
  fileReminders: true,
  topics: MAX_RECALLED_TOPICS
}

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

export type { MemoryVersionRecord, RecallSettings, SnapshotVisibility }
export { DEFAULT_RECALL_SETTINGS, RECALL_SETTINGS_META_KEY }
