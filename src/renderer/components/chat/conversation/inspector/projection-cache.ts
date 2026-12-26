import type {
  ContextProjectionAuxiliaryStep,
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/protocol'
import { getDesktopApi } from '@renderer/api'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { SelectedStepKey } from '../context-projection-shared'

const MAX_DETAIL_CACHE_ENTRIES = 12

type CachedDetailEntry = {
  readonly snapshot: ContextProjectionSnapshot | null
  readonly cachedWhenRunning: boolean
  readonly cachedHadReportedUsage: boolean
}

type OverviewState = {
  readonly sessionId: string
  readonly status: 'idle' | 'loading' | 'loaded' | 'failed'
  readonly report?: SessionDiagnostics
  readonly steps: readonly ContextProjectionStepSummary[]
  readonly auxiliarySteps: readonly ContextProjectionAuxiliaryStep[]
}

type DetailState = {
  readonly sessionId: string
  readonly key: string | null
  readonly status: 'idle' | 'loaded' | 'failed'
  readonly snapshot: ContextProjectionSnapshot | null | undefined
  readonly resolvedNonce: number
}

type ExternalStepSelection = {
  readonly step: SelectedStepKey
  readonly nonce: number
}

function createIdleOverview(sessionId: string): OverviewState {
  return {
    sessionId,
    status: 'idle',
    report: undefined,
    steps: [],
    auxiliarySteps: []
  }
}

function createIdleDetail(sessionId: string): DetailState {
  return {
    sessionId,
    key: null,
    status: 'idle',
    snapshot: undefined,
    resolvedNonce: 0
  }
}

async function fetchSessionOverview(sessionId: string): Promise<SessionContextProjections> {
  const api = getDesktopApi()?.sessions
  if (!api) {
    throw new Error('Session API is unavailable.')
  }
  if (api.contextProjections) {
    return api.contextProjections(sessionId)
  }
  const diagnostics = await api.diagnostics(sessionId)
  return { sessionId, diagnostics, steps: [], auxiliarySteps: [] }
}

function writeLruDetailCache(
  cache: Map<string, CachedDetailEntry>,
  cacheKey: string,
  entry: CachedDetailEntry
): void {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey)
  }
  cache.set(cacheKey, entry)
  while (cache.size > MAX_DETAIL_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

function readFreshLruDetailCache(
  cache: Map<string, CachedDetailEntry>,
  cacheKey: string,
  stepRunStatus: ContextProjectionStepSummary['runStatus'],
  stepHasReportedUsage: boolean
): CachedDetailEntry | undefined {
  const entry = cache.get(cacheKey)
  if (!entry) return undefined

  const missingSettledUsage =
    entry.snapshot !== null && !entry.cachedHadReportedUsage && stepHasReportedUsage
  const settledFromRunning = entry.cachedWhenRunning && stepRunStatus !== 'running'
  if (missingSettledUsage || settledFromRunning) {
    cache.delete(cacheKey)
    return undefined
  }

  // Promote on read to preserve LRU recency ordering.
  cache.delete(cacheKey)
  cache.set(cacheKey, entry)
  return entry
}

export {
  type CachedDetailEntry,
  createIdleDetail,
  createIdleOverview,
  type DetailState,
  type ExternalStepSelection,
  fetchSessionOverview,
  type OverviewState,
  readFreshLruDetailCache,
  writeLruDetailCache
}
