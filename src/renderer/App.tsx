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
import { useReadingLayout } from './components/settings/appearances/reading-preferences'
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

const SettingsMain = React.lazy(() => import('./components/settings/settings-main'))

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

function AppContent(): React.JSX.Element {
  const workspace = useChatWorkspaceState()
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [activePage, setActivePage] = React.useState<'chat' | 'settings'>(readPersistedActivePage)
  const [settingsPage, setSettingsPage] = React.useState<SettingsPage>(readPersistedSettingsPage)
  const [settingsTarget, setSettingsTarget] = React.useState<SettingsDeepHit | null>(null)
  const [taskNotification, setTaskNotification] = React.useState<{
    title: string
    sessionId: string
  } | null>(null)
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
    if (!event.sessionId) return
    setTaskNotification({ title: event.title, sessionId: event.sessionId })
    // Opening the notification also adopts the summary if the initial refresh failed.
    void registerTaskConversation(event.sessionId).catch(() => undefined)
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
      // Conversation switches run synchronously via runPaperTransition('conversation', ...)
      // so rapid clicks never wait on a view transition.
      runPaperTransition('conversation', () => selectConversation(conversationId, options), {
        skip: activeConversationId === conversationId || options?.focusComposer === false
      })
    },
    [activeConversationId, leaveSettings, selectConversation]
  )

  const handleAnchorConsumed = React.useCallback((): void => {
    setSettingsTarget(null)
  }, [])

  const handleOpenTaskSession = React.useCallback((): void => {
    if (!taskNotification) return
    const { sessionId } = taskNotification
    setTaskNotification(null)
    if (activePageRef.current === 'settings') {
      void leaveSettings(() => {
        setActivePage('chat')
        selectConversation(sessionId)
      })
      return
    }
    selectConversation(sessionId)
  }, [leaveSettings, selectConversation, taskNotification])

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
              contextMeasurement={workspace.responses.contextMeasurement}
              activeConversationId={activeConversationId}
              initialProjectId={workspace.session.activeProject?.id}
              onNavigatePage={handleSelectSettingsPage}
              onOpenSession={(sessionId) => handleSelectConversation(sessionId)}
            />
          </React.Suspense>
        ) : (
          <ChatMain
            onConfigureProvider={() => handleSelectSettingsPage('providers')}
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
      {taskNotification ? (
        <div
          aria-live="polite"
          className="fixed right-5 bottom-5 z-50 flex max-w-sm items-center gap-3 rounded-xl border border-border-default bg-surface-primary px-4 py-3 shadow-popover"
          role="status"
        >
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-text-primary wrap-anywhere">
            Scheduled task finished: <span className="font-medium">{taskNotification.title}</span>
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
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
              onClick={() => setTaskNotification(null)}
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
  const density = useReadingLayout()
  return (
    <InkProvider tier="lo" density={density}>
      <ProviderLibraryProvider>
        <TooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
          <AppContent />
        </TooltipProvider>
      </ProviderLibraryProvider>
    </InkProvider>
  )
}

export default App
