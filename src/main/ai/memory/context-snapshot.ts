import {
  MAX_MEMORY_SEARCH_BYTES,
  type MemoryContext,
  type MemoryForgetInput,
  MemoryForgetInputSchema,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  MemoryRememberInputSchema,
  MemorySearchInputSchema,
  type MemorySearchResult
} from '@mico/coding-agent'
import { applyEvidenceVerification, verifyMemoryEvidence } from './evidence'
import { rankSearchRecordsDetailed } from './recall'
import type { MemoryRepository } from './repository'
import { assertSafeMemoryWrite } from './safety'
import type {
  MemoryQueryOptions,
  MemoryRevisionCheckResult,
  MemoryRevisionDependency,
  MemoryTaintLevel,
  MemoryTaskPhase
} from './schema'
import {
  applyDriftMetadataOnly,
  type BoundScope,
  bindMemoryScopes,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  type RecallSettings,
  type SnapshotVisibility,
  validateSourceQuoteMatch,
  type WriteAuthority
} from './write-guard'

const MAX_FILE_PATH_MEMORIES = 3
const FTS_PREFILTER_THRESHOLD = 64

const FILE_LOOKUP_CATEGORY_PRIORITY = {
  feedback: 0,
  project: 1,
  reference: 2,
  user: 3
} satisfies Record<MemoryRecord['category'], number>

export interface MemoryBinding {
  projectId?: string | null
  cwd?: string | null
  sessionId?: string | null
  getSourceEventSeq?: () => number | undefined
  sourceText?: string
  taintLevel?: MemoryTaintLevel
  getTaintLevel?: () => MemoryTaintLevel
  snapshotCommitSeq?: number
}

export interface ContextSnapshotDeps {
  initialize: () => Promise<void>
  readSettings: () => Promise<RecallSettings>
  repository: MemoryRepository
  mutate: (
    scope: BoundScope,
    input: MemoryRememberInput | MemoryForgetInput,
    deleted: boolean,
    authority: WriteAuthority,
    signal?: AbortSignal
  ) => Promise<{ receipt: MemoryReceipt; commitSeq: number }>
}

async function searchMemorySnapshot(
  repository: MemoryRepository,
  query: string,
  limit: number,
  scopes: readonly BoundScope[],
  visibility: SnapshotVisibility,
  cwd: string | null | undefined,
  allowFtsPrefilter: boolean
): Promise<MemorySearchResult> {
  let candidates: MemoryRecord[]
  const activeCount = repository.countActiveInScopes(scopes)
  // FTS indexes only the current head. After an intervening foreign write it can
  // omit still-visible historical content, even when the latest write was ours.
  if (
    allowFtsPrefilter &&
    activeCount > FTS_PREFILTER_THRESHOLD &&
    visibility.pinnedCommitSeq + visibility.ownCommitSeqs.size === repository.currentCommitSeq()
  ) {
    const ftsIds = repository.prefilterSearchCandidateIds(scopes, query)
    candidates =
      ftsIds !== null
        ? repository.queryRecords(scopes, visibility, ftsIds)
        : repository.queryRecords(scopes, visibility)
  } else {
    candidates = repository.queryRecords(scopes, visibility)
  }

  // Verify evidence on candidates so drift penalties apply cleanly without
  // polluting BM25 text with synthetic `[Stale memory: ...]` banners.
  const preRanked = rankSearchRecordsDetailed(candidates, query)
  if (preRanked.abstained || preRanked.records.length === 0) {
    const abstainedResult: MemorySearchResult = {
      records: [],
      truncated: false,
      abstained: true,
      unmatchedTerms: preRanked.unmatchedTerms,
      corpusMissing: preRanked.corpusMissing,
      termFrequencies: preRanked.termFrequencies
    }
    if (Object.keys(preRanked.perRecordMissingTerms).length > 0) {
      abstainedResult.perRecordMissingTerms = preRanked.perRecordMissingTerms
    }
    return abstainedResult
  }

  const verifications = await verifyMemoryEvidence(preRanked.records, cwd)
  const driftEnriched = preRanked.records.map((record) =>
    applyDriftMetadataOnly(record, verifications)
  )
  // Re-rank with verified driftState so fresh/moved outrank changed/unresolved/missing.
  const finalRanked = verifications.size
    ? rankSearchRecordsDetailed(driftEnriched, query)
    : preRanked

  const result: MemorySearchResult = { records: [], truncated: false }
  if (Object.keys(finalRanked.termFrequencies).length > 0) {
    result.termFrequencies = finalRanked.termFrequencies
  }
  // Reserve the longer 'false' flag. An untruncated response must fit too.
  let bytes = Buffer.byteLength(JSON.stringify(result))
  for (const rawRecord of finalRanked.records) {
    if (result.records.length >= limit) {
      result.truncated = true
      break
    }
    const record = applyEvidenceVerification(rawRecord, verifications)
    const size = Buffer.byteLength(JSON.stringify(record)) + (result.records.length ? 1 : 0)
    if (bytes + size > MAX_MEMORY_SEARCH_BYTES) {
      result.truncated = true
      continue
    }
    result.records.push(record)
    bytes += size
  }
  return result
}

export function createMemoryContextSnapshot(
  deps: ContextSnapshotDeps,
  binding: MemoryBinding = {}
): MemoryContext {
  const {
    projectId,
    cwd,
    sessionId,
    sourceText,
    getSourceEventSeq,
    taintLevel,
    getTaintLevel,
    snapshotCommitSeq
  } = binding
  const { user, project, scopes, select } = bindMemoryScopes(projectId)
  const resolveEffectiveTaint = (): MemoryTaintLevel => getTaintLevel?.() ?? taintLevel ?? 'clean'
  const normalizedSessionId = sessionId?.trim() ? sessionId.trim() : undefined
  const validateSourceQuote = (quote: string): string | null =>
    validateSourceQuoteMatch(sourceText, quote)

  let pinnedCommitSeq: number | undefined =
    snapshotCommitSeq !== undefined
      ? snapshotCommitSeq
      : deps.repository.isInitialized
        ? deps.repository.currentCommitSeq()
        : undefined
  const ownCommitSeqs = new Set<number>()

  const resolveVisibility = async (overrideCommitSeq?: number): Promise<SnapshotVisibility> => {
    await deps.initialize()
    if (overrideCommitSeq !== undefined) {
      return { pinnedCommitSeq: overrideCommitSeq, ownCommitSeqs: new Set<number>() }
    }
    if (pinnedCommitSeq === undefined) {
      pinnedCommitSeq = deps.repository.currentCommitSeq()
    }
    return { pinnedCommitSeq, ownCommitSeqs }
  }

  return {
    validateSourceQuote,
    preferences: async (requestText = '', options?: MemoryQueryOptions) => {
      const settings = await deps.readSettings()
      if (!settings.automatic) return ''
      const activeScopes = settings.project ? scopes : [user]
      const visibility = await resolveVisibility(options?.snapshotCommitSeq)
      const taskPhase: MemoryTaskPhase = options?.taskPhase ?? 'planning_or_qa'
      const { output, records: recalledRecords } = await deps.repository.packRecall(
        activeScopes,
        visibility,
        requestText,
        options?.cwd ?? cwd,
        taskPhase,
        settings.topics
      )
      if (!options?.dryRun) {
        deps.repository.recordRecallAudit(
          normalizedSessionId ?? null,
          visibility.pinnedCommitSeq,
          taskPhase,
          output,
          recalledRecords
        )
      }
      return output
    },
    search: async (input, options?: MemoryQueryOptions) => {
      const { query, scope, limit = 10 } = MemorySearchInputSchema.parse(input)
      const targetScopes = scope ? [select(scope)] : scopes
      const visibility = await resolveVisibility(options?.snapshotCommitSeq)
      return searchMemorySnapshot(
        deps.repository,
        query,
        limit,
        targetScopes,
        visibility,
        options?.cwd ?? cwd,
        options?.snapshotCommitSeq === undefined
      )
    },
    remember: async (input, signal) => {
      signal?.throwIfAborted()
      const parsed = MemoryRememberInputSchema.parse(input)
      assertSafeMemoryWrite(parsed)
      const citationError = parsed.sourceQuote && validateSourceQuote(parsed.sourceQuote)
      if (citationError) throw new Error(citationError)
      const effectiveTaint = resolveEffectiveTaint()
      if (effectiveTaint === 'untrusted_context' && parsed.enforcement === 'hard_guardrail') {
        throw new Error(
          'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
        )
      }
      const boundScope = select(parsed.scope)
      // Ensure turn snapshot is pinned before committing our own write so concurrent writes stay isolated.
      const preCapture =
        pinnedCommitSeq === undefined && deps.repository.isInitialized
          ? deps.repository.currentCommitSeq()
          : pinnedCommitSeq
      const { receipt, commitSeq } = await deps.mutate(
        boundScope,
        parsed,
        false,
        {
          actor: 'assistant',
          sessionId: normalizedSessionId,
          sourceEventSeq: normalizedSessionId ? getSourceEventSeq?.() : undefined,
          taintLevel: effectiveTaint,
          cwd
        },
        signal
      )
      if (pinnedCommitSeq === undefined) {
        pinnedCommitSeq = preCapture ?? Math.max(0, commitSeq - 1)
      }
      ownCommitSeqs.add(commitSeq)
      return receipt
    },
    forget: async (input, signal) => {
      signal?.throwIfAborted()
      const parsed = MemoryForgetInputSchema.parse(input)
      const boundScope = select(parsed.scope)
      const preCapture =
        pinnedCommitSeq === undefined && deps.repository.isInitialized
          ? deps.repository.currentCommitSeq()
          : pinnedCommitSeq
      const { receipt, commitSeq } = await deps.mutate(
        boundScope,
        parsed,
        true,
        {
          actor: 'assistant',
          sessionId: normalizedSessionId,
          taintLevel: resolveEffectiveTaint(),
          cwd
        },
        signal
      )
      if (pinnedCommitSeq === undefined) {
        pinnedCommitSeq = preCapture ?? Math.max(0, commitSeq - 1)
      }
      ownCommitSeqs.add(commitSeq)
      return receipt
    },
    forFilePath: async (filePath, options?: MemoryQueryOptions) => {
      if (!project) return []
      const settings = await deps.readSettings()
      if (!settings.automatic || !settings.project || !settings.fileReminders) return []
      const activeCwd = options?.cwd ?? cwd
      const normalizedTarget = await normalizeLookupFilePath(filePath, activeCwd)
      if (!normalizedTarget) return []
      const visibility = await resolveVisibility(options?.snapshotCommitSeq)
      const projectRecords = deps.repository.queryRecords([project], visibility)
      const matching = projectRecords
        .filter((record) =>
          record.evidence?.some(
            (entry) => normalizePosixEvidencePath(entry.filePath) === normalizedTarget
          )
        )
        .sort(
          (left, right) =>
            FILE_LOOKUP_CATEGORY_PRIORITY[left.category] -
              FILE_LOOKUP_CATEGORY_PRIORITY[right.category] ||
            right.updatedAt - left.updatedAt ||
            left.key.localeCompare(right.key, 'en')
        )
        .slice(0, MAX_FILE_PATH_MEMORIES)
      if (!matching.length) return []
      const verifications = await verifyMemoryEvidence(matching, activeCwd)
      return matching.map((record) => applyEvidenceVerification(record, verifications))
    },
    checkRevisions: async (
      revisionDeps: readonly MemoryRevisionDependency[]
    ): Promise<readonly MemoryRevisionCheckResult[]> => {
      if (!revisionDeps.length) return []
      for (const dep of revisionDeps) {
        select(dep.scope)
      }
      await deps.initialize()
      return deps.repository.checkHeadRevisions(revisionDeps, select)
    }
  }
}
