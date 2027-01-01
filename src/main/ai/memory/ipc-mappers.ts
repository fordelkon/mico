import type { MemoryEvidence, MemoryRecord } from '@mico/coding-agent/knowledge'
import {
  MAX_RECALLED_TOPICS,
  type MemoryItem,
  type MemorySettings
} from '@shared/ipc/schemas/memory'

export const RECALL_SETTINGS_META_KEY = 'recall_settings'

export type RecallSettings = MemorySettings

export const DEFAULT_RECALL_SETTINGS: RecallSettings = {
  automatic: true,
  project: true,
  fileReminders: true,
  topics: MAX_RECALLED_TOPICS
}

export function evidenceView(ev: MemoryEvidence): NonNullable<MemoryItem['evidence']>[number] {
  const view: NonNullable<MemoryItem['evidence']>[number] = {
    filePath: ev.filePath,
    sha256: ev.sha256
  }
  if (ev.symbol !== undefined) view.symbol = ev.symbol
  if (ev.gitBranch !== undefined) view.gitBranch = ev.gitBranch
  return view
}

export function toMemoryItem(record: MemoryRecord): MemoryItem {
  const item: MemoryItem = {
    key: record.key,
    scope: record.scope,
    summary: record.summary,
    content: record.content,
    category: record.category,
    revision: record.revision,
    updatedAt: record.updatedAt
  }
  if (record.createdAt !== undefined) item.createdAt = record.createdAt
  if (record.lastVerifiedAt !== undefined) item.lastVerifiedAt = record.lastVerifiedAt
  if (record.knowledgeClass !== undefined) item.knowledgeClass = record.knowledgeClass
  if (record.enforcement !== undefined) item.enforcement = record.enforcement
  if (record.pinned !== undefined) item.pinned = record.pinned
  if (record.conditions !== undefined) item.conditions = record.conditions
  if (record.exceptions !== undefined) item.exceptions = record.exceptions
  if (record.sourceQuote !== undefined) item.sourceQuote = record.sourceQuote
  if (record.taintLevel !== undefined) item.taintLevel = record.taintLevel
  if (record.evidence !== undefined) item.evidence = record.evidence.map(evidenceView)
  if (record.provenance !== undefined) item.provenance = record.provenance
  if (record.verificationState !== undefined) item.verificationState = record.verificationState
  if (record.driftState !== undefined) item.driftState = record.driftState
  if (record.driftDetail !== undefined) item.driftDetail = record.driftDetail
  if (record.resolvedFilePath !== undefined) item.resolvedFilePath = record.resolvedFilePath
  if (record.resolvedSymbol !== undefined) item.resolvedSymbol = record.resolvedSymbol
  return item
}
