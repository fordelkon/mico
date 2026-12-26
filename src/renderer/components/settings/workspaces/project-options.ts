import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'

function projectOptions(projects: readonly WorkspaceProject[]) {
  return [
    { value: '', label: 'All workspaces' },
    ...projects.map(({ id, name }) => ({ value: id, label: name }))
  ]
}

type Project = WorkspacePreferences['projects'][number]

function withProjectSettings(
  settings: WorkspacePreferences,
  id: string,
  change: Partial<Omit<Project, 'id'>>
): WorkspacePreferences {
  const current = settings.projects.find((item) => item.id === id)
  const next = { id, references: [], ...current, ...change }
  const projects = settings.projects.filter((item) => item.id !== id)
  if (next.git || next.references.length || next.discoverGuidance !== undefined) {
    projects.push(next)
  }
  return { ...settings, projects }
}

export { projectOptions, withProjectSettings }
