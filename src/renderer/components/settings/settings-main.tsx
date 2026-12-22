import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { Spinner } from '@mico/ui'
import * as React from 'react'

import { ProvidersSettings } from './providers/providers-settings'
import type { SettingsPage } from './settings-catalog'

const AboutSettings = React.lazy(async () => {
  const module = await import('./about/about-settings')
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
  const module = await import('./data/data-settings')
  return { default: module.DataSettings }
})
const GeneralSettings = React.lazy(async () => {
  const module = await import('./general/general-settings')
  return { default: module.GeneralSettings }
})
const GitSettings = React.lazy(async () => {
  const module = await import('./git/git-settings')
  return { default: module.GitSettings }
})
const HooksSettings = React.lazy(async () => {
  const module = await import('./hooks/hooks-settings')
  return { default: module.HooksSettings }
})
const KeybindingsSettings = React.lazy(async () => {
  const module = await import('./keybindings/keybindings-settings')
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
  const module = await import('./network/network-settings')
  return { default: module.NetworkSettings }
})
const NotificationsSettings = React.lazy(async () => {
  const module = await import('./notifications/notifications-settings')
  return { default: module.NotificationsSettings }
})
const PermissionsSettings = React.lazy(async () => {
  const module = await import('./permissions/permissions-settings')
  return { default: module.PermissionsSettings }
})
const PromptsSettings = React.lazy(async () => {
  const module = await import('./prompts/prompts-settings')
  return { default: module.PromptsSettings }
})
const SecretsSettings = React.lazy(async () => {
  const module = await import('./secrets/secrets-settings')
  return { default: module.SecretsSettings }
})
const SkillsSettings = React.lazy(async () => {
  const module = await import('./skills/skills-settings')
  return { default: module.SkillsSettings }
})
const TasksSettings = React.lazy(async () => {
  const module = await import('./tasks/tasks-settings')
  return { default: module.TasksSettings }
})
const UsageSettings = React.lazy(async () => {
  const module = await import('./usage/usage-settings')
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
  contextMeasurement?: ContextMeasurement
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

function SettingsMain({
  page = 'providers',
  initialProjectId,
  contextMeasurement
}: {
  page?: SettingsPage
  initialProjectId?: string
  contextMeasurement?: ContextMeasurement
}): React.JSX.Element {
  return (
    <React.Suspense fallback={<SettingsPageFallback />}>
      {renderSettingsPage(page, initialProjectId, contextMeasurement)}
    </React.Suspense>
  )
}

export { SettingsMain, type SettingsPage }
export default SettingsMain
