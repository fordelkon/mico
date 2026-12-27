import { getDesktopApi } from '@renderer/api'
import type { WorkspaceGitChanges } from '@shared/ipc/schemas/workspace-inspector'
import * as React from 'react'
import type { GitDiffEntryState } from './changes-file-rows'
import { countDiffTextStats, type DiffLineCounts } from './git-diff-parser'

type GitChangesState =
  | { readonly projectId: string | null; readonly status: 'idle' }
  | { readonly projectId: string; readonly status: 'loading' }
  | {
      readonly projectId: string
      readonly status: 'ready'
      readonly requestId: number
      readonly data: WorkspaceGitChanges
      readonly isRefreshing: boolean
    }
  | { readonly projectId: string; readonly status: 'error'; readonly message: string }

type InFlightGitChanges = {
  readonly key: string
  readonly promise: Promise<WorkspaceGitChanges>
}

type CachedDiff = GitDiffEntryState & { readonly stats?: DiffLineCounts }

type ScopedPathSet = {
  readonly projectId: string | null
  readonly paths: ReadonlySet<string>
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const MAX_PARALLEL_DIFFS = 4
const IDLE_GIT_STATE: GitChangesState = { projectId: null, status: 'idle' }

function useGitChanges({
  projectId,
  active,
  isResponding
}: {
  projectId: string | null
  active: boolean
  isResponding: boolean
}) {
  const [gitState, setGitState] = React.useState<GitChangesState>(IDLE_GIT_STATE)
  const [gitRefreshNonce, setGitRefreshNonce] = React.useState(0)
  const [scopedExpandedGit, setScopedExpandedGit] = React.useState<ScopedPathSet>({
    projectId: null,
    paths: new Set()
  })
  const [gitDiffCache, setGitDiffCache] = React.useState<ReadonlyMap<string, CachedDiff>>(
    () => new Map()
  )
  const [diffRevision, wakeDiffQueue] = React.useReducer((value: number) => value + 1, 0)

  const gitRequestIdRef = React.useRef(0)
  const inFlightGitRef = React.useRef<InFlightGitChanges | null>(null)
  const prevRespondingRef = React.useRef(isResponding)
  const startedDiffKeysRef = React.useRef<Set<string>>(new Set())
  const runningDiffsRef = React.useRef(0)
  const isMountedRef = React.useRef(true)

  const activeGitState: GitChangesState =
    projectId && gitState.projectId === projectId ? gitState : IDLE_GIT_STATE

  const expandedGitPaths = React.useMemo(
    (): ReadonlySet<string> =>
      projectId && scopedExpandedGit.projectId === projectId
        ? scopedExpandedGit.paths
        : EMPTY_STRING_SET,
    [projectId, scopedExpandedGit]
  )

  const diffEpoch = `${projectId ?? ''}:${gitRefreshNonce}`

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    const wasResponding = prevRespondingRef.current
    prevRespondingRef.current = isResponding
    if (wasResponding && !isResponding && active && projectId) {
      queueMicrotask(() => setGitRefreshNonce((prev) => prev + 1))
    }
  }, [active, isResponding, projectId])

  React.useEffect(() => {
    if (!active || !projectId) return

    const gitChangesApi = getDesktopApi()?.workspaces?.gitChanges
    if (!gitChangesApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setGitState({
          projectId,
          status: 'error',
          message: 'Workspace git inspector is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++gitRequestIdRef.current
    const dedupKey = `${projectId}:${gitRefreshNonce}`

    let requestPromise: Promise<WorkspaceGitChanges>
    if (inFlightGitRef.current?.key === dedupKey) {
      requestPromise = inFlightGitRef.current.promise
    } else {
      requestPromise = gitChangesApi(projectId)
      inFlightGitRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightGitRef.current?.promise === requestPromise) {
          inFlightGitRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== gitRequestIdRef.current) return
      setGitState((prev) =>
        prev.status === 'ready' && prev.projectId === projectId
          ? { ...prev, isRefreshing: true }
          : { projectId, status: 'loading' }
      )
    })

    void requestPromise.then(
      (result) => {
        if (cancelled || requestId !== gitRequestIdRef.current) return
        startedDiffKeysRef.current.clear()
        setGitDiffCache(new Map())
        setGitState({ projectId, requestId, status: 'ready', data: result, isRefreshing: false })
      },
      (error) => {
        if (cancelled || requestId !== gitRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not inspect Git working tree changes.'
        setGitState({ projectId, status: 'error', message })
      }
    )

    return () => {
      cancelled = true
    }
  }, [active, gitRefreshNonce, projectId])

  React.useEffect(() => {
    if (
      !active ||
      !projectId ||
      expandedGitPaths.size === 0 ||
      activeGitState.status !== 'ready' ||
      activeGitState.requestId !== gitRequestIdRef.current
    )
      return

    const gitFileDiffApi = getDesktopApi()?.workspaces?.gitFileDiff
    const requestId = activeGitState.requestId

    // Rebuild pending work from visible paths. Refreshes and collapsed rows must
    // not enqueue obsolete files, and already running requests still occupy slots.
    for (const { path } of activeGitState.data.files) {
      if (runningDiffsRef.current >= MAX_PARALLEL_DIFFS) break
      if (!expandedGitPaths.has(path)) continue
      const cacheKey = `${diffEpoch}:${path}`
      if (startedDiffKeysRef.current.has(cacheKey)) continue
      startedDiffKeysRef.current.add(cacheKey)
      runningDiffsRef.current++

      const finish = (entry: GitDiffEntryState) => {
        runningDiffsRef.current--
        if (!isMountedRef.current) return
        if (requestId === gitRequestIdRef.current) {
          const cached =
            entry.status === 'ready' && !entry.data.isBinary
              ? { ...entry, stats: countDiffTextStats(entry.data.diff) }
              : entry
          setGitDiffCache((prev) => new Map(prev).set(cacheKey, cached))
        }
        wakeDiffQueue()
      }
      if (!gitFileDiffApi) {
        queueMicrotask(() =>
          finish({ status: 'error', message: 'Git diff preview is unavailable.' })
        )
        continue
      }
      void gitFileDiffApi({ projectId, relativePath: path }).then(
        (data) => finish({ status: 'ready', data }),
        (error) =>
          finish({
            status: 'error',
            message:
              error instanceof Error && error.message.trim()
                ? error.message
                : 'Could not load file diff.'
          })
      )
    }
  }, [active, activeGitState, diffEpoch, diffRevision, expandedGitPaths, projectId])

  const handleToggleGitFile = React.useCallback(
    (path: string): void => {
      if (!projectId) return
      setScopedExpandedGit((prev) => {
        const base = prev.projectId === projectId ? prev.paths : new Set<string>()
        const next = new Set(base)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return { projectId, paths: next }
      })
    },
    [projectId]
  )

  const handleRefreshGit = React.useCallback((): void => {
    if (!projectId) return
    inFlightGitRef.current = null
    setGitRefreshNonce((prev) => prev + 1)
  }, [projectId])

  const handleRetryGitDiff = React.useCallback(
    (filePath: string): void => {
      const key = `${diffEpoch}:${filePath}`
      startedDiffKeysRef.current.delete(key)
      setGitDiffCache((prev) => new Map(prev).set(key, { status: 'loading' }))
      wakeDiffQueue()
    },
    [diffEpoch]
  )

  const setAllExpanded = React.useCallback(
    (paths: ReadonlySet<string>): void => {
      if (!projectId) return
      setScopedExpandedGit({ projectId, paths })
    },
    [projectId]
  )

  const gitFiles = React.useMemo(
    () =>
      activeGitState.status === 'ready' && activeGitState.data.isGitRepo
        ? activeGitState.data.files
        : [],
    [activeGitState]
  )

  const gitStatsByPath = React.useMemo((): ReadonlyMap<string, DiffLineCounts> => {
    const map = new Map<string, DiffLineCounts>()
    for (const file of gitFiles) {
      const entry = gitDiffCache.get(`${diffEpoch}:${file.path}`)
      if (entry?.stats) map.set(file.path, entry.stats)
    }
    return map
  }, [diffEpoch, gitDiffCache, gitFiles])

  const gitTotals = React.useMemo((): DiffLineCounts => {
    let added = 0
    let removed = 0
    for (const stats of gitStatsByPath.values()) {
      added += stats.added
      removed += stats.removed
    }
    return { added, removed }
  }, [gitStatsByPath])

  return {
    activeGitState,
    diffEpoch,
    expandedGitPaths,
    gitDiffCache,
    gitFiles,
    gitStatsByPath,
    gitTotals,
    handleRefreshGit,
    handleRetryGitDiff,
    handleToggleGitFile,
    setAllExpanded
  }
}

export { type GitChangesState, useGitChanges }
