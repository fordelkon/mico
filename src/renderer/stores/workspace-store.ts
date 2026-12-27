import { getDesktopApi } from '@renderer/api'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'

type WorkspaceCatalogStatus = 'idle' | 'loading' | 'loaded' | 'error'

type WorkspaceCatalogSnapshot = {
  readonly projects: WorkspaceProject[]
  readonly status: WorkspaceCatalogStatus
  readonly isLoading: boolean
  readonly error: string | undefined
}

const EMPTY_PROJECTS: WorkspaceProject[] = []
const DEFAULT_LOAD_ERROR = 'Workspaces could not be loaded. Try opening Workspaces again.'

function areProjectsEqual(
  left: readonly WorkspaceProject[],
  right: readonly WorkspaceProject[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.rootPath !== b.rootPath ||
      a.isDefault !== b.isDefault ||
      a.available !== b.available
    ) {
      return false
    }
  }
  return true
}

function createInitialSnapshot(): WorkspaceCatalogSnapshot {
  return {
    projects: EMPTY_PROJECTS,
    status: 'idle',
    isLoading: false,
    error: undefined
  }
}

function formatWorkspaceError(reason: Error | null, fallback: string): string {
  const raw = reason ? reason.message : ''
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
  return cleaned || fallback
}

let snapshot: WorkspaceCatalogSnapshot = createInitialSnapshot()
let epoch = 0
let inFlightLoad: Promise<readonly WorkspaceProject[]> | undefined
const listeners = new Set<() => void>()
const projectsListeners = new Set<() => void>()
const initialLoadingListeners = new Set<() => void>()

function emitSet(target: Set<() => void>): void {
  for (const listener of Array.from(target)) {
    if (target.has(listener)) {
      listener()
    }
  }
}

function isInitialWorkspaceLoading(state: WorkspaceCatalogSnapshot): boolean {
  return state.status === 'idle' || (state.isLoading && state.status !== 'loaded')
}

function setSnapshot(next: WorkspaceCatalogSnapshot): void {
  const stabilizedProjects = areProjectsEqual(snapshot.projects, next.projects)
    ? snapshot.projects
    : next.projects.length === 0
      ? EMPTY_PROJECTS
      : next.projects
  const projectsChanged = snapshot.projects !== stabilizedProjects
  const initialLoadingChanged =
    isInitialWorkspaceLoading(snapshot) !== isInitialWorkspaceLoading(next)

  if (
    !projectsChanged &&
    snapshot.status === next.status &&
    snapshot.isLoading === next.isLoading &&
    snapshot.error === next.error
  ) {
    return
  }

  snapshot = {
    projects: stabilizedProjects,
    status: next.status,
    isLoading: next.isLoading,
    error: next.error
  }
  emitSet(listeners)
  if (projectsChanged) emitSet(projectsListeners)
  if (initialLoadingChanged) emitSet(initialLoadingListeners)
}

function subscribeWorkspaceCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function subscribeWorkspaceProjects(listener: () => void): () => void {
  projectsListeners.add(listener)
  return () => {
    projectsListeners.delete(listener)
  }
}

function subscribeWorkspaceInitialLoading(listener: () => void): () => void {
  initialLoadingListeners.add(listener)
  return () => {
    initialLoadingListeners.delete(listener)
  }
}

function getWorkspaceCatalogSnapshot(): WorkspaceCatalogSnapshot {
  return snapshot
}

function getWorkspaceProjectsSnapshot(): WorkspaceProject[] {
  return snapshot.projects
}

function getWorkspaceInitialLoadingSnapshot(): boolean {
  return isInitialWorkspaceLoading(snapshot)
}

function fetchWorkspaceCatalog(force: boolean): Promise<readonly WorkspaceProject[]> {
  const listApi = getDesktopApi()?.workspaces?.list
  if (!listApi) {
    setSnapshot({
      projects: snapshot.projects,
      status: 'error',
      isLoading: false,
      error: 'Workspaces are unavailable. Restart Mico and try again.'
    })
    return Promise.resolve(snapshot.projects)
  }

  if (!force) {
    if (snapshot.status === 'loaded') return Promise.resolve(snapshot.projects)
    if (inFlightLoad) return inFlightLoad
  }

  const atEpoch = ++epoch
  // Keep background refreshes silent when the catalog is already loaded so unchanged
  // project lists never churn subscribers with transient loading flips.
  if (snapshot.status !== 'loaded') {
    setSnapshot({
      projects: snapshot.projects,
      status: 'loading',
      isLoading: true,
      error: undefined
    })
  }

  const request = listApi()
    .then(
      (projects) => {
        if (epoch === atEpoch) {
          setSnapshot({
            projects,
            status: 'loaded',
            isLoading: false,
            error: undefined
          })
          return snapshot.projects
        }
        return snapshot.projects
      },
      (reason) => {
        if (epoch === atEpoch) {
          setSnapshot({
            projects: snapshot.projects,
            status: 'error',
            isLoading: false,
            error: formatWorkspaceError(reason instanceof Error ? reason : null, DEFAULT_LOAD_ERROR)
          })
        }
        return snapshot.projects
      }
    )
    .finally(() => {
      if (inFlightLoad === request) {
        inFlightLoad = undefined
      }
    })

  inFlightLoad = request
  return request
}

/** Loads the workspace catalog once, deduplicating concurrent in-flight requests. */
function loadWorkspaces(): Promise<readonly WorkspaceProject[]> {
  return fetchWorkspaceCatalog(false)
}

/** Forces a fresh `workspaces.list()` fetch and broadcasts updates to all subscribers. */
function refreshWorkspaces(): Promise<readonly WorkspaceProject[]> {
  return fetchWorkspaceCatalog(true)
}

/** Directly commits a known workspace catalog snapshot, invalidating stale in-flight loads. */
function setWorkspaceCatalog(projects: readonly WorkspaceProject[]): void {
  epoch += 1
  inFlightLoad = undefined
  setSnapshot({
    projects: projects.length === 0 ? EMPTY_PROJECTS : [...projects],
    status: 'loaded',
    isLoading: false,
    error: undefined
  })
}

function useWorkspaceCatalog() {
  const current = React.useSyncExternalStore(subscribeWorkspaceCatalog, getWorkspaceCatalogSnapshot)

  React.useEffect(() => {
    if (current.status === 'idle') {
      void loadWorkspaces()
    }
  }, [current.status])

  return React.useMemo(
    () => ({
      projects: current.projects,
      status: current.status,
      isLoading: current.status === 'idle' || current.isLoading,
      error: current.error,
      refresh: refreshWorkspaces
    }),
    [current.error, current.isLoading, current.projects, current.status]
  )
}

/** Subscribes strictly to workspace project list changes without status/loading churn. */
function useWorkspaceProjects(): WorkspaceProject[] {
  const projects = React.useSyncExternalStore(
    subscribeWorkspaceProjects,
    getWorkspaceProjectsSnapshot
  )

  React.useEffect(() => {
    if (snapshot.status === 'idle') {
      void loadWorkspaces()
    }
  }, [])

  return projects
}

/** Subscribes only to the one-time initial cold-load state before workspaces settle. */
function useWorkspaceInitialLoading(): boolean {
  return React.useSyncExternalStore(
    subscribeWorkspaceInitialLoading,
    getWorkspaceInitialLoadingSnapshot
  )
}

/** Test-only seam to isolate workspace catalog state across Vitest cases without vi.mock. */
function resetWorkspaceStoreForTests(): void {
  epoch = 0
  inFlightLoad = undefined
  snapshot = createInitialSnapshot()
  emitSet(listeners)
  emitSet(projectsListeners)
  emitSet(initialLoadingListeners)
}

export {
  getWorkspaceCatalogSnapshot,
  loadWorkspaces,
  refreshWorkspaces,
  resetWorkspaceStoreForTests,
  setWorkspaceCatalog,
  subscribeWorkspaceCatalog,
  subscribeWorkspaceProjects,
  useWorkspaceCatalog,
  useWorkspaceInitialLoading,
  useWorkspaceProjects,
  type WorkspaceCatalogSnapshot,
  type WorkspaceCatalogStatus
}
