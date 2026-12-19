import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'

type WorkspaceSettingsState = {
  projects: WorkspaceProject[]
  isLoading: boolean
  error: string | null
  renamingId: string | null
  renameDraft: string
  archiveProject: WorkspaceProject | null
  setRenameDraft: (draft: string) => void
  beginRename: (project: WorkspaceProject) => void
  cancelRename: () => void
  requestArchive: (project: WorkspaceProject) => void
  cancelArchive: () => void
  addProject: () => Promise<void>
  setDefault: (projectId: string) => Promise<void>
  revealWorkspace: (projectId: string) => Promise<void>
  saveRename: (projectId: string) => Promise<void>
  confirmArchive: () => Promise<void>
}

const loadErrorMessage = 'Workspaces could not be loaded. Try opening Workspace Settings again.'

/** Owns workspace settings state and the renderer-to-main workspace seam. */
function useWorkspaceSettings(): WorkspaceSettingsState {
  const [projects, setProjects] = React.useState<WorkspaceProject[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [archiveProject, setArchiveProject] = React.useState<WorkspaceProject | null>(null)

  const loadProjects = React.useCallback(async (): Promise<void> => {
    setError(null)
    try {
      setProjects(await window.api.workspaces.list())
    } catch {
      setError(loadErrorMessage)
    } finally {
      setIsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (loadedProjects) => {
        if (!active) return
        setProjects(loadedProjects)
        setIsLoading(false)
      },
      () => {
        if (!active) return
        setError(loadErrorMessage)
        setIsLoading(false)
      }
    )
    return () => {
      active = false
    }
  }, [])

  const addProject = React.useCallback(async (): Promise<void> => {
    setError(null)
    try {
      const project = await window.api.workspaces.addFromDialog()
      if (!project) return
      await loadProjects()
    } catch {
      setError('The selected folder could not be added. Choose an existing folder and try again.')
    }
  }, [loadProjects])

  const setDefault = React.useCallback(
    async (projectId: string): Promise<void> => {
      setError(null)
      try {
        await window.api.workspaces.setDefault(projectId)
        await loadProjects()
      } catch {
        setError('The default workspace could not be changed. Try again.')
      }
    },
    [loadProjects]
  )

  const revealWorkspace = React.useCallback(async (projectId: string): Promise<void> => {
    setError(null)
    try {
      await window.api.workspaces.reveal(projectId)
    } catch {
      setError('The workspace folder could not be opened. Try again.')
    }
  }, [])

  const saveRename = React.useCallback(
    async (projectId: string): Promise<void> => {
      const name = renameDraft.trim()
      if (!name) return
      setError(null)
      try {
        await window.api.workspaces.rename({ projectId, name })
        setRenamingId(null)
        await loadProjects()
      } catch {
        setError('The workspace name could not be changed. Try again.')
      }
    },
    [loadProjects, renameDraft]
  )

  const cancelRename = React.useCallback((): void => {
    setRenamingId(null)
    setRenameDraft('')
  }, [])

  const confirmArchive = React.useCallback(async (): Promise<void> => {
    if (!archiveProject) return
    setError(null)
    try {
      await window.api.workspaces.archive(archiveProject.id)
      setArchiveProject(null)
      await loadProjects()
    } catch {
      setArchiveProject(null)
      setError('The workspace could not be archived. Choose another default workspace first.')
    }
  }, [archiveProject, loadProjects])

  const beginRename = React.useCallback((project: WorkspaceProject): void => {
    setRenamingId(project.id)
    setRenameDraft(project.name)
  }, [])
  const requestArchive = React.useCallback((project: WorkspaceProject): void => {
    setArchiveProject(project)
  }, [])
  const cancelArchive = React.useCallback((): void => {
    setArchiveProject(null)
  }, [])

  return {
    projects,
    isLoading,
    error,
    renamingId,
    renameDraft,
    archiveProject,
    setRenameDraft,
    beginRename,
    cancelRename,
    requestArchive,
    cancelArchive,
    addProject,
    setDefault,
    revealWorkspace,
    saveRename,
    confirmArchive
  }
}

export { useWorkspaceSettings, type WorkspaceSettingsState }
