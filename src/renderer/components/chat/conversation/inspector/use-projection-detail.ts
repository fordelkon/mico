import type { ContextProjectionSnapshot, ContextProjectionStepSummary } from '@mico/protocol'
import { getDesktopApi } from '@renderer/api'
import * as React from 'react'
import {
  hasReportedUsageSummary,
  hasSnapshotReportedUsage,
  toStepKey
} from '../context-projection-shared'
import {
  type CachedDetailEntry,
  createIdleDetail,
  type DetailState,
  readFreshLruDetailCache,
  writeLruDetailCache
} from './projection-cache'

interface UseProjectionDetailOptions {
  readonly sessionId: string
  readonly effectiveActive: boolean
  readonly selectedStep: ContextProjectionStepSummary | null
  readonly detailRefreshNonce: number
  readonly detailCacheRef: React.RefObject<Map<string, CachedDetailEntry>>
  readonly detailRequestIdRef: React.RefObject<number>
  readonly inFlightDetailRef: React.RefObject<{
    readonly key: string
    readonly promise: Promise<ContextProjectionSnapshot | null>
  } | null>
  readonly detailState: DetailState
  readonly setDetailState: React.Dispatch<React.SetStateAction<DetailState>>
}

function useProjectionDetail({
  sessionId,
  effectiveActive,
  selectedStep,
  detailRefreshNonce,
  detailCacheRef,
  detailRequestIdRef,
  inFlightDetailRef,
  detailState,
  setDetailState
}: UseProjectionDetailOptions) {
  const selectedRunId = selectedStep?.runId ?? null
  const selectedStepIndex = selectedStep?.stepIndex ?? null
  const selectedHasDetail = selectedStep?.hasDetail ?? false
  const selectedRunStatus = selectedStep?.runStatus ?? null
  const selectedHasReportedUsage = selectedStep ? hasReportedUsageSummary(selectedStep) : false
  const selectedStepKeyString =
    selectedRunId !== null && selectedStepIndex !== null
      ? toStepKey({ runId: selectedRunId, stepIndex: selectedStepIndex })
      : null

  // Fetch step projection detail in useEffect with LRU + staleness bypass + StrictMode dedup.
  React.useEffect(() => {
    if (
      !effectiveActive ||
      selectedRunId === null ||
      selectedStepIndex === null ||
      !selectedStepKeyString
    ) {
      return
    }
    let cancelled = false
    const reqId = ++detailRequestIdRef.current
    const stepKey = selectedStepKeyString
    const cacheKey = `${sessionId}:${stepKey}`

    if (!selectedHasDetail) {
      queueMicrotask(() => {
        if (cancelled || reqId !== detailRequestIdRef.current) return
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot: null,
          resolvedNonce: detailRefreshNonce
        })
      })
      return () => {
        cancelled = true
      }
    }

    const cached =
      selectedRunStatus !== null
        ? readFreshLruDetailCache(
            detailCacheRef.current,
            cacheKey,
            selectedRunStatus,
            selectedHasReportedUsage
          )
        : undefined
    if (cached) {
      queueMicrotask(() => {
        if (cancelled || reqId !== detailRequestIdRef.current) return
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot: cached.snapshot,
          resolvedNonce: detailRefreshNonce
        })
      })
      return () => {
        cancelled = true
      }
    }

    const api = getDesktopApi()?.sessions
    if (!api?.contextProjectionDetail) {
      queueMicrotask(() => {
        if (cancelled || reqId !== detailRequestIdRef.current) return
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot: null,
          resolvedNonce: detailRefreshNonce
        })
      })
      return () => {
        cancelled = true
      }
    }

    const dedupKey = `${cacheKey}:${detailRefreshNonce}:${selectedRunStatus ?? ''}:${selectedHasReportedUsage ? '1' : '0'}`
    let requestPromise: Promise<ContextProjectionSnapshot | null>
    if (inFlightDetailRef.current?.key === dedupKey) {
      requestPromise = inFlightDetailRef.current.promise
    } else {
      requestPromise = api.contextProjectionDetail({
        sessionId,
        runId: selectedRunId,
        stepIndex: selectedStepIndex
      })
      inFlightDetailRef.current = { key: dedupKey, promise: requestPromise }
      void requestPromise.finally(() => {
        if (inFlightDetailRef.current?.promise === requestPromise) {
          inFlightDetailRef.current = null
        }
      })
    }

    void requestPromise.then(
      (snapshot) => {
        if (cancelled || reqId !== detailRequestIdRef.current) return
        writeLruDetailCache(detailCacheRef.current, cacheKey, {
          snapshot,
          cachedWhenRunning: selectedRunStatus === 'running',
          cachedHadReportedUsage: hasSnapshotReportedUsage(snapshot?.reportedUsage)
        })
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot,
          resolvedNonce: detailRefreshNonce
        })
      },
      () => {
        if (cancelled || reqId !== detailRequestIdRef.current) return
        setDetailState((prev) => ({
          sessionId,
          key: stepKey,
          status: 'failed',
          snapshot:
            prev.sessionId === sessionId && prev.key === stepKey ? prev.snapshot : undefined,
          resolvedNonce: detailRefreshNonce
        }))
      }
    )

    return () => {
      cancelled = true
    }
  }, [
    effectiveActive,
    sessionId,
    selectedRunId,
    selectedStepIndex,
    selectedStepKeyString,
    selectedHasDetail,
    selectedRunStatus,
    selectedHasReportedUsage,
    detailRefreshNonce,
    detailCacheRef,
    detailRequestIdRef,
    inFlightDetailRef,
    setDetailState
  ])

  const currentDetail =
    detailState.sessionId === sessionId ? detailState : createIdleDetail(sessionId)
  const detailMatchesSelected =
    selectedStepKeyString !== null &&
    currentDetail.key === selectedStepKeyString &&
    currentDetail.resolvedNonce === detailRefreshNonce
  const detailLoading =
    effectiveActive &&
    selectedStep !== null &&
    selectedStep.hasDetail &&
    (!detailMatchesSelected || currentDetail.status === 'idle')
  const detailFailed = detailMatchesSelected && currentDetail.status === 'failed'
  const detailSnapshot =
    selectedStep !== null && !selectedStep.hasDetail
      ? null
      : selectedStepKeyString !== null && currentDetail.key === selectedStepKeyString
        ? currentDetail.snapshot
        : undefined

  return {
    selectedStepKeyString,
    detailSnapshot,
    detailLoading,
    detailFailed
  }
}

export { useProjectionDetail }
