import { desktopApi, getDesktopApi } from '@renderer/api'
import type {
  WorkspaceFilePreview,
  WorkspaceFileTree
} from '@shared/ipc/schemas/workspace-inspector'
import * as React from 'react'
import type { ChatFileTouchKind } from './chat-file-activity'

type FilesFilterMode = 'all' | 'touched'

type TreeState =
  | { readonly projectId: string | null; readonly status: 'idle' }
  | { readonly projectId: string; readonly status: 'loading' }
  | {
      readonly projectId: string
      readonly status: 'ready'
      readonly data: WorkspaceFileTree
      readonly isRefreshing: boolean
    }
  | { readonly projectId: string; readonly status: 'error'; readonly message: string }

type PreviewState =
  | { readonly key: null; readonly status: 'idle' }
  | { readonly key: string; readonly status: 'loading' }
  | {
      readonly key: string
      readonly status: 'ready'
      readonly data: WorkspaceFilePreview
      readonly isRefreshing: boolean
    }
  | { readonly key: string; readonly status: 'error'; readonly message: string }

type InFlightTreeRequest = {
  readonly key: string
  readonly promise: Promise<WorkspaceFileTree>
}

type InFlightPreviewRequest = {
  readonly key: string
  readonly promise: Promise<WorkspaceFilePreview>
}

const IDLE_TREE_STATE: TreeState = { projectId: null, status: 'idle' }
const IDLE_PREVIEW_STATE: PreviewState = { key: null, status: 'idle' }

type UseFilesDataOptions = {
  readonly projectId: string | null
  readonly normalizedSelectedPath: string | null
  readonly normalizedTouchedMap: ReadonlyMap<string, ChatFileTouchKind>
  readonly trimmedQuery: string
  readonly filterMode: FilesFilterMode
  readonly isFlatListMode: boolean
  readonly isResponding: boolean
}

function useFilesData({
  projectId,
  normalizedSelectedPath,
  normalizedTouchedMap,
  trimmedQuery,
  filterMode,
  isFlatListMode,
  isResponding
}: UseFilesDataOptions) {
  const [refreshNonce, setRefreshNonce] = React.useState(0)
  const [previewRetryNonce, setPreviewRetryNonce] = React.useState(0)
  const [treeState, setTreeState] = React.useState<TreeState>(IDLE_TREE_STATE)
  const [searchResult, setSearchResult] = React.useState<{
    key: string
    data?: WorkspaceFileTree
    error?: string
  } | null>(null)
  const [previewState, setPreviewState] = React.useState<PreviewState>(IDLE_PREVIEW_STATE)

  const treeRequestIdRef = React.useRef(0)
  const previewRequestIdRef = React.useRef(0)
  const inFlightTreeRef = React.useRef<InFlightTreeRequest | null>(null)
  const inFlightPreviewRef = React.useRef<InFlightPreviewRequest | null>(null)
  const prevRespondingRef = React.useRef(isResponding)
  const isMountedRef = React.useRef(true)

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    const wasResponding = prevRespondingRef.current
    prevRespondingRef.current = isResponding
    if (wasResponding && !isResponding && projectId) {
      queueMicrotask(() => setRefreshNonce((prev) => prev + 1))
    }
  }, [isResponding, projectId])

  const baseTree = React.useMemo(
    (): TreeState => (projectId && treeState.projectId === projectId ? treeState : IDLE_TREE_STATE),
    [projectId, treeState]
  )

  const searchKey =
    projectId && baseTree.status === 'ready' && baseTree.data.truncated && isFlatListMode
      ? JSON.stringify([
          projectId,
          refreshNonce,
          trimmedQuery,
          filterMode,
          filterMode === 'touched' ? [...normalizedTouchedMap.keys()] : []
        ])
      : null

  // The search key already includes the relevant paths. Text-only stream updates
  // replace the activity map without changing what the host needs to search.
  const readSearchPaths = React.useEffectEvent(() =>
    filterMode === 'touched' ? [...normalizedTouchedMap.keys()] : undefined
  )
  React.useEffect(() => {
    if (!projectId || !searchKey) return
    const paths = readSearchPaths()
    let cancelled = false
    const timer = window.setTimeout(() => {
      void desktopApi.workspaces
        .listFiles({
          projectId,
          query: trimmedQuery,
          paths
        })
        .then(
          (data) => {
            if (!cancelled) setSearchResult({ key: searchKey, data })
          },
          () => {
            if (!cancelled) {
              setSearchResult({
                key: searchKey,
                error: 'Search failed. Refresh files and try again.'
              })
            }
          }
        )
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, searchKey, trimmedQuery])

  const activeTreeState: TreeState =
    !searchKey || !projectId
      ? baseTree
      : searchResult?.key !== searchKey
        ? { projectId, status: 'loading' }
        : searchResult.data
          ? { projectId, status: 'ready', isRefreshing: false, data: searchResult.data }
          : { projectId, status: 'error', message: searchResult.error ?? 'Search failed.' }

  const activePreviewKey =
    projectId && normalizedSelectedPath ? `${projectId}:${normalizedSelectedPath}` : null
  const activePreviewState: PreviewState =
    activePreviewKey && previewState.key === activePreviewKey ? previewState : IDLE_PREVIEW_STATE

  React.useEffect(() => {
    if (!projectId) return

    const listFilesApi = getDesktopApi()?.workspaces?.listFiles
    if (!listFilesApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setTreeState({
          projectId,
          status: 'error',
          message: 'Workspace file browser is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++treeRequestIdRef.current
    const dedupKey = `${projectId}:${refreshNonce}`

    let requestPromise: Promise<WorkspaceFileTree>
    if (inFlightTreeRef.current?.key === dedupKey) {
      requestPromise = inFlightTreeRef.current.promise
    } else {
      requestPromise = listFilesApi({ projectId })
      inFlightTreeRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightTreeRef.current?.promise === requestPromise) {
          inFlightTreeRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== treeRequestIdRef.current) return
      setTreeState((prev) =>
        prev.status === 'ready' && prev.projectId === projectId
          ? { ...prev, isRefreshing: true }
          : { projectId, status: 'loading' }
      )
    })

    void requestPromise.then(
      (result) => {
        if (cancelled || requestId !== treeRequestIdRef.current) return
        setTreeState({ projectId, status: 'ready', data: result, isRefreshing: false })
      },
      (error) => {
        if (cancelled || requestId !== treeRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not list workspace files.'
        setTreeState({ projectId, status: 'error', message })
      }
    )

    return () => {
      cancelled = true
    }
  }, [projectId, refreshNonce])

  React.useEffect(() => {
    if (!projectId || !normalizedSelectedPath || !activePreviewKey) return

    const readFilePreviewApi = getDesktopApi()?.workspaces?.readFilePreview
    if (!readFilePreviewApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setPreviewState({
          key: activePreviewKey,
          status: 'error',
          message: 'Workspace file preview is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++previewRequestIdRef.current
    const dedupKey = `${activePreviewKey}:${refreshNonce}:${previewRetryNonce}`

    let requestPromise: Promise<WorkspaceFilePreview>
    if (inFlightPreviewRef.current?.key === dedupKey) {
      requestPromise = inFlightPreviewRef.current.promise
    } else {
      requestPromise = readFilePreviewApi({ projectId, relativePath: normalizedSelectedPath })
      inFlightPreviewRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightPreviewRef.current?.promise === requestPromise) {
          inFlightPreviewRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== previewRequestIdRef.current) return
      setPreviewState((prev) =>
        prev.status === 'ready' && prev.key === activePreviewKey
          ? { ...prev, isRefreshing: true }
          : { key: activePreviewKey, status: 'loading' }
      )
    })

    void requestPromise.then(
      (preview) => {
        if (cancelled || requestId !== previewRequestIdRef.current) return
        setPreviewState({
          key: activePreviewKey,
          status: 'ready',
          data: preview,
          isRefreshing: false
        })
      },
      (error) => {
        if (cancelled || requestId !== previewRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not read file preview.'
        setPreviewState({ key: activePreviewKey, status: 'error', message })
      }
    )

    return () => {
      cancelled = true
    }
  }, [activePreviewKey, normalizedSelectedPath, previewRetryNonce, projectId, refreshNonce])

  const handleRefresh = React.useCallback((): void => {
    if (!projectId) return
    inFlightTreeRef.current = null
    inFlightPreviewRef.current = null
    setRefreshNonce((prev) => prev + 1)
  }, [projectId])

  const handleRetryPreview = React.useCallback((): void => {
    inFlightPreviewRef.current = null
    setPreviewRetryNonce((prev) => prev + 1)
  }, [])

  return {
    activeTreeState,
    activePreviewKey,
    activePreviewState,
    handleRefresh,
    handleRetryPreview
  }
}

export { type FilesFilterMode, type PreviewState, type TreeState, useFilesData }
