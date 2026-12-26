import { getDesktopApi } from '@renderer/api'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'

type WorkspaceCatalogStatus = 'idle' | 'loading' | 'loaded' | 'error'

type WorkspaceCatalogSnapshot = {
  readonly projects: readonly WorkspaceProject[]
  readonly status: WorkspaceCatalogStatus
  readonly isLoading: boolean
  readonly error: string | undefined
}

const EMPTY_PROJECTS: readonly WorkspaceProject[] = []
const DEFAULT_LOAD_ERROR = 'Workspaces could not be loaded. Try opening Workspaces again.'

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

function emit(): void {
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function setSnapshot(next: WorkspaceCatalogSnapshot): void {
  if (
    snapshot.projects === next.projects &&
    snapshot.status === next.status &&
    snapshot.isLoading === next.isLoading &&
    snapshot.error === next.error
  ) {
    return
  }
  snapshot = next
  emit()
}

function subscribeWorkspaceCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getWorkspaceCatalogSnapshot(): WorkspaceCatalogSnapshot {
  return snapshot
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
  setSnapshot({
    projects: snapshot.projects,
    status: snapshot.status === 'loaded' ? 'loaded' : 'loading',
    isLoading: true,
    error: undefined
  })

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
          return projects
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
    projects,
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

  return {
    projects: current.projects,
    status: current.status,
    isLoading: current.status === 'idle' || current.isLoading,
    error: current.error,
    refresh: refreshWorkspaces
  }
}

/** Test-only seam to isolate workspace catalog state across Vitest cases without vi.mock. */
function resetWorkspaceStoreForTests(): void {
  epoch = 0
  inFlightLoad = undefined
  snapshot = createInitialSnapshot()
  emit()
}

export {
  getWorkspaceCatalogSnapshot,
  loadWorkspaces,
  refreshWorkspaces,
  resetWorkspaceStoreForTests,
  setWorkspaceCatalog,
  subscribeWorkspaceCatalog,
  useWorkspaceCatalog,
  type WorkspaceCatalogSnapshot,
  type WorkspaceCatalogStatus
}
