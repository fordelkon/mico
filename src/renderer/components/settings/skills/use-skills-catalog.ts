import type { SkillCatalog, SkillSource } from '@mico/protocol'
import { desktopApi, getDesktopApi } from '@renderer/api'
import { useWorkspaceCatalog } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { SkillSourceInfo } from '@shared/ipc/schemas/skill-settings'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  isWritableSource,
  loadError,
  SKILL_SOURCES,
  sourceDisplayPaths
} from './skill-presentation'

type SkillsCatalogResult = {
  projectId: string
  revision: number
  catalog?: SkillCatalog
  error?: string
}

type SkillSourcesResult = {
  projectId: string
  revision: number
  sources: SkillSourceInfo[]
}

type WorkspacesResult = {
  projects?: readonly WorkspaceProject[]
  error?: string
}

type SkillsCatalogState = {
  currentWorkspaces: WorkspacesResult | null
  projects: readonly WorkspaceProject[]
  activeProject: WorkspaceProject | undefined
  projectId: string | undefined
  selectProject: (projectId: string) => void
  current: SkillsCatalogResult | null
  sources: SkillSourceInfo[]
  isRefreshing: boolean
  refresh: () => void
}

function buildFallbackSources(catalog?: SkillCatalog): SkillSourceInfo[] {
  const counts = new Map<SkillSource, number>()
  for (const skill of catalog?.skills ?? []) {
    counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1)
  }
  return SKILL_SOURCES.map((source) => {
    const count = counts.get(source) ?? 0
    return {
      source,
      scope: source.startsWith('project-') ? 'project' : 'user',
      displayPath: sourceDisplayPaths[source],
      exists: count > 0,
      skillCount: count,
      writable: isWritableSource(source)
    }
  })
}

/** Coordinates workspace, skill catalog, and skill source reads behind one settings seam. */
function useSkillsCatalog(initialProjectId?: string): SkillsCatalogState {
  const workspaceCatalog = useWorkspaceCatalog()
  const [revision, setRevision] = React.useState(0)
  const [override, setOverride] = React.useState<{
    base: string | undefined
    projectId: string
  } | null>(null)

  const currentWorkspaces = React.useMemo<WorkspacesResult | null>(() => {
    if (workspaceCatalog.status === 'idle' || workspaceCatalog.status === 'loading') {
      return null
    }
    if (workspaceCatalog.status === 'error') {
      return { error: workspaceCatalog.error }
    }
    return { projects: workspaceCatalog.projects }
  }, [workspaceCatalog.error, workspaceCatalog.projects, workspaceCatalog.status])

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
  const [sourcesResult, setSourcesResult] = React.useState<SkillSourcesResult | null>(null)

  React.useEffect(() => {
    if (!projectId) return
    let active = true
    void desktopApi.skills.list({ projectId }).then(
      (catalog) => {
        if (active) setResult({ projectId, revision, catalog })
      },
      (error) => {
        if (active) {
          setResult({
            projectId,
            revision,
            error: loadError(cleanIpcMessage(error, ''), 'Skills')
          })
        }
      }
    )

    const listSources = getDesktopApi()?.skills?.listSources
    if (listSources) {
      void listSources({ projectId }).then(
        (sources) => {
          if (active) setSourcesResult({ projectId, revision, sources })
        },
        () => {
          // Keep fallback source metadata if source listing fails.
        }
      )
    }

    return () => {
      active = false
    }
  }, [projectId, revision])

  const current =
    result && result.projectId === projectId && result.revision === revision ? result : null
  const currentSources =
    sourcesResult && sourcesResult.projectId === projectId && sourcesResult.revision === revision
      ? sourcesResult.sources
      : null
  const sources = React.useMemo(
    () => currentSources ?? buildFallbackSources(current?.catalog),
    [currentSources, current?.catalog]
  )
  const isRefreshing =
    workspaceCatalog.isLoading || !currentWorkspaces || (Boolean(projectId) && !current)

  const refreshWorkspaces = workspaceCatalog.refresh
  const refresh = React.useCallback((): void => {
    void refreshWorkspaces()
    setRevision((value) => value + 1)
  }, [refreshWorkspaces])

  return {
    currentWorkspaces,
    projects,
    activeProject,
    projectId,
    selectProject,
    current,
    sources,
    isRefreshing,
    refresh
  }
}

export { type SkillsCatalogState, useSkillsCatalog }
