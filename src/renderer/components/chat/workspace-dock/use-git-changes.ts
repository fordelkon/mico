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
      readonly data: WorkspaceGitChanges
      readonly isRefreshing: boolean
    }
  | { readonly projectId: string; readonly status: 'error'; readonly message: string }

type InFlightGitChanges = {
  readonly key: string
  readonly promise: Promise<WorkspaceGitChanges>
}

type ScopedPathSet = {
  readonly projectId: string | null
  readonly paths: ReadonlySet<string>
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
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
  const [gitDiffCache, setGitDiffCache] = React.useState<ReadonlyMap<string, GitDiffEntryState>>(
    () => new Map()
  )
  const [diffRetryNonce, setDiffRetryNonce] = React.useState(0)

  const gitRequestIdRef = React.useRef(0)
  const inFlightGitRef = React.useRef<InFlightGitChanges | null>(null)
  const prevRespondingRef = React.useRef(isResponding)
  const startedDiffKeysRef = React.useRef<Set<string>>(new Set())
  const activeDiffEpochRef = React.useRef('')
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
    activeDiffEpochRef.current = diffEpoch
    startedDiffKeysRef.current.clear()
  }, [diffEpoch])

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
        setGitState({ projectId, status: 'ready', data: result, isRefreshing: false })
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
    if (!active || !projectId || expandedGitPaths.size === 0) return

    const gitFileDiffApi = getDesktopApi()?.workspaces?.gitFileDiff
    const epochAtStart = diffEpoch

    for (const filePath of expandedGitPaths) {
      const cacheKey = `${epochAtStart}:${filePath}`
      if (startedDiffKeysRef.current.has(cacheKey)) continue
      startedDiffKeysRef.current.add(cacheKey)

      if (!gitFileDiffApi) {
        queueMicrotask(() => {
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'error', message: 'Git diff preview is unavailable.' })
            return next
          })
        })
        continue
      }

      queueMicrotask(() => {
        if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
        setGitDiffCache((prev) => {
          const next = new Map(prev)
          next.set(cacheKey, { status: 'loading' })
          return next
        })
      })

      void gitFileDiffApi({ projectId, relativePath: filePath }).then(
        (diff) => {
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'ready', data: diff })
            return next
          })
        },
        (error) => {
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          const message =
            error instanceof Error && error.message.trim()
              ? error.message
              : 'Could not load file diff.'
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'error', message })
            return next
          })
        }
      )
    }
  }, [active, diffEpoch, diffRetryNonce, expandedGitPaths, projectId])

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
      startedDiffKeysRef.current.delete(`${diffEpoch}:${filePath}`)
      setDiffRetryNonce((prev) => prev + 1)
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
      if (entry?.status === 'ready' && !entry.data.isBinary) {
        map.set(file.path, countDiffTextStats(entry.data.diff))
      }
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
