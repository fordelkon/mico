import type {
  ContextMeasurement,
  ContextProjectionAuxiliaryStep,
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/protocol'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import * as React from 'react'
import {
  hasReportedUsageSummary,
  type SelectedStepKey,
  toStepKey
} from './context-projection-shared'
import {
  type CachedDetailEntry,
  createIdleDetail,
  createIdleOverview,
  type DetailState,
  type ExternalStepSelection,
  fetchSessionOverview,
  type OverviewState,
  readFreshLruDetailCache
} from './inspector/projection-cache'
import { useProjectionDetail } from './inspector/use-projection-detail'

type UseContextProjectionsOptions = {
  readonly sessionId: string
  readonly active: boolean
  readonly contextMeasurement?: ContextMeasurement
  readonly isResponding?: boolean
  readonly externalSelection?: ExternalStepSelection | null
}

type UseContextProjectionsResult = {
  readonly report?: SessionDiagnostics
  readonly steps: readonly ContextProjectionStepSummary[]
  readonly auxiliarySteps: readonly ContextProjectionAuxiliaryStep[]
  readonly loading: boolean
  readonly failed: boolean
  readonly selectedStep: ContextProjectionStepSummary | null
  readonly detail: ContextProjectionSnapshot | null | undefined
  readonly detailLoading: boolean
  readonly detailFailed: boolean
  readonly selectStep: (step: ContextProjectionStepSummary) => void
  readonly refresh: (options?: { forceDetailRefresh?: boolean }) => void
  readonly retryDetail: () => void
  readonly resetFollowLatest: () => void
}

function useContextProjections({
  sessionId,
  active,
  contextMeasurement,
  isResponding,
  externalSelection
}: UseContextProjectionsOptions): UseContextProjectionsResult {
  const effectiveActive = active && Boolean(sessionId)
  const [overviewState, setOverviewState] = React.useState<OverviewState>(() =>
    createIdleOverview(sessionId)
  )
  const [selectedState, setSelectedState] = React.useState<{
    readonly sessionId: string
    readonly key: SelectedStepKey | null
  }>(() => ({ sessionId, key: null }))
  const [detailState, setDetailState] = React.useState<DetailState>(() =>
    createIdleDetail(sessionId)
  )
  const [overviewTrigger, setOverviewTrigger] = React.useState<{
    readonly nonce: number
    readonly quiet: boolean
    readonly forceDetailRefresh: boolean
  }>({ nonce: 0, quiet: false, forceDetailRefresh: false })
  const [detailRefreshNonce, setDetailRefreshNonce] = React.useState(0)

  const overviewRequestIdRef = React.useRef(0)
  const detailRequestIdRef = React.useRef(0)
  const detailCacheRef = React.useRef<Map<string, CachedDetailEntry>>(new Map())
  const followLatestRef = React.useRef(true)
  const selectedKeyRef = React.useRef<SelectedStepKey | null>(null)
  const appliedExternalNonceRef = React.useRef<number | null>(null)
  const detailRefreshNonceRef = React.useRef(0)
  const inFlightOverviewRef = React.useRef<{
    readonly key: string
    readonly promise: Promise<SessionContextProjections>
  } | null>(null)
  const inFlightDetailRef = React.useRef<{
    readonly key: string
    readonly promise: Promise<ContextProjectionSnapshot | null>
  } | null>(null)

  const currentOverview =
    overviewState.sessionId === sessionId ? overviewState : createIdleOverview(sessionId)
  const currentSelectedKey = selectedState.sessionId === sessionId ? selectedState.key : null

  const prevSessionIdRef = React.useRef(sessionId)
  // Clear bounded cache and in-flight trackers whenever switching sessions (skip StrictMode initial replay).
  React.useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    detailCacheRef.current.clear()
    inFlightOverviewRef.current = null
    inFlightDetailRef.current = null
    followLatestRef.current = true
    selectedKeyRef.current = null
    appliedExternalNonceRef.current = null
    overviewRequestIdRef.current += 1
    detailRequestIdRef.current += 1
  }, [sessionId])

  // Apply external step selection (e.g. docking the side panel from the Activity popover).
  React.useEffect(() => {
    if (!externalSelection) return
    if (appliedExternalNonceRef.current === externalSelection.nonce) return
    appliedExternalNonceRef.current = externalSelection.nonce
    followLatestRef.current = false
    selectedKeyRef.current = externalSelection.step
    queueMicrotask(() => {
      setSelectedState({ sessionId, key: externalSelection.step })
    })
  }, [externalSelection, sessionId])

  // Trigger quiet live refreshes while active when context measurement updates or a turn completes.
  const prevMeasurementRef = React.useRef(contextMeasurement)
  const prevRespondingRef = React.useRef(isResponding)
  const prevActiveRef = React.useRef(effectiveActive)
  React.useEffect(() => {
    const becameActive = !prevActiveRef.current && effectiveActive
    const measurementChanged = prevMeasurementRef.current !== contextMeasurement
    const finishedResponding = prevRespondingRef.current === true && isResponding === false
    prevActiveRef.current = effectiveActive
    prevMeasurementRef.current = contextMeasurement
    prevRespondingRef.current = isResponding

    if (!effectiveActive || becameActive) return
    if (measurementChanged || finishedResponding) {
      queueMicrotask(() => {
        setOverviewTrigger((prev) => ({
          nonce: prev.nonce + 1,
          quiet: true,
          forceDetailRefresh: finishedResponding
        }))
      })
    }
  }, [effectiveActive, contextMeasurement, isResponding])

  // Fetch session overview whenever active or explicitly refreshed, with StrictMode in-flight dedup.
  React.useEffect(() => {
    if (!effectiveActive) return
    let cancelled = false
    const reqId = ++overviewRequestIdRef.current
    const dedupKey = `${sessionId}:${overviewTrigger.nonce}`

    let requestPromise: Promise<SessionContextProjections>
    if (inFlightOverviewRef.current?.key === dedupKey) {
      requestPromise = inFlightOverviewRef.current.promise
    } else {
      requestPromise = fetchSessionOverview(sessionId)
      inFlightOverviewRef.current = { key: dedupKey, promise: requestPromise }
      void requestPromise.finally(() => {
        if (inFlightOverviewRef.current?.promise === requestPromise) {
          inFlightOverviewRef.current = null
        }
      })
    }

    if (!overviewTrigger.quiet) {
      queueMicrotask(() => {
        if (cancelled || reqId !== overviewRequestIdRef.current) return
        setOverviewState((prev) => ({
          sessionId,
          status: 'loading',
          report: prev.sessionId === sessionId ? prev.report : undefined,
          steps: prev.sessionId === sessionId ? prev.steps : [],
          auxiliarySteps: prev.sessionId === sessionId ? prev.auxiliarySteps : []
        }))
      })
    }

    void requestPromise.then(
      (next) => {
        if (cancelled || reqId !== overviewRequestIdRef.current) return
        if (overviewTrigger.forceDetailRefresh) {
          detailCacheRef.current.clear()
        }
        setOverviewState({
          sessionId,
          status: 'loaded',
          report: next.diagnostics,
          steps: next.steps,
          auxiliarySteps: next.auxiliarySteps ?? []
        })

        if (next.steps.length === 0) {
          detailRequestIdRef.current += 1
          selectedKeyRef.current = null
          setSelectedState({ sessionId, key: null })
          setDetailState(createIdleDetail(sessionId))
          return
        }

        const existingKey = selectedKeyRef.current
        const matching = existingKey
          ? next.steps.find(
              (item) => item.runId === existingKey.runId && item.stepIndex === existingKey.stepIndex
            )
          : undefined
        const target = followLatestRef.current || !matching ? next.steps[0] : matching
        const nextKey: SelectedStepKey = { runId: target.runId, stepIndex: target.stepIndex }
        selectedKeyRef.current = nextKey
        setSelectedState({ sessionId, key: nextKey })

        if (overviewTrigger.forceDetailRefresh) {
          detailRefreshNonceRef.current += 1
          setDetailRefreshNonce(detailRefreshNonceRef.current)
        }
      },
      () => {
        if (cancelled || reqId !== overviewRequestIdRef.current) return
        setOverviewState((prev) => ({
          sessionId,
          status: 'failed',
          report: prev.sessionId === sessionId ? prev.report : undefined,
          steps: prev.sessionId === sessionId ? prev.steps : [],
          auxiliarySteps: prev.sessionId === sessionId ? prev.auxiliarySteps : []
        }))
      }
    )

    return () => {
      cancelled = true
    }
  }, [effectiveActive, sessionId, overviewTrigger])

  const selectedStep = React.useMemo(() => {
    if (currentOverview.steps.length === 0) return null
    if (!currentSelectedKey) return currentOverview.steps[0] ?? null
    return (
      currentOverview.steps.find(
        (item) =>
          item.runId === currentSelectedKey.runId && item.stepIndex === currentSelectedKey.stepIndex
      ) ??
      currentOverview.steps[0] ??
      null
    )
  }, [currentOverview.steps, currentSelectedKey])

  const { selectedStepKeyString, detailSnapshot, detailLoading, detailFailed } =
    useProjectionDetail({
      sessionId,
      effectiveActive,
      selectedStep,
      detailRefreshNonce,
      detailCacheRef,
      detailRequestIdRef,
      inFlightDetailRef,
      detailState,
      setDetailState
    })

  const selectStep = React.useCallback(
    (step: ContextProjectionStepSummary): void => {
      const latest = currentOverview.steps[0]
      followLatestRef.current =
        latest !== undefined && latest.runId === step.runId && latest.stepIndex === step.stepIndex
      const nextKey: SelectedStepKey = { runId: step.runId, stepIndex: step.stepIndex }
      selectedKeyRef.current = nextKey
      setSelectedState({ sessionId, key: nextKey })

      // Synchronously hydrate from warm LRU cache inside the event handler for instant step scrubbing.
      const stepKey = toStepKey(nextKey)
      if (!step.hasDetail) {
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot: null,
          resolvedNonce: detailRefreshNonceRef.current
        })
        return
      }
      const cacheKey = `${sessionId}:${stepKey}`
      const cached = readFreshLruDetailCache(
        detailCacheRef.current,
        cacheKey,
        step.runStatus,
        hasReportedUsageSummary(step)
      )
      if (cached) {
        setDetailState({
          sessionId,
          key: stepKey,
          status: 'loaded',
          snapshot: cached.snapshot,
          resolvedNonce: detailRefreshNonceRef.current
        })
      }
    },
    [currentOverview.steps, sessionId]
  )

  const refresh = React.useCallback((options?: { forceDetailRefresh?: boolean }): void => {
    const force = options?.forceDetailRefresh ?? true
    if (force) {
      detailCacheRef.current.clear()
    }
    setOverviewTrigger((prev) => ({
      nonce: prev.nonce + 1,
      quiet: false,
      forceDetailRefresh: force
    }))
  }, [])

  const retryDetail = React.useCallback((): void => {
    if (selectedStepKeyString) {
      detailCacheRef.current.delete(`${sessionId}:${selectedStepKeyString}`)
    }
    detailRefreshNonceRef.current += 1
    setDetailRefreshNonce(detailRefreshNonceRef.current)
  }, [sessionId, selectedStepKeyString])

  const resetFollowLatest = React.useCallback((): void => {
    followLatestRef.current = true
  }, [])

  const overviewLoading =
    currentOverview.status === 'loading' || (effectiveActive && currentOverview.status === 'idle')
  const overviewFailed = currentOverview.status === 'failed'

  return {
    report: currentOverview.report,
    steps: currentOverview.steps,
    auxiliarySteps: currentOverview.auxiliarySteps,
    loading: overviewLoading,
    failed: overviewFailed,
    selectedStep,
    detail: detailSnapshot,
    detailLoading,
    detailFailed,
    selectStep,
    refresh,
    retryDetail,
    resetFollowLatest
  }
}

export type { ExternalStepSelection, UseContextProjectionsOptions, UseContextProjectionsResult }
export { useContextProjections }
