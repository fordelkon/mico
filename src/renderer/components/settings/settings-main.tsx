import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import type * as React from 'react'

import { AboutSettings } from './about/about-settings'
import { AgentsSettings } from './agents/agents-settings'
import { AppearanceSettings } from './appearances/appearance-settings'
import { ChatSettings } from './chat/chat-settings'
import { DataSettings } from './data/data-settings'
import { GeneralSettings } from './general/general-settings'
import { GitSettings } from './git/git-settings'
import { HooksSettings } from './hooks/hooks-settings'
import { KeybindingsSettings } from './keybindings/keybindings-settings'
import { McpSettings } from './mcp/mcp-settings'
import { MemorySettings } from './memory/memory-settings'
import { NetworkSettings } from './network/network-settings'
import { NotificationsSettings } from './notifications/notifications-settings'
import { PermissionsSettings } from './permissions/permissions-settings'
import { PromptsSettings } from './prompts/prompts-settings'
import { ProvidersSettings } from './providers/providers-settings'
import { SecretsSettings } from './secrets/secrets-settings'
import type { SettingsPage } from './settings-catalog'
import { SkillsSettings } from './skills/skills-settings'
import { TasksSettings } from './tasks/tasks-settings'
import { UsageSettings } from './usage/usage-settings'
import { WorkspaceSettings } from './workspaces/workspace-settings'

function SettingsMain({
  page = 'providers',
  initialProjectId,
  contextMeasurement
}: {
  page?: SettingsPage
  initialProjectId?: string
  contextMeasurement?: ContextMeasurement
}): React.JSX.Element {
  switch (page) {
    case 'general':
      return <GeneralSettings />
    case 'appearance':
      return <AppearanceSettings />
    case 'chat':
      return <ChatSettings />
    case 'keybindings':
      return <KeybindingsSettings />
    case 'notifications':
      return <NotificationsSettings />
    case 'providers':
      return <ProvidersSettings />
    case 'agents':
      return <AgentsSettings />
    case 'memory':
      return <MemorySettings initialProjectId={initialProjectId} />
    case 'prompts':
      return <PromptsSettings initialProjectId={initialProjectId} />
    case 'skills':
      return <SkillsSettings initialProjectId={initialProjectId} />
    case 'mcp':
      return <McpSettings />
    case 'hooks':
      return <HooksSettings />
    case 'tasks':
      return <TasksSettings />
    case 'workspaces':
      return <WorkspaceSettings />
    case 'git':
      return <GitSettings initialProjectId={initialProjectId} />
    case 'permissions':
      return <PermissionsSettings />
    case 'secrets':
      return <SecretsSettings />
    case 'network':
      return <NetworkSettings />
    case 'usage':
      return <UsageSettings contextMeasurement={contextMeasurement} />
    case 'data':
      return <DataSettings />
    case 'about':
      return <AboutSettings />
  }
}

export { SettingsMain, type SettingsPage }
export default SettingsMain
