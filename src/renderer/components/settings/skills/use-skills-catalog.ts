import type { SkillCatalog } from '@mico/coding-agent/contracts'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'

type SkillsCatalogResult = {
  projectId: string
  revision: number
  catalog?: SkillCatalog
  error?: string
}

type WorkspacesResult = {
  revision: number
  projects?: WorkspaceProject[]
  error?: string
}

type SkillsCatalogState = {
  currentWorkspaces: WorkspacesResult | null
  projects: WorkspaceProject[]
  activeProject: WorkspaceProject | undefined
  projectId: string | undefined
  selectProject: (projectId: string) => void
  current: SkillsCatalogResult | null
  refresh: () => void
}

const loadError = (message: string, subject: string): string =>
  message || `${subject} could not be loaded. Try refreshing.`

/** Coordinates workspace and skill catalog reads behind one settings seam. */
function useSkillsCatalog(initialProjectId?: string): SkillsCatalogState {
  const [revision, setRevision] = React.useState(0)
  const [override, setOverride] = React.useState<{
    base: string | undefined
    projectId: string
  } | null>(null)
  const [workspaceResult, setWorkspaceResult] = React.useState<WorkspacesResult | null>(null)

  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (projects) => {
        if (active) setWorkspaceResult({ revision, projects })
      },
      (error) => {
        if (active)
          setWorkspaceResult({
            revision,
            error: loadError(error instanceof Error ? error.message : '', 'Workspaces')
          })
      }
    )
    return () => {
      active = false
    }
  }, [revision])

  const currentWorkspaces = workspaceResult?.revision === revision ? workspaceResult : null
  const projects = currentWorkspaces?.projects ?? []
  const effectiveProjectId =
    override && override.base === initialProjectId ? override.projectId : initialProjectId
  const activeProject =
    projects.find(({ id }) => id === effectiveProjectId) ??
    projects.find(({ isDefault }) => isDefault) ??
    projects[0]
  const projectId = activeProject?.id
  const selectProject = React.useCallback(
    (nextId: string) => {
      setOverride({ base: initialProjectId, projectId: nextId })
    },
    [initialProjectId]
  )
  const [result, setResult] = React.useState<SkillsCatalogResult | null>(null)

  React.useEffect(() => {
    if (!projectId) return
    let active = true
    void window.api.skills.list({ projectId }).then(
      (catalog) => {
        if (active) setResult({ projectId, revision, catalog })
      },
      (error) => {
        if (active)
          setResult({
            projectId,
            revision,
            error: loadError(error instanceof Error ? error.message : '', 'Skills')
          })
      }
    )
    return () => {
      active = false
    }
  }, [projectId, revision])

  const current =
    result && result.projectId === projectId && result.revision === revision ? result : null
  const refresh = React.useCallback((): void => {
    setRevision((value) => value + 1)
  }, [])

  return {
    currentWorkspaces,
    projects,
    activeProject,
    projectId,
    selectProject,
    current,
    refresh
  }
}

export { useSkillsCatalog, type SkillsCatalogState }
