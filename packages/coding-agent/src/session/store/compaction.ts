import { createHash } from 'node:crypto'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import {
  extractFileOperations,
  type SerializedFileOperations
} from '../../context/compaction/section-parsers'
import type {
  CheckpointReference,
  CheckpointSource,
  CompactionNoticeReason
} from '../../ports/session-store'
import type { CompactionTreeEntry, SessionTreeEntry } from '../tree/types'
import { hasUnretriableLatestRun, hasUnsettledToolOutcomes } from './run-journal'
import {
  type AcceptedContextCheckpoint,
  type CompactionBoundary,
  canonicalJson,
  persistTreeEntry,
  type SessionRecord,
  UNKNOWN_TOOL_OUTCOME_MESSAGE
} from './types'

function computeSourceDigest(
  throughSequence: number,
  messages: readonly ChatProviderMessage[]
): string {
  return createHash('sha256').update(canonicalJson({ throughSequence, messages })).digest('hex')
}

function hydrateBoundariesFromTree(session: SessionRecord): void {
  const branch = session.tree.getBranch()
  for (let index = 0; index < branch.length; index += 1) {
    const entry = branch[index]
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const next = branch[index + 1]
      if (next?.type === 'message' && next.message.role === 'tool') continue
      const sequence = ++session.nextSequence
      session.compactionBoundaries.push({
        sequence,
        leafId: entry.id
      })
    } else if (entry.type === 'compaction') {
      const coverage = session.nextSequence
      session.checkpointCoverageByEntryId.set(entry.id, coverage)
    }
  }
}

function findLatestCompactionInPath(
  path: readonly SessionTreeEntry[]
): { entry: CompactionTreeEntry; index: number } | null {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index]
    if (entry.type === 'compaction') return { entry, index }
  }
  return null
}

function findLatestCompactionOnBranch(
  session: SessionRecord
): { entry: CompactionTreeEntry; index: number } | null {
  return findLatestCompactionInPath(session.tree.getBranch())
}

function findBoundaryBySequence(
  session: SessionRecord,
  throughSequence: number
): CompactionBoundary | undefined {
  for (let index = session.compactionBoundaries.length - 1; index >= 0; index -= 1) {
    const boundary = session.compactionBoundaries[index]
    if (boundary.sequence === throughSequence) return boundary
  }
  return undefined
}

function getLatestCheckpointCoverage(session: SessionRecord): number {
  const latest = findLatestCompactionOnBranch(session)
  if (!latest) return 0
  return session.checkpointCoverageByEntryId.get(latest.entry.id) ?? 0
}

function buildMessagesThroughBoundary(
  session: SessionRecord,
  branchIndexById: ReadonlyMap<string, number>,
  latestCompaction: { entry: CompactionTreeEntry; index: number } | null,
  boundaryLeafId: string
): ChatProviderMessage[] {
  const boundaryIndex = branchIndexById.get(boundaryLeafId)
  if (boundaryIndex === undefined) return []

  if (!latestCompaction || boundaryIndex > latestCompaction.index) {
    return session.tree.buildReplayMessages(boundaryLeafId)
  }

  // When a prior compaction retained a suffix containing this boundary, slice the canonical
  // replay bindings through boundaryLeafId without resurrecting earlier turns or duplicating
  // SessionTree projection rules.
  const bindings = session.tree.buildReplayBindings()
  const messages: ChatProviderMessage[] = []
  for (const binding of bindings) {
    if (binding.entryId === latestCompaction.entry.id) {
      messages.push(binding.message)
      continue
    }
    const entryIndex = branchIndexById.get(binding.entryId)
    if (entryIndex !== undefined && entryIndex <= boundaryIndex) {
      messages.push(binding.message)
    }
  }
  return messages
}

function indexBranch(branch: readonly SessionTreeEntry[]): Map<string, number> {
  const indexById = new Map<string, number>()
  for (let index = 0; index < branch.length; index += 1) {
    indexById.set(branch[index].id, index)
  }
  return indexById
}

function getCompactionSource(
  session: SessionRecord,
  options?: { beforeSequence: number }
): CheckpointSource | null {
  const branch = session.tree.getBranch()
  const branchIndexById = indexBranch(branch)

  const latestCompaction = findLatestCompactionInPath(branch)
  const latestCoverage = latestCompaction
    ? (session.checkpointCoverageByEntryId.get(latestCompaction.entry.id) ?? 0)
    : 0
  const upperBound = options?.beforeSequence ?? Number.MAX_SAFE_INTEGER

  for (let index = session.compactionBoundaries.length - 1; index >= 0; index -= 1) {
    const boundary = session.compactionBoundaries[index]
    if (boundary.sequence >= upperBound || boundary.sequence < latestCoverage) continue
    if (boundary.leafId === null || !branchIndexById.has(boundary.leafId)) continue

    const messages = buildMessagesThroughBoundary(
      session,
      branchIndexById,
      latestCompaction,
      boundary.leafId
    )
    return {
      throughSequence: boundary.sequence,
      sourceDigest: computeSourceDigest(boundary.sequence, messages),
      messages
    }
  }
  return null
}

function commitContextCheckpoint(
  session: SessionRecord,
  input: CheckpointReference & {
    summary: string
    trigger: 'manual' | 'auto'
  },
  allowActiveRun: boolean,
  now: () => number
): AcceptedContextCheckpoint {
  if (allowActiveRun ? hasUnsettledToolOutcomes(session) : hasUnretriableLatestRun(session)) {
    throw new Error(UNKNOWN_TOOL_OUTCOME_MESSAGE)
  }
  if (input.summary.trim().length === 0) {
    throw new Error('Compaction summary must not be empty.')
  }

  const boundary = findBoundaryBySequence(session, input.coverage.throughSequence)
  if (!boundary || boundary.leafId === null) {
    throw new Error('Checkpoint boundary does not match a completed turn on the active branch.')
  }

  const branch = session.tree.getBranch()
  const branchIndexById = indexBranch(branch)
  const boundaryIndex = branchIndexById.get(boundary.leafId)
  if (boundaryIndex === undefined) {
    throw new Error('Checkpoint boundary is not on the active branch.')
  }

  const latestCompaction = findLatestCompactionInPath(branch)
  const messages = buildMessagesThroughBoundary(
    session,
    branchIndexById,
    latestCompaction,
    boundary.leafId
  )
  const currentDigest = computeSourceDigest(boundary.sequence, messages)
  if (currentDigest !== input.sourceDigest) {
    throw new Error('Checkpoint source digest no longer matches the captured history.')
  }

  let firstKeptEntryId: string | null = null
  for (let index = boundaryIndex + 1; index < branch.length; index += 1) {
    const candidate = branch[index]
    if (candidate.type === 'message' || candidate.type === 'branch_summary') {
      firstKeptEntryId = candidate.id
      break
    }
  }

  const priorOps: SerializedFileOperations | undefined =
    latestCompaction &&
    (latestCompaction.entry.readFiles !== undefined ||
      latestCompaction.entry.modifiedFiles !== undefined)
      ? {
          readFiles: latestCompaction.entry.readFiles ?? [],
          modifiedFiles: latestCompaction.entry.modifiedFiles ?? []
        }
      : undefined
  const fileOps = extractFileOperations(messages, priorOps)

  const compactionInput: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'> = {
    summary: input.summary,
    firstKeptEntryId,
    tokensBefore: estimatePreparedContextTokens(messages).estimatedInputTokens,
    trigger: input.trigger
  }
  if (fileOps.readFiles.length > 0) compactionInput.readFiles = fileOps.readFiles
  if (fileOps.modifiedFiles.length > 0) compactionInput.modifiedFiles = fileOps.modifiedFiles

  const entryId = persistTreeEntry(session, session.tree.appendCompaction(compactionInput)).id
  session.checkpointCoverageByEntryId.set(entryId, boundary.sequence)
  if (allowActiveRun && session.activeRunId !== null) {
    const activeRun = session.runs.get(session.activeRunId)
    if (activeRun) {
      const activeTurn = session.turns.get(activeRun.turnId)
      if (activeTurn) {
        activeTurn.baseLeafId = entryId
      }
    }
  }
  session.summary.updatedAt = now()

  return { checkpointEventId: entryId }
}

function recordCompactionNotice(
  session: SessionRecord,
  input: CheckpointReference & {
    reason: CompactionNoticeReason
    message: string
  },
  now: () => number
): void {
  const boundary = findBoundaryBySequence(session, input.coverage.throughSequence)
  if (!boundary) {
    throw new Error('Compaction notice boundary does not exist.')
  }
  session.compactionNotices.push({
    sessionId: input.sessionId,
    throughSequence: input.coverage.throughSequence,
    sourceDigest: input.sourceDigest,
    reason: input.reason,
    message: input.message,
    timestamp: now()
  })
}

export {
  commitContextCheckpoint,
  findBoundaryBySequence,
  getCompactionSource,
  getLatestCheckpointCoverage,
  hydrateBoundariesFromTree,
  recordCompactionNotice
}
