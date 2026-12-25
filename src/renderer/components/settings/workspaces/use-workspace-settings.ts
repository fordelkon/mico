import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { cleanIpcMessage } from '../ipc-error'

type WorkspaceSettingsState = {
  projects: WorkspaceProject[]
  isLoading: boolean
  busy: boolean
  error: string | null
  renamingId: string | null
  renameDraft: string
  archiveProject: WorkspaceProject | null
  setRenameDraft: (draft: string) => void
  beginRename: (project: WorkspaceProject) => void
  cancelRename: () => void
  requestArchive: (project: WorkspaceProject) => void
  cancelArchive: () => void
  reload: () => Promise<void>
  addProject: () => Promise<void>
  setDefault: (projectId: string) => Promise<void>
  revealWorkspace: (projectId: string) => Promise<void>
  saveRename: (projectId: string) => Promise<void>
  confirmArchive: () => Promise<void>
}

const loadErrorMessage = 'Workspaces could not be loaded. Try opening Workspaces again.'

/** Owns workspace settings state and the renderer-to-main workspace seam. */
function useWorkspaceSettings(): WorkspaceSettingsState {
  const [projects, setProjects] = React.useState<WorkspaceProject[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [archiveProject, setArchiveProject] = React.useState<WorkspaceProject | null>(null)
  const busyRef = React.useRef(false)

  const loadProjects = React.useCallback(async (): Promise<void> => {
    setError(null)
    try {
      setProjects(await window.api.workspaces.list())
    } catch (reason) {
      setError(cleanIpcMessage(reason, loadErrorMessage))
    } finally {
      setIsLoading(false)
    }
  }, [])

  const reload = React.useCallback(async (): Promise<void> => {
    setIsLoading(true)
    await loadProjects()
  }, [loadProjects])

  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (loadedProjects) => {
        if (!active) return
        setProjects(loadedProjects)
        setIsLoading(false)
      },
      (reason) => {
        if (!active) return
        setError(cleanIpcMessage(reason, loadErrorMessage))
        setIsLoading(false)
      }
    )
    return () => {
      active = false
    }
  }, [])

  const runGuarded = React.useCallback(async (action: () => Promise<void>): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await action()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [])

  const addProject = React.useCallback(async (): Promise<void> => {
    await runGuarded(async () => {
      setError(null)
      try {
        const project = await window.api.workspaces.addFromDialog()
        if (!project) return
        await loadProjects()
      } catch (reason) {
        setError(
          cleanIpcMessage(
            reason,
            'The selected folder could not be added. Choose an existing folder and try again.'
          )
        )
      }
    })
  }, [loadProjects, runGuarded])

  const setDefault = React.useCallback(
    async (projectId: string): Promise<void> => {
      await runGuarded(async () => {
        setError(null)
        try {
          await window.api.workspaces.setDefault(projectId)
          await loadProjects()
        } catch (reason) {
          setError(
            cleanIpcMessage(reason, 'The default workspace could not be changed. Try again.')
          )
        }
      })
    },
    [loadProjects, runGuarded]
  )

  const revealWorkspace = React.useCallback(async (projectId: string): Promise<void> => {
    setError(null)
    try {
      await window.api.workspaces.reveal(projectId)
    } catch (reason) {
      setError(cleanIpcMessage(reason, 'The workspace folder could not be opened. Try again.'))
    }
  }, [])

  const saveRename = React.useCallback(
    async (projectId: string): Promise<void> => {
      const name = renameDraft.trim()
      if (!name) return
      await runGuarded(async () => {
        setError(null)
        try {
          await window.api.workspaces.rename({ projectId, name })
          setRenamingId(null)
          await loadProjects()
        } catch (reason) {
          setError(cleanIpcMessage(reason, 'The workspace name could not be changed. Try again.'))
        }
      })
    },
    [loadProjects, renameDraft, runGuarded]
  )

  const cancelRename = React.useCallback((): void => {
    setRenamingId(null)
    setRenameDraft('')
  }, [])

  const confirmArchive = React.useCallback(async (): Promise<void> => {
    if (!archiveProject) return
    const targetId = archiveProject.id
    await runGuarded(async () => {
      setError(null)
      try {
        await window.api.workspaces.archive(targetId)
        setArchiveProject(null)
        await loadProjects()
      } catch (reason) {
        setArchiveProject(null)
        setError(
          cleanIpcMessage(
            reason,
            'The workspace could not be archived. Choose another default workspace first.'
          )
        )
      }
    })
  }, [archiveProject, loadProjects, runGuarded])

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
    busy,
    error,
    renamingId,
    renameDraft,
    archiveProject,
    setRenameDraft,
    beginRename,
    cancelRename,
    requestArchive,
    cancelArchive,
    reload,
    addProject,
    setDefault,
    revealWorkspace,
    saveRename,
    confirmArchive
  }
}

export { useWorkspaceSettings, type WorkspaceSettingsState }
