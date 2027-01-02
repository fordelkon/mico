import {
  applyDriftMetadataOnly,
  type BoundScope,
  buildBannerMap,
  type PackedRecall,
  packRecallSummaries,
  selectRecallRecords,
  verifyMemoryEvidence
} from '@mico/coding-agent/knowledge'
import type { MemoryTaskPhase } from '@mico/protocol'
import type { SnapshotVisibility } from '../contracts/schema'
import type { MemoryRepository } from '../store/repository'

interface PackMemoryRecallOptions {
  repository: MemoryRepository
  scopes: readonly BoundScope[]
  visibility: SnapshotVisibility
  requestText: string
  cwd?: string | null
  taskPhase: MemoryTaskPhase
  topics: number
  /** When set, records a recall audit entry via `repository.recordRecallAudit`. */
  audit?: {
    sessionId: string | null
  }
}

/**
 * Loads records visible in the given MVCC snapshot, verifies file/symbol evidence
 * against the workspace, ranks recall candidates, packs bounded summary lines,
 * and optionally records recall telemetry in the repository audit log.
 */
export async function packMemoryRecall(options: PackMemoryRecallOptions): Promise<PackedRecall> {
  const { repository, scopes, visibility, requestText, cwd, taskPhase, topics, audit } = options
  const records = repository.queryRecords(scopes, visibility)
  const verifications = await verifyMemoryEvidence(records, cwd)
  const annotated = records.map((record) => applyDriftMetadataOnly(record, verifications))
  const selected = selectRecallRecords(annotated, requestText, { taskPhase })
  const packed = packRecallSummaries(selected, buildBannerMap(verifications), topics)
  if (audit) {
    repository.recordRecallAudit(
      audit.sessionId,
      visibility.pinnedCommitSeq,
      taskPhase,
      packed.output,
      packed.records
    )
  }
  return packed
}
