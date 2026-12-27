import { Button, InkProvider, SidebarInset, SidebarProvider, TooltipProvider } from '@mico/ui'
import { getDesktopApi, getDesktopPlatform, useIpcEvent } from '@renderer/api'
import { isEditableElement } from '@renderer/lib'
import {
  useApprovalGrantsSync,
  useSubagentAwaitingApprovalSessionIds,
  useSubagentEventSync
} from '@renderer/stores'
import { runPaperTransition } from '@renderer/utils/paper-transition'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { ChatMain } from './components/chat/chat-main'
import {
  ProviderLibraryProvider,
  useProviderLibraryActions
} from './components/providers/provider-library'
import {
  useReadingLayoutSync,
  useReadingPreference
} from './components/settings/appearances/reading-preferences'
import {
  type SettingsDeepHit,
  type SettingsPage,
  settingsItems
} from './components/settings/settings-catalog'
import { SettingsPageSkeleton } from './components/settings/settings-shell'
import { AppSidebar } from './components/sidebar/app-sidebar'
import {
  readPersistedSidebarWidth,
  SIDEBAR_RESIZE_BOUNDS
} from './components/sidebar/sidebar-width'
import { WindowControls } from './components/window-controls/window-controls'
import { useChatWorkspaceState } from './hooks/chat'
import { runLegacyStorageMigrations } from './hooks/use-preferences'

const loadSettingsMain = () => import('./components/settings/settings-main')
const SettingsMain = React.lazy(loadSettingsMain)

const ReadingLayoutSync = React.memo(function ReadingLayoutSync(): null {
  useReadingLayoutSync()
  return null
})

const ACTIVE_PAGE_STORAGE_KEY = 'mico:active-page'
const SETTINGS_PAGE_STORAGE_KEY = 'mico:settings-page'

const OPEN_OVERLAY_SELECTOR = [
  '[data-slot="dialog-content"][data-state="open"]',
  '[data-slot="alert-dialog-content"][data-state="open"]',
  '[data-slot="sheet-content"][data-state="open"]',
  '[data-slot="popover-content"][data-state="open"]',
  '[data-slot="dropdown-menu-content"][data-state="open"]',
  '[data-slot="context-menu-content"][data-state="open"]',
  '[role="dialog"]:not([data-state="closed"])',
  '[role="alertdialog"]:not([data-state="closed"])',
  '[role="menu"]:not([data-state="closed"])',
  '[role="listbox"]:not([data-state="closed"])',
  'dialog[open]',
  '[aria-modal="true"]'
].join(', ')

function readPersistedActivePage(): 'chat' | 'settings' {
  try {
    return window.sessionStorage?.getItem(ACTIVE_PAGE_STORAGE_KEY) === 'settings'
      ? 'settings'
      : 'chat'
  } catch {
    return 'chat'
  }
}

function readPersistedSettingsPage(): SettingsPage {
  try {
    const stored = window.sessionStorage?.getItem(SETTINGS_PAGE_STORAGE_KEY)
    const matched = settingsItems.find((item) => item.page === stored)
    if (matched) return matched.page
  } catch {
    // Ignore restricted or unavailable sessionStorage.
  }
  return 'providers'
}

function writeSessionStorage(key: string, value: string): void {
  try {
    window.sessionStorage?.setItem(key, value)
  } catch {
    // Ignore restricted or unavailable sessionStorage.
  }
}

type TaskNotification = {
  id: number
  title: string
  sessionId: string
}

function AppContent(): React.JSX.Element {
  const workspace = useChatWorkspaceState({ subscribeContextMeasurement: false })
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [activePage, setActivePage] = React.useState<'chat' | 'settings'>(readPersistedActivePage)
  const [settingsPage, setSettingsPage] = React.useState<SettingsPage>(readPersistedSettingsPage)
  const [settingsTarget, setSettingsTarget] = React.useState<SettingsDeepHit | null>(null)
  const nextTaskNotificationIdRef = React.useRef(1)
  const [taskNotifications, setTaskNotifications] = React.useState<readonly TaskNotification[]>([])
  const [sidebarResize] = React.useState(() => ({
    ...SIDEBAR_RESIZE_BOUNDS,
    defaultWidth: readPersistedSidebarWidth()
  }))
  const [sidebarToolbarHost, setSidebarToolbarHost] = React.useState<HTMLDivElement | null>(null)
  const activePageRef = React.useRef<'chat' | 'settings'>(activePage)
  const leavingSettingsRef = React.useRef(false)
  const pendingExitActionRef = React.useRef<(() => void) | null>(null)

  React.useEffect(() => {
    activePageRef.current = activePage
    writeSessionStorage(ACTIVE_PAGE_STORAGE_KEY, activePage)
  }, [activePage])

  React.useEffect(() => {
    writeSessionStorage(SETTINGS_PAGE_STORAGE_KEY, settingsPage)
  }, [settingsPage])

  React.useEffect(() => {
    void runLegacyStorageMigrations()
  }, [])

  // Warm the lazy Settings bundle gently on idle so the first settings view
  // transition does not snapshot the loading skeleton.
  React.useEffect(() => {
    const preload = (): void => {
      void loadSettingsMain().catch(() => undefined)
    }
    const scheduleIdle = globalThis.window?.requestIdleCallback
    if (scheduleIdle) {
      const idleId = scheduleIdle(preload, { timeout: 2_000 })
      return () => {
        globalThis.window?.cancelIdleCallback?.(idleId)
      }
    }
    const timerId = window.setTimeout(preload, 1_500)
    return () => {
      window.clearTimeout(timerId)
    }
  }, [])

  const {
    startNewChat,
    selectConversation,
    activeConversation,
    refreshProjects,
    refreshCapabilities
  } = workspace.session

  const { registerTaskConversation } = workspace
  useApprovalGrantsSync()
  useSubagentEventSync()
  const subagentAwaitingApprovalIds = useSubagentAwaitingApprovalSessionIds()
  const awaitingApprovalIds = React.useMemo(() => {
    if (subagentAwaitingApprovalIds.size === 0) return workspace.awaitingApprovalIds
    if (workspace.awaitingApprovalIds.size === 0) return subagentAwaitingApprovalIds
    const merged = new Set(workspace.awaitingApprovalIds)
    for (const id of subagentAwaitingApprovalIds) merged.add(id)
    return merged
  }, [subagentAwaitingApprovalIds, workspace.awaitingApprovalIds])
  useIpcEvent(getDesktopApi()?.tasks?.onTriggered, (event) => {
    const { sessionId, title } = event
    if (!sessionId) return
    const id = nextTaskNotificationIdRef.current++
    setTaskNotifications((current) => [...current, { id, title, sessionId }])
    // Opening the notification also adopts the summary if the initial refresh failed.
    void registerTaskConversation(sessionId).catch(() => undefined)
  })
  const leaveSettings = React.useCallback(
    async (changePage: () => void): Promise<void> => {
      pendingExitActionRef.current = changePage
      if (leavingSettingsRef.current) return
      leavingSettingsRef.current = true
      try {
        // Finish provider edits before leaving. Workspace checks can complete in the background.
        await commitProviderDrafts()
        void refreshCapabilities().catch(() => undefined)
        void refreshProjects().catch(() => undefined)
        const nextAction = pendingExitActionRef.current
        pendingExitActionRef.current = null
        activePageRef.current = 'chat'
        if (nextAction)
          runPaperTransition('settings', () => {
            setSettingsTarget(null)
            nextAction()
          })
      } finally {
        pendingExitActionRef.current = null
        leavingSettingsRef.current = false
      }
    },
    [commitProviderDrafts, refreshCapabilities, refreshProjects]
  )

  const handleOpenSettings = React.useCallback((): void => {
    if (activePageRef.current === 'settings') {
      void leaveSettings(() => setActivePage('chat'))
      return
    }

    activePageRef.current = 'settings'
    runPaperTransition('settings', () => setActivePage('settings'))
  }, [leaveSettings])

  const handleBackFromSettings = React.useCallback(
    (): Promise<void> => leaveSettings(() => setActivePage('chat')),
    [leaveSettings]
  )

  React.useEffect(() => {
    if (activePage !== 'settings') return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return
      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) return

      event.preventDefault()
      void handleBackFromSettings()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activePage, handleBackFromSettings])

  const handleNewChat = React.useCallback((): void => {
    const start = (): void => {
      activePageRef.current = 'chat'
      setActivePage('chat')
      startNewChat()
    }
    if (activePageRef.current === 'settings') void leaveSettings(start)
    else start()
  }, [leaveSettings, startNewChat])

  // A workspace quick-add (+) click starts that project's empty draft; the composer
  // mirrors the same workspace handoff whether leaving settings or not.
  const handleSelectProject = React.useCallback(
    (project: WorkspaceProject): void => {
      const start = (): void => {
        activePageRef.current = 'chat'
        setActivePage('chat')
        startNewChat(project)
      }
      if (activePageRef.current === 'settings') void leaveSettings(start)
      else start()
    },
    [leaveSettings, startNewChat]
  )

  const handleSelectSettingsPage = React.useCallback(
    (page: SettingsPage, hit?: SettingsDeepHit): void => {
      const navigate = (): void => {
        setSettingsTarget(hit ? { ...hit } : null)
        setSettingsPage(page)
      }
      if (activePageRef.current === 'settings') {
        navigate()
        return
      }

      activePageRef.current = 'settings'
      runPaperTransition('settings', () => {
        navigate()
        setActivePage('settings')
      })
    },
    []
  )

  // Keep every sidebar selection on the same conversation handoff path.
  const activeConversationId = activeConversation?.id ?? null
  const { pendingConversationId } = workspace.session
  const handleSelectConversation = React.useCallback(
    (conversationId: string, options?: { focusComposer?: boolean }): void => {
      if (activePageRef.current === 'settings') {
        void leaveSettings(() => {
          setActivePage('chat')
          selectConversation(conversationId, options)
        })
        return
      }
      selectConversation(conversationId, options)
    },
    [leaveSettings, selectConversation]
  )

  const handleConfigureProvider = React.useCallback((): void => {
    handleSelectSettingsPage('providers')
  }, [handleSelectSettingsPage])

  const handleOpenSession = React.useCallback(
    (sessionId: string): void => {
      handleSelectConversation(sessionId)
    },
    [handleSelectConversation]
  )

  const handleAnchorConsumed = React.useCallback((): void => {
    setSettingsTarget(null)
  }, [])

  const activeTaskNotification = taskNotifications[0] ?? null
  const queuedTaskCount = Math.max(0, taskNotifications.length - 1)

  const handleDismissTaskNotification = React.useCallback((): void => {
    setTaskNotifications((current) => current.slice(1))
  }, [])

  const handleOpenTaskSession = React.useCallback((): void => {
    if (!activeTaskNotification) return
    const { id, sessionId } = activeTaskNotification
    setTaskNotifications((current) => current.filter((item) => item.id !== id))
    if (activePageRef.current === 'settings') {
      void leaveSettings(() => {
        setActivePage('chat')
        selectConversation(sessionId)
      })
      return
    }
    selectConversation(sessionId)
  }, [activeTaskNotification, leaveSettings, selectConversation])

  return (
    <SidebarProvider
      className="home-workspace"
      data-platform={getDesktopPlatform()}
      resize={sidebarResize}
    >
      <div aria-hidden="true" className="home-workspace__titlebar" />
      <AppSidebar
        awaitingApprovalIds={awaitingApprovalIds}
        compactingConversationIds={workspace.compactions.compactingConversationIds}
        activeConversationId={pendingConversationId ?? activeConversationId}
        conversations={workspace.conversations}
        isLoading={workspace.isLoadingConversations}
        projects={workspace.session.projects}
        respondingConversationIds={workspace.responses.respondingConversationIds}
        onDeleteConversation={workspace.deleteConversation}
        onBackFromSettings={handleBackFromSettings}
        onNewChat={handleNewChat}
        onOpenSettings={handleOpenSettings}
        onRenameConversation={workspace.renameConversation}
        onSelectConversation={handleSelectConversation}
        onSelectProject={handleSelectProject}
        onSelectSettingsPage={handleSelectSettingsPage}
        settingsPage={settingsPage}
        settingsActive={activePage === 'settings'}
        toolbarPortalTarget={sidebarToolbarHost}
      />
      <SidebarInset
        aria-label="Main content"
        className="home-workspace__content"
        data-page={activePage}
      >
        {activePage === 'settings' ? (
          <React.Suspense fallback={<SettingsPageSkeleton />}>
            <SettingsMain
              target={settingsTarget}
              onAnchorConsumed={handleAnchorConsumed}
              page={settingsPage}
              activeConversationId={activeConversationId}
              initialProjectId={workspace.session.activeProject?.id}
              onNavigatePage={handleSelectSettingsPage}
              onOpenSession={handleOpenSession}
            />
          </React.Suspense>
        ) : (
          <ChatMain
            onConfigureProvider={handleConfigureProvider}
            loadingTitle={
              pendingConversationId
                ? workspace.conversations.find((item) => item.id === pendingConversationId)?.title
                : undefined
            }
            reloadConversation={workspace.reloadConversation}
            session={workspace.session}
            responses={workspace.responses}
            compactions={workspace.compactions}
          />
        )}
      </SidebarInset>
      {activeTaskNotification ? (
        <div
          key={activeTaskNotification.id}
          aria-live="polite"
          className="task-notification-slip ll-paper ll-sheet-slip fixed top-[calc(var(--titlebar-height)+8px)] right-5 z-50 flex w-[min(22rem,calc(100vw-2.5rem))] items-start gap-3 rounded-xl border border-border-subtle px-3.5 py-3 [--ll-stock:var(--ll-slip)] [app-region:no-drag] [-webkit-app-region:no-drag]"
          role="status"
        >
          <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-success" />
          <div className="min-w-0 flex-1">
            <p
              className="truncate text-[13px] leading-snug font-medium text-text-primary"
              title={activeTaskNotification.title}
            >
              {activeTaskNotification.title}
            </p>
            <p className="mt-0.5 flex items-center gap-1.5 text-xs leading-snug text-text-secondary">
              <span>Scheduled task finished</span>
              {queuedTaskCount > 0 ? (
                <span className="text-text-tertiary tabular-nums">+{queuedTaskCount} more</span>
              ) : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1 self-center">
            <Button
              ink={false}
              onClick={handleOpenTaskSession}
              size="xs"
              type="button"
              variant="default"
            >
              Open chat
            </Button>
            <Button
              ink={false}
              onClick={handleDismissTaskNotification}
              size="xs"
              type="button"
              variant="ghost"
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      <div ref={setSidebarToolbarHost} className="contents" />
      <WindowControls />
    </SidebarProvider>
  )
}

function App(): React.JSX.Element {
  const density = useReadingPreference('density')
  return (
    <InkProvider tier="lo" density={density}>
      <ReadingLayoutSync />
      <ProviderLibraryProvider>
        <TooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
          <AppContent />
        </TooltipProvider>
      </ProviderLibraryProvider>
    </InkProvider>
  )
}

export default App
