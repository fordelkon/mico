import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import * as React from 'react'

import { ProvidersSettings } from './providers/providers-settings'
import type { SettingsPage } from './settings-catalog'
import { SettingsPageSkeleton } from './settings-shell'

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

function findAnchorElement(root: HTMLElement, anchorId: string): HTMLElement | null {
  const candidates = root.querySelectorAll<HTMLElement>('[data-settings-anchor]')
  for (const element of candidates) {
    if (element.dataset.settingsAnchor === anchorId) return element
  }
  return null
}

function SettingsMain({
  page = 'providers',
  anchorId,
  onAnchorConsumed,
  initialProjectId,
  contextMeasurement,
  activeConversationId,
  onNavigatePage,
  onOpenSession
}: {
  page?: SettingsPage
  anchorId?: string | null
  onAnchorConsumed?: () => void
  initialProjectId?: string
  contextMeasurement?: ContextMeasurement
  activeConversationId?: string | null
  onNavigatePage?: (page: SettingsPage) => void
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement>(null)
  const highlightedElRef = React.useRef<HTMLElement | null>(null)
  const pulseTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== undefined) {
        window.clearTimeout(pulseTimerRef.current)
      }
      highlightedElRef.current?.removeAttribute('data-anchor-highlight')
    }
  }, [])

  React.useEffect(() => {
    if (!anchorId) return
    const root = containerRef.current
    if (!root) return

    let disposed = false
    let observer: MutationObserver | undefined
    let rafId: number | undefined

    const focusTarget = (target: HTMLElement): void => {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      if (rafId !== undefined) window.cancelAnimationFrame(rafId)

      if (pulseTimerRef.current !== undefined) {
        window.clearTimeout(pulseTimerRef.current)
      }
      highlightedElRef.current?.removeAttribute('data-anchor-highlight')

      const prefersReducedMotion =
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
      target.scrollIntoView?.({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'center'
      })
      target.setAttribute('data-anchor-highlight', 'true')
      highlightedElRef.current = target
      pulseTimerRef.current = window.setTimeout(() => {
        if (highlightedElRef.current === target) {
          target.removeAttribute('data-anchor-highlight')
          highlightedElRef.current = null
        }
        pulseTimerRef.current = undefined
      }, ANCHOR_PULSE_DURATION_MS)
      onAnchorConsumed?.()
    }

    const tryLocate = (): boolean => {
      const target = findAnchorElement(root, anchorId)
      if (!target) return false
      focusTarget(target)
      return true
    }

    if (!tryLocate()) {
      observer = new MutationObserver(() => {
        tryLocate()
      })
      observer.observe(root, { childList: true, subtree: true })
      rafId = window.requestAnimationFrame(() => {
        tryLocate()
      })
    }

    return () => {
      disposed = true
      observer?.disconnect()
      if (rafId !== undefined) window.cancelAnimationFrame(rafId)
    }
  }, [anchorId, onAnchorConsumed, page])

  return (
    <SettingsNavigationContext.Provider value={onNavigatePage}>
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
    </SettingsNavigationContext.Provider>
  )
}

export { SettingsMain, useSettingsNavigation, type SettingsPage }
export default SettingsMain
