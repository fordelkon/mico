import { getDesktopApi } from '@renderer/api'
import {
  refreshProjectTerminals,
  removeTerminalSession,
  subscribeTerminalEvents,
  upsertTerminalSession,
  useProjectTerminalSessions
} from '@renderer/stores'
import type { TerminalAttachResponse } from '@shared/ipc/schemas/terminal'
import * as React from 'react'
import { useXtermRuntimes } from './use-xterm-runtimes'

interface ScopedTerminalLoadState {
  readonly projectId: string | null
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly activeSessionId: string | null
  readonly closedAll: boolean
  readonly error: string | null
}

interface ScopedActionError {
  readonly projectId: string | null
  readonly message: string
}

interface InFlightCreateRequest {
  readonly projectId: string
  readonly promise: Promise<TerminalAttachResponse>
}

const IDLE_LOAD_STATE: ScopedTerminalLoadState = {
  projectId: null,
  status: 'idle',
  activeSessionId: null,
  closedAll: false,
  error: null
}

function readErrorMessage(error: Error | null | undefined, fallback: string): string {
  const trimmed = error?.message.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

interface UseTerminalSessionsOptions {
  readonly projectId: string | null
  readonly active: boolean
  readonly onRunningCountChange?: (count: number) => void
  readonly viewportHostRef: React.RefObject<HTMLDivElement | null>
}

function useTerminalSessions({
  projectId,
  active,
  onRunningCountChange,
  viewportHostRef
}: UseTerminalSessionsOptions) {
  const sessions = useProjectTerminalSessions(projectId)
  const [loadState, setLoadState] = React.useState<ScopedTerminalLoadState>(IDLE_LOAD_STATE)
  const [manualCreating, setManualCreating] = React.useState(false)
  const [restartingSessionId, setRestartingSessionId] = React.useState<string | null>(null)
  const [actionErrorState, setActionErrorState] = React.useState<ScopedActionError | null>(null)
  const [reloadNonce, setReloadNonce] = React.useState(0)

  const inFlightCreateRef = React.useRef<InFlightCreateRequest | null>(null)
  const inFlightAttachRef = React.useRef<Map<string, Promise<TerminalAttachResponse>>>(new Map())
  const listRequestIdRef = React.useRef(0)

  const isCurrentProject = loadState.projectId === projectId
  const listStatus = !projectId ? 'idle' : isCurrentProject ? loadState.status : 'loading'
  const activeSessionId = isCurrentProject ? loadState.activeSessionId : null
  const activeSession = React.useMemo(
    () => sessions.find((item) => item.id === activeSessionId) ?? sessions[0] ?? null,
    [activeSessionId, sessions]
  )
  const resolvedActiveSessionId = activeSession?.id ?? null
  const closedAll = isCurrentProject ? loadState.closedAll : false
  const loadError = isCurrentProject ? loadState.error : null
  const actionError =
    actionErrorState && actionErrorState.projectId === projectId ? actionErrorState.message : null
  const combinedError = loadError ?? actionError

  const isAutoCreating = Boolean(
    active &&
      projectId &&
      listStatus === 'ready' &&
      sessions.length === 0 &&
      !closedAll &&
      !manualCreating &&
      !combinedError &&
      Boolean(getDesktopApi()?.terminal?.create)
  )

  const {
    getOrCreateRuntime,
    deleteRuntime,
    writeToRuntime,
    resetRuntime,
    fitAndResizeRuntime,
    estimateInitialDimensions,
    handleMountRuntime,
    handleClearActiveSession
  } = useXtermRuntimes({
    active,
    resolvedActiveSessionId,
    viewportHostRef
  })

  // Share the single multiplexed terminal.onEvent subscription from terminal-store.
  React.useEffect(() => {
    return subscribeTerminalEvents((event) => {
      if (event.type === 'data') {
        writeToRuntime(event.sessionId, event.data)
        return
      }
      const exitNotice = `\r\n\x1b[90mTerminal process exited${event.exitCode !== null ? ` (code ${event.exitCode})` : ''}.\x1b[0m\r\n`
      writeToRuntime(event.sessionId, exitNotice)
    })
  }, [writeToRuntime])

  // Load workspace terminal sessions whenever the bound project changes or the user retries.
  React.useEffect(() => {
    if (!projectId) return
    if (!getDesktopApi()?.terminal?.list) return

    const requestId = listRequestIdRef.current + 1
    listRequestIdRef.current = requestId
    let cancelled = false

    void refreshProjectTerminals(projectId).then(
      (fetchedSessions) => {
        if (cancelled || listRequestIdRef.current !== requestId) return
        setLoadState((current) => {
          const retainedActiveId =
            current.projectId === projectId &&
            current.activeSessionId &&
            fetchedSessions.some((item) => item.id === current.activeSessionId)
              ? current.activeSessionId
              : (fetchedSessions[0]?.id ?? null)
          return {
            projectId,
            status: 'ready',
            activeSessionId: retainedActiveId,
            closedAll:
              fetchedSessions.length > 0
                ? false
                : current.projectId === projectId
                  ? current.closedAll
                  : false,
            error: null
          }
        })
      },
      (error) => {
        if (cancelled || listRequestIdRef.current !== requestId) return
        setLoadState({
          projectId,
          status: 'error',
          activeSessionId: null,
          closedAll: false,
          error: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not load workspace terminals.'
          )
        })
      }
    )

    return () => {
      cancelled = true
    }
  }, [projectId, reloadNonce])

  // Auto-create the first workspace terminal on initial visit when none exist yet.
  React.useEffect(() => {
    if (!isAutoCreating || !projectId) return
    const createApi = getDesktopApi()?.terminal?.create
    if (!createApi) return

    let cancelled = false
    let requestPromise: Promise<TerminalAttachResponse>
    if (inFlightCreateRef.current?.projectId === projectId) {
      requestPromise = inFlightCreateRef.current.promise
    } else {
      const { cols, rows } = estimateInitialDimensions()
      requestPromise = createApi({ projectId, cols, rows })
      inFlightCreateRef.current = { projectId, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightCreateRef.current?.promise === requestPromise) {
          inFlightCreateRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (response) => {
        if (cancelled) return
        const runtime = getOrCreateRuntime(response.session.id)
        runtime.attached = true
        if (response.scrollback.length > 0) {
          resetRuntime(response.session.id, response.scrollback)
        }
        upsertTerminalSession(response.session)
        setActionErrorState(null)
        setLoadState((current) => {
          if (current.projectId !== projectId) return current
          return {
            ...current,
            status: 'ready',
            activeSessionId: response.session.id,
            closedAll: false,
            error: null
          }
        })
      },
      (error) => {
        if (cancelled) return
        setActionErrorState({
          projectId,
          message: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not start a workspace terminal.'
          )
        })
      }
    )

    return () => {
      cancelled = true
    }
  }, [estimateInitialDimensions, getOrCreateRuntime, isAutoCreating, projectId, resetRuntime])

  // Attach and replay buffered scrollback once per existing session when selected.
  React.useEffect(() => {
    if (!active || !projectId || !resolvedActiveSessionId) return
    const runtime = getOrCreateRuntime(resolvedActiveSessionId)
    if (runtime.attached) return

    const attachApi = getDesktopApi()?.terminal?.attach
    if (!attachApi) {
      runtime.attached = true
      return
    }

    let cancelled = false
    let requestPromise = inFlightAttachRef.current.get(resolvedActiveSessionId)
    if (!requestPromise) {
      requestPromise = attachApi(resolvedActiveSessionId)
      inFlightAttachRef.current.set(resolvedActiveSessionId, requestPromise)
      const clearInFlight = (): void => {
        if (inFlightAttachRef.current.get(resolvedActiveSessionId) === requestPromise) {
          inFlightAttachRef.current.delete(resolvedActiveSessionId)
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (response) => {
        if (cancelled) return
        const targetRuntime = getOrCreateRuntime(response.session.id)
        targetRuntime.attached = true
        if (response.scrollback.length > 0) {
          resetRuntime(response.session.id, response.scrollback)
        }
        upsertTerminalSession(response.session)
      },
      () => {
        // Keep the session list calm if attach races with process teardown.
      }
    )

    return () => {
      cancelled = true
    }
  }, [active, getOrCreateRuntime, projectId, resetRuntime, resolvedActiveSessionId])

  // Report live connected session count to optional parent callback.
  const runningCount = React.useMemo(
    () => (projectId ? sessions.filter((item) => item.status === 'connected').length : 0),
    [projectId, sessions]
  )

  React.useEffect(() => {
    if (!projectId) {
      onRunningCountChange?.(0)
      return
    }
    if (listStatus === 'ready') {
      onRunningCountChange?.(runningCount)
    }
  }, [listStatus, onRunningCountChange, projectId, runningCount])

  const handleCreateSession = React.useCallback(async (): Promise<void> => {
    if (!projectId || manualCreating) return
    const createApi = getDesktopApi()?.terminal?.create
    if (!createApi) return

    setManualCreating(true)
    setActionErrorState(null)

    try {
      const { cols, rows } = estimateInitialDimensions()
      const response = await createApi({ projectId, cols, rows })
      const runtime = getOrCreateRuntime(response.session.id)
      runtime.attached = true
      if (response.scrollback.length > 0) {
        resetRuntime(response.session.id, response.scrollback)
      }
      upsertTerminalSession(response.session)
      setLoadState({
        projectId,
        status: 'ready',
        activeSessionId: response.session.id,
        closedAll: false,
        error: null
      })
    } catch (error) {
      setActionErrorState({
        projectId,
        message: readErrorMessage(
          error instanceof Error ? error : null,
          'Could not start a workspace terminal.'
        )
      })
    } finally {
      setManualCreating(false)
    }
  }, [estimateInitialDimensions, getOrCreateRuntime, manualCreating, projectId, resetRuntime])

  const handleSelectSession = React.useCallback(
    (sessionId: string): void => {
      if (!projectId) return
      setLoadState((current) =>
        current.projectId === projectId ? { ...current, activeSessionId: sessionId } : current
      )
    },
    [projectId]
  )

  const handleKillSession = React.useCallback(
    async (sessionId: string): Promise<void> => {
      if (!projectId) return
      const killApi = getDesktopApi()?.terminal?.kill
      setActionErrorState(null)
      try {
        if (killApi) {
          await killApi(sessionId)
        }
      } catch (error) {
        setActionErrorState({
          projectId,
          message: readErrorMessage(
            error instanceof Error ? error : null,
            'Could not close this terminal session.'
          )
        })
        return
      }

      deleteRuntime(sessionId)
      const removedIndex = sessions.findIndex((item) => item.id === sessionId)
      const remaining = sessions.filter((item) => item.id !== sessionId)
      setLoadState((current) => {
        if (current.projectId !== projectId) return current
        let nextActiveId = current.activeSessionId
        if (current.activeSessionId === sessionId) {
          const fallbackIndex = Math.max(0, Math.min(removedIndex, remaining.length - 1))
          nextActiveId = remaining[fallbackIndex]?.id ?? null
        }
        return {
          ...current,
          activeSessionId: nextActiveId,
          closedAll: remaining.length === 0
        }
      })
      removeTerminalSession(sessionId)
    },
    [deleteRuntime, projectId, sessions]
  )

  const handleRestartActiveSession = React.useCallback(async (): Promise<void> => {
    if (!projectId || !resolvedActiveSessionId || restartingSessionId) return
    const restartApi = getDesktopApi()?.terminal?.restart
    if (!restartApi) return

    const targetId = resolvedActiveSessionId
    setRestartingSessionId(targetId)
    setActionErrorState(null)

    try {
      const response = await restartApi(targetId)
      const runtime = getOrCreateRuntime(response.session.id)
      runtime.attached = true
      resetRuntime(response.session.id, response.scrollback)
      upsertTerminalSession(response.session)
      fitAndResizeRuntime(runtime)
      try {
        runtime.term?.focus()
      } catch {
        // Ignore focus errors in headless environments.
      }
    } catch (error) {
      setActionErrorState({
        projectId,
        message: readErrorMessage(
          error instanceof Error ? error : null,
          'Could not restart this terminal session.'
        )
      })
    } finally {
      setRestartingSessionId((current) => (current === targetId ? null : current))
    }
  }, [
    fitAndResizeRuntime,
    getOrCreateRuntime,
    projectId,
    resetRuntime,
    resolvedActiveSessionId,
    restartingSessionId
  ])

  const handleRetry = React.useCallback((): void => {
    setActionErrorState(null)
    if (loadError) {
      if (projectId) {
        setLoadState((current) =>
          current.projectId === projectId ? { ...current, closedAll: false } : current
        )
      }
      setReloadNonce((nonce) => nonce + 1)
      return
    }
    void handleCreateSession()
  }, [handleCreateSession, loadError, projectId])

  return {
    sessions,
    listStatus,
    activeSession,
    resolvedActiveSessionId,
    manualCreating,
    isAutoCreating,
    restartingSessionId,
    combinedError,
    handleMountRuntime,
    handleClearActiveSession,
    handleCreateSession,
    handleSelectSession,
    handleKillSession,
    handleRestartActiveSession,
    handleRetry
  }
}

export { useTerminalSessions }
