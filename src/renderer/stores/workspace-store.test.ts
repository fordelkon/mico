import { stubWindowApi } from '@renderer/test/window-api'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { WorkspacesAPI } from '@shared/ipc/contracts'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  loadWorkspaces,
  refreshWorkspaces,
  resetWorkspaceStoreForTests,
  setWorkspaceCatalog,
  useWorkspaceCatalog,
  useWorkspaceProjects
} from './workspace-store'

const alphaProject: WorkspaceProject = {
  id: 'proj-alpha',
  name: 'Alpha',
  rootPath: '/repos/alpha',
  isDefault: true,
  available: true
}

const betaProject: WorkspaceProject = {
  id: 'proj-beta',
  name: 'Beta',
  rootPath: '/repos/beta',
  isDefault: false,
  available: true
}

afterEach(() => {
  cleanup()
  resetWorkspaceStoreForTests()
})

describe('workspace-store', () => {
  it('user mounts multiple workspace consumers concurrently when catalog is cold, then only one IPC fetch runs', async () => {
    const pending = Promise.withResolvers<WorkspaceProject[]>()
    const list = vi.fn<WorkspacesAPI['list']>(() => pending.promise)
    stubWindowApi({ workspaces: { list } })

    const first = renderHook(() => useWorkspaceCatalog())
    const second = renderHook(() => useWorkspaceCatalog())
    const third = renderHook(() => useWorkspaceCatalog())

    expect(list).toHaveBeenCalledTimes(1)
    expect(first.result.current.isLoading).toBe(true)
    expect(second.result.current.isLoading).toBe(true)

    await act(async () => {
      pending.resolve([alphaProject])
      await pending.promise
    })

    expect(first.result.current.projects).toEqual([alphaProject])
    expect(second.result.current.projects).toEqual([alphaProject])
    expect(third.result.current.projects).toEqual([alphaProject])
    expect(first.result.current.isLoading).toBe(false)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('user refreshes workspaces when a new project is added, then all mounted consumers share the updated catalog', async () => {
    let catalog: WorkspaceProject[] = [alphaProject]
    const list = vi.fn<WorkspacesAPI['list']>(async () => catalog)
    stubWindowApi({ workspaces: { list } })

    const first = renderHook(() => useWorkspaceCatalog())
    const second = renderHook(() => useWorkspaceCatalog())

    await waitFor(() => expect(first.result.current.projects).toEqual([alphaProject]))
    expect(list).toHaveBeenCalledTimes(1)

    catalog = [alphaProject, betaProject]
    await act(async () => {
      await refreshWorkspaces()
    })

    expect(list).toHaveBeenCalledTimes(2)
    expect(first.result.current.projects).toEqual([alphaProject, betaProject])
    expect(second.result.current.projects).toEqual([alphaProject, betaProject])
  })

  it('user commits a catalog update when an earlier fetch resolves later, then stale results do not overwrite it', async () => {
    const stale = Promise.withResolvers<WorkspaceProject[]>()
    const list = vi.fn<WorkspacesAPI['list']>(() => stale.promise)
    stubWindowApi({ workspaces: { list } })

    const hook = renderHook(() => useWorkspaceCatalog())
    const pendingLoad = loadWorkspaces()

    act(() => {
      setWorkspaceCatalog([betaProject])
    })

    await act(async () => {
      stale.resolve([alphaProject])
      await pendingLoad
    })

    expect(hook.result.current.projects).toEqual([betaProject])
    expect(hook.result.current.status).toBe('loaded')
  })

  it('user hits a workspace load failure when IPC rejects, then a clean error shows and refresh recovers', async () => {
    const list = vi
      .fn<WorkspacesAPI['list']>()
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'workspaces:list': Disk offline")
      )
      .mockResolvedValueOnce([alphaProject])
    stubWindowApi({ workspaces: { list } })

    const hook = renderHook(() => useWorkspaceCatalog())

    await waitFor(() => expect(hook.result.current.status).toBe('error'))
    expect(hook.result.current.error).toBe('Disk offline')

    await act(async () => {
      await hook.result.current.refresh()
    })

    expect(hook.result.current.status).toBe('loaded')
    expect(hook.result.current.error).toBeUndefined()
    expect(hook.result.current.projects).toEqual([alphaProject])
  })

  it('user refreshes workspaces when projects are unchanged, then projects reference stays identical and subscribers do not rerender', async () => {
    const list = vi.fn<WorkspacesAPI['list']>(async () => [{ ...alphaProject }])
    stubWindowApi({ workspaces: { list } })

    let catalogRenders = 0
    let projectsRenders = 0
    const catalogHook = renderHook(() => {
      catalogRenders += 1
      return useWorkspaceCatalog()
    })
    const projectsHook = renderHook(() => {
      projectsRenders += 1
      return useWorkspaceProjects()
    })

    await waitFor(() => expect(catalogHook.result.current.status).toBe('loaded'))
    const initialProjectsRef = projectsHook.result.current
    const initialCatalogRef = catalogHook.result.current
    const catalogRendersBefore = catalogRenders
    const projectsRendersBefore = projectsRenders

    await act(async () => {
      await refreshWorkspaces()
    })

    expect(list).toHaveBeenCalledTimes(2)
    expect(projectsHook.result.current).toBe(initialProjectsRef)
    expect(catalogHook.result.current).toBe(initialCatalogRef)
    expect(catalogRenders).toBe(catalogRendersBefore)
    expect(projectsRenders).toBe(projectsRendersBefore)
  })
})
