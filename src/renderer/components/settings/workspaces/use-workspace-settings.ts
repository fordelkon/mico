import { desktopApi } from '@renderer/api'
import {
  getWorkspaceCatalogSnapshot,
  refreshWorkspaces,
  useWorkspaceCatalog
} from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { cleanIpcMessage } from '../ipc-error'

type WorkspaceSettingsState = {
  projects: readonly WorkspaceProject[]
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

/** Owns workspace settings state backed by the shared workspace catalog store. */
function useWorkspaceSettings(): WorkspaceSettingsState {
  const catalog = useWorkspaceCatalog()
  const [busy, setBusy] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [archiveProject, setArchiveProject] = React.useState<WorkspaceProject | null>(null)
  const busyRef = React.useRef(false)

  React.useEffect(() => {
    if (getWorkspaceCatalogSnapshot().status === 'loaded') {
      void refreshWorkspaces()
    }
  }, [])

  const reload = React.useCallback(async (): Promise<void> => {
    setActionError(null)
    await refreshWorkspaces()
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
      setActionError(null)
      try {
        const project = await desktopApi.workspaces.addFromDialog()
        if (!project) return
        await refreshWorkspaces()
      } catch (reason) {
        setActionError(
          cleanIpcMessage(
            reason,
            'The selected folder could not be added. Choose an existing folder and try again.'
          )
        )
      }
    })
  }, [runGuarded])

  const setDefault = React.useCallback(
    async (projectId: string): Promise<void> => {
      await runGuarded(async () => {
        setActionError(null)
        try {
          await desktopApi.workspaces.setDefault(projectId)
          await refreshWorkspaces()
        } catch (reason) {
          setActionError(
            cleanIpcMessage(reason, 'The default workspace could not be changed. Try again.')
          )
        }
      })
    },
    [runGuarded]
  )

  const revealWorkspace = React.useCallback(async (projectId: string): Promise<void> => {
    setActionError(null)
    try {
      await desktopApi.workspaces.reveal(projectId)
    } catch (reason) {
      setActionError(
        cleanIpcMessage(reason, 'The workspace folder could not be opened. Try again.')
      )
    }
  }, [])

  const saveRename = React.useCallback(
    async (projectId: string): Promise<void> => {
      const name = renameDraft.trim()
      if (!name) return
      await runGuarded(async () => {
        setActionError(null)
        try {
          await desktopApi.workspaces.rename({ projectId, name })
          setRenamingId(null)
          await refreshWorkspaces()
        } catch (reason) {
          setActionError(
            cleanIpcMessage(reason, 'The workspace name could not be changed. Try again.')
          )
        }
      })
    },
    [renameDraft, runGuarded]
  )

  const cancelRename = React.useCallback((): void => {
    setRenamingId(null)
    setRenameDraft('')
  }, [])

  const confirmArchive = React.useCallback(async (): Promise<void> => {
    if (!archiveProject) return
    const targetId = archiveProject.id
    await runGuarded(async () => {
      setActionError(null)
      try {
        await desktopApi.workspaces.archive(targetId)
        setArchiveProject(null)
        await refreshWorkspaces()
      } catch (reason) {
        setArchiveProject(null)
        setActionError(
          cleanIpcMessage(
            reason,
            'The workspace could not be archived. Choose another default workspace first.'
          )
        )
      }
    })
  }, [archiveProject, runGuarded])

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
    projects: catalog.projects,
    isLoading: catalog.status === 'idle' || (catalog.isLoading && catalog.projects.length === 0),
    busy,
    error: actionError ?? catalog.error ?? null,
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
