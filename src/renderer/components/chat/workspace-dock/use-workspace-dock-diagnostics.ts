import { getDesktopApi } from '@renderer/api'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import * as React from 'react'
import { fetchSessionDiagnostics, type WorkspaceDockTab } from './workspace-dock-helpers'

interface ScopedDiagnostics {
  readonly sessionId: string
  readonly report: SessionDiagnostics | null
}

interface InFlightDiagnosticsRequest {
  readonly key: string
  readonly promise: Promise<SessionDiagnostics | null>
}

interface UseWorkspaceDockDiagnosticsOptions {
  readonly sessionId: string
  readonly messageCount: number
  readonly isResponding: boolean
  readonly open: boolean
  readonly resolvedActiveTab: WorkspaceDockTab
}

function useWorkspaceDockDiagnostics({
  sessionId,
  messageCount,
  isResponding,
  open,
  resolvedActiveTab
}: UseWorkspaceDockDiagnosticsOptions) {
  const [diagnosticsState, setDiagnosticsState] = React.useState<ScopedDiagnostics>(() => ({
    sessionId,
    report: null
  }))
  const [diagnosticsRefreshNonce, setDiagnosticsRefreshNonce] = React.useState(0)

  const diagnosticsRequestIdRef = React.useRef(0)
  const inFlightDiagnosticsRef = React.useRef<InFlightDiagnosticsRequest | null>(null)
  const prevDiagSessionIdRef = React.useRef(sessionId)
  const prevDiagMessageCountRef = React.useRef(messageCount)
  const prevDiagRespondingRef = React.useRef(isResponding)

  // Quietly trigger diagnostics refresh when messages arrive or a turn completes while Plan is visible.
  React.useEffect(() => {
    const sessionChanged = prevDiagSessionIdRef.current !== sessionId
    const messageCountChanged = prevDiagMessageCountRef.current !== messageCount
    const finishedResponding = prevDiagRespondingRef.current === true && isResponding === false
    prevDiagSessionIdRef.current = sessionId
    prevDiagMessageCountRef.current = messageCount
    prevDiagRespondingRef.current = isResponding

    if (sessionChanged) return
    if (open && resolvedActiveTab === 'plan' && (messageCountChanged || finishedResponding)) {
      queueMicrotask(() => {
        setDiagnosticsRefreshNonce((prev) => prev + 1)
      })
    }
  }, [isResponding, messageCount, open, resolvedActiveTab, sessionId])

  // Decouple sessionDiagnostics from ContextTab so PlanTab receives live run checks directly.
  React.useEffect(() => {
    if (!open || resolvedActiveTab !== 'plan') return
    const sessionsApi = getDesktopApi()?.sessions
    if (!sessionsApi?.diagnostics && !sessionsApi?.contextProjections) return

    let cancelled = false
    const reqId = ++diagnosticsRequestIdRef.current
    const dedupKey = `${sessionId}:${diagnosticsRefreshNonce}`

    let requestPromise: Promise<SessionDiagnostics | null>
    if (inFlightDiagnosticsRef.current?.key === dedupKey) {
      requestPromise = inFlightDiagnosticsRef.current.promise
    } else {
      requestPromise = fetchSessionDiagnostics(sessionId)
      inFlightDiagnosticsRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightDiagnosticsRef.current?.promise === requestPromise) {
          inFlightDiagnosticsRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (report) => {
        if (cancelled || reqId !== diagnosticsRequestIdRef.current || !report) return
        setDiagnosticsState({ sessionId, report })
      },
      () => {
        // Keep PlanTab calm if diagnostics are unavailable.
      }
    )

    return () => {
      cancelled = true
    }
  }, [diagnosticsRefreshNonce, open, resolvedActiveTab, sessionId])

  const handleDiagnosticsChange = React.useCallback(
    (report: SessionDiagnostics | undefined): void => {
      setDiagnosticsState({ sessionId, report: report ?? null })
    },
    [sessionId]
  )

  const sessionDiagnostics =
    diagnosticsState.sessionId === sessionId ? diagnosticsState.report : null

  const refreshDiagnostics = React.useCallback(() => {
    setDiagnosticsRefreshNonce((prev) => prev + 1)
  }, [])
  return { sessionDiagnostics, handleDiagnosticsChange, refreshDiagnostics }
}

export { useWorkspaceDockDiagnostics }
