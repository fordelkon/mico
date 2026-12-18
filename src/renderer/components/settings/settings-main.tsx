import type * as React from 'react'

import { AppearanceSettings } from './appearances/appearance-settings'
import { McpSettings } from './mcp/mcp-settings'
import { ProvidersSettings } from './providers/providers-settings'
import { SkillsSettings } from './skills/skills-settings'
import { WorkspaceSettings } from './workspaces/workspace-settings'

type SettingsPage = 'providers' | 'appearance' | 'workspaces' | 'skills' | 'mcp'

function SettingsMain({
  page = 'providers',
  initialProjectId
}: {
  page?: SettingsPage
  initialProjectId?: string
}): React.JSX.Element {
  if (page === 'appearance') return <AppearanceSettings />
  if (page === 'workspaces') return <WorkspaceSettings />
  if (page === 'skills') return <SkillsSettings initialProjectId={initialProjectId} />
  if (page === 'mcp') return <McpSettings />
  return <ProvidersSettings />
}

export { SettingsMain, type SettingsPage }
export default SettingsMain
