import type { ContextMeasurement } from '@mico/protocol'
import * as React from 'react'

import type { SettingsDeepHit, SettingsPage } from './settings-catalog'
import { SettingsSearchTarget } from './settings-search-target'
import { SettingsPageSkeleton } from './settings-shell'

type NavigateSettings = (page: SettingsPage, hit?: SettingsDeepHit) => void
const SettingsNavigationContext = React.createContext<NavigateSettings | undefined>(undefined)

function useSettingsNavigation(): NavigateSettings | undefined {
  return React.useContext(SettingsNavigationContext)
}

const ProvidersSettings = React.lazy(async () => {
  const module = await import('./providers/providers-settings')
  return { default: module.ProvidersSettings }
})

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
  return <SettingsPageSkeleton />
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

const ANCHOR_PULSE_DURATION_MS = 1400

const SettingsMain = React.memo(function SettingsMain({
  page = 'providers',
  target,
  onAnchorConsumed,
  initialProjectId,
  contextMeasurement,
  activeConversationId,
  onNavigatePage,
  onOpenSession
}: {
  page?: SettingsPage
  target?: SettingsDeepHit | null
  onAnchorConsumed?: () => void
  initialProjectId?: string
  contextMeasurement?: ContextMeasurement
  activeConversationId?: string | null
  onNavigatePage?: NavigateSettings
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement>(null)
  const highlightedRef = React.useRef<{
    element: HTMLElement
    attribute: 'data-anchor-highlight' | 'data-row-highlight'
  } | null>(null)
  const pulseTimerRef = React.useRef<number | undefined>(undefined)

  const request = target?.page === page ? target : null

  React.useLayoutEffect(() => {
    return () => {
      window.clearTimeout(pulseTimerRef.current)
      if (highlightedRef.current) {
        highlightedRef.current.element.removeAttribute(highlightedRef.current.attribute)
        highlightedRef.current = null
      }
    }
  }, [page])

  React.useLayoutEffect(() => {
    const root = containerRef.current
    if (!request || !root) return

    let pending = true
    const observer = new MutationObserver(locate)
    const dispose = (): void => {
      pending = false
      observer.disconnect()
      document.removeEventListener('pointerdown', consume, true)
      document.removeEventListener('keydown', consume, true)
      document.removeEventListener('wheel', consume, true)
    }
    const consume = (): void => {
      if (!pending) return
      dispose()
      onAnchorConsumed?.()
    }

    function locate(): void {
      if (!pending || !root || !request) return
      const section =
        root.querySelector<HTMLElement>(`[data-settings-anchor="${request.anchor}"]`) ??
        root.querySelector<HTMLElement>(`[data-settings-fallback="${request.id}"]`)
      if (
        !section ||
        section.closest('[hidden]') ||
        section.querySelector('[data-slot="skeleton"]')
      )
        return

      const match = section.querySelector<HTMLElement>(`[data-settings-hit="${request.id}"]`)
      const field = match?.matches(
        'input:enabled, textarea:enabled, button:enabled, [role="radio"]:enabled'
      )
        ? match
        : (match?.querySelector<HTMLElement>(
            'input:enabled, textarea:enabled, [aria-pressed="true"]:enabled, [role="switch"]:enabled, [role="radio"][tabindex="0"]:enabled'
          ) ?? match?.querySelector<HTMLElement>('button[aria-haspopup]:enabled'))
      const destination = field ?? section
      if (!field && section.tabIndex < 0 && !section.hasAttribute('tabindex')) section.tabIndex = -1
      destination.focus({ preventScroll: true })
      destination.scrollIntoView?.({ behavior: 'instant', block: field ? 'center' : 'start' })

      window.clearTimeout(pulseTimerRef.current)
      if (highlightedRef.current) {
        highlightedRef.current.element.removeAttribute(highlightedRef.current.attribute)
      }
      const matchedRow = match?.closest<HTMLElement>('.settings-row') ?? null
      const highlightTarget = matchedRow
        ? { element: matchedRow, attribute: 'data-row-highlight' as const }
        : { element: section, attribute: 'data-anchor-highlight' as const }
      highlightTarget.element.setAttribute(highlightTarget.attribute, 'true')
      highlightedRef.current = highlightTarget
      pulseTimerRef.current = window.setTimeout(() => {
        highlightTarget.element.removeAttribute(highlightTarget.attribute)
        highlightedRef.current = null
      }, ANCHOR_PULSE_DURATION_MS)
      consume()
    }

    locate()
    if (pending) {
      // A lazy page or preference load must not pull focus back after the user moves on.
      observer.observe(root, { childList: true, subtree: true, attributeFilter: ['hidden'] })
      document.addEventListener('pointerdown', consume, true)
      document.addEventListener('keydown', consume, true)
      document.addEventListener('wheel', consume, true)
    }
    return dispose
  }, [request, onAnchorConsumed])

  return (
    <SettingsNavigationContext.Provider value={onNavigatePage}>
      <SettingsSearchTarget.Provider value={request}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" ref={containerRef}>
          <React.Suspense fallback={<SettingsPageFallback />}>
            {renderSettingsPage(
              page,
              initialProjectId,
              contextMeasurement,
              activeConversationId,
              onOpenSession
            )}
          </React.Suspense>
        </div>
      </SettingsSearchTarget.Provider>
    </SettingsNavigationContext.Provider>
  )
})

export { SettingsMain, useSettingsNavigation, type SettingsPage }
export default SettingsMain
