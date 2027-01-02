import type { MemoryEvidence, MemoryRecord } from '@mico/protocol'
import type { MemoryDriftResult, MemoryItem, MemoryVersionView } from '@shared/ipc/schemas/memory'
import type { MemoryVersionRecord } from '../contracts/schema'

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

export function toMemoryVersionView(item: MemoryVersionRecord): MemoryVersionView {
  const view: MemoryVersionView = {
    revision: item.revision,
    commitSeq: item.commitSeq,
    summary: item.summary,
    content: item.content,
    category: item.category,
    recordedAt: item.recordedAt,
    supersededAt: item.validToAt,
    taintLevel: item.taintLevel
  }
  if (item.knowledgeClass !== undefined) view.knowledgeClass = item.knowledgeClass
  if (item.enforcement !== undefined) view.enforcement = item.enforcement
  if (item.verificationState !== undefined) view.verificationState = item.verificationState
  if (item.provenance !== undefined) view.provenance = item.provenance
  if (item.sourceQuote !== undefined) view.sourceQuote = item.sourceQuote
  if (item.evidence) view.evidence = item.evidence.map(evidenceView)
  if (item.lastVerifiedAt !== null) {
    view.lastVerifiedAt = new Date(item.lastVerifiedAt).toISOString()
  }
  if (item.conditions) view.conditions = item.conditions
  if (item.exceptions) view.exceptions = item.exceptions
  return view
}

export function toMemoryDriftResult(record: MemoryRecord): MemoryDriftResult {
  const item: MemoryDriftResult = {
    scope: record.scope,
    key: record.key,
    revision: record.revision,
    driftState: record.driftState ?? 'unverified'
  }
  if (record.driftDetail !== undefined) item.driftDetail = record.driftDetail
  if (record.resolvedFilePath !== undefined) item.resolvedFilePath = record.resolvedFilePath
  if (record.resolvedSymbol !== undefined) item.resolvedSymbol = record.resolvedSymbol
  return item
}
