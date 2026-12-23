import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { Spinner } from '@mico/ui'
import * as React from 'react'

import { ProvidersSettings } from './providers/providers-settings'
import type { SettingsPage } from './settings-catalog'

const SettingsNavigationContext = React.createContext<((page: SettingsPage) => void) | undefined>(
  undefined
)

function useSettingsNavigation(): ((page: SettingsPage) => void) | undefined {
  return React.useContext(SettingsNavigationContext)
}

const AboutSettings = React.lazy(async () => {
  const module = await import('./more/about-settings')
  return { default: module.AboutSettings }
})
const AgentsSettings = React.lazy(async () => {
  const module = await import('./agents/agents-settings')
  return { default: module.AgentsSettings }
})
const AppearanceSettings = React.lazy(async () => {
  const module = await import('./appearances/appearance-settings')
  return { default: module.AppearanceSettings }
})
const ChatSettings = React.lazy(async () => {
  const module = await import('./chat/chat-settings')
  return { default: module.ChatSettings }
})
const DataSettings = React.lazy(async () => {
  const module = await import('./more/data-settings')
  return { default: module.DataSettings }
})
const GeneralSettings = React.lazy(async () => {
  const module = await import('./general/general-settings')
  return { default: module.GeneralSettings }
})
const GitSettings = React.lazy(async () => {
  const module = await import('./more/git-settings')
  return { default: module.GitSettings }
})
const HooksSettings = React.lazy(async () => {
  const module = await import('./more/hooks-settings')
  return { default: module.HooksSettings }
})
const KeybindingsSettings = React.lazy(async () => {
  const module = await import('./general/keybindings-settings')
  return { default: module.KeybindingsSettings }
})
const McpSettings = React.lazy(async () => {
  const module = await import('./mcp/mcp-settings')
  return { default: module.McpSettings }
})
const MemorySettings = React.lazy(async () => {
  const module = await import('./memory/memory-settings')
  return { default: module.MemorySettings }
})
const NetworkSettings = React.lazy(async () => {
  const module = await import('./more/network-settings')
  return { default: module.NetworkSettings }
})
const NotificationsSettings = React.lazy(async () => {
  const module = await import('./general/notifications-settings')
  return { default: module.NotificationsSettings }
})
const PermissionsSettings = React.lazy(async () => {
  const module = await import('./agents/permissions-settings')
  return { default: module.PermissionsSettings }
})
const PromptsSettings = React.lazy(async () => {
  const module = await import('./more/prompts-settings')
  return { default: module.PromptsSettings }
})
const SecretsSettings = React.lazy(async () => {
  const module = await import('./more/secrets-settings')
  return { default: module.SecretsSettings }
})
const SkillsSettings = React.lazy(async () => {
  const module = await import('./skills/skills-settings')
  return { default: module.SkillsSettings }
})
const TasksSettings = React.lazy(async () => {
  const module = await import('./more/tasks-settings')
  return { default: module.TasksSettings }
})
const UsageSettings = React.lazy(async () => {
  const module = await import('./more/usage-settings')
  return { default: module.UsageSettings }
})
const WorkspaceSettings = React.lazy(async () => {
  const module = await import('./workspaces/workspace-settings')
  return { default: module.WorkspaceSettings }
})

function SettingsPageFallback(): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <Spinner className="size-5 text-text-tertiary" />
    </div>
  )
}

function renderSettingsPage(
  page: SettingsPage,
  initialProjectId?: string,
  contextMeasurement?: ContextMeasurement,
  activeConversationId?: string | null,
  onOpenSession?: (sessionId: string) => void
): React.JSX.Element {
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
      return <TasksSettings onOpenSession={onOpenSession} />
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
      return (
        <UsageSettings
          contextMeasurement={contextMeasurement}
          activeConversationId={activeConversationId}
        />
      )
    case 'data':
      return <DataSettings />
    case 'about':
      return <AboutSettings />
  }
}

function SettingsMain({
  page = 'providers',
  initialProjectId,
  contextMeasurement,
  activeConversationId,
  onNavigatePage,
  onOpenSession
}: {
  page?: SettingsPage
  initialProjectId?: string
  contextMeasurement?: ContextMeasurement
  activeConversationId?: string | null
  onNavigatePage?: (page: SettingsPage) => void
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element {
  return (
    <SettingsNavigationContext.Provider value={onNavigatePage}>
      <React.Suspense fallback={<SettingsPageFallback />}>
        {renderSettingsPage(
          page,
          initialProjectId,
          contextMeasurement,
          activeConversationId,
          onOpenSession
        )}
      </React.Suspense>
    </SettingsNavigationContext.Provider>
  )
}

export { SettingsMain, useSettingsNavigation, type SettingsPage }
export default SettingsMain
