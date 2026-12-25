import {
  InkProvider,
  Separator,
  SidebarInset,
  SidebarProvider,
  Skeleton,
  TooltipProvider
} from '@mico/ui'
import { runPaperTransition } from '@renderer/utils/paper-transition'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { ChatMain } from './components/chat/chat-main'
import {
  ProviderLibraryProvider,
  useProviderLibraryActions
} from './components/providers/provider-library'
import { useReadingLayout } from './components/settings/appearances/reading-preferences'
import { type SettingsPage, settingsItems } from './components/settings/settings-catalog'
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

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]'
    )
  )
}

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

function SettingsMainSkeleton(): React.JSX.Element {
  return (
    <div aria-busy="true" className="paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="workspace-header-safe shrink-0 px-6 py-3 sm:px-8 sm:py-4">
        <div className="mx-auto flex w-full max-w-3xl items-start gap-3">
          <Skeleton className="mt-0.5 size-8 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-3.5 w-72 max-w-full" />
          </div>
        </div>
      </header>
      <Separator className="opacity-50" variant="pencil" />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          <div className="space-y-3 rounded-xl border border-border-hairline bg-surface-primary/60 p-5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
          <div className="space-y-3 rounded-xl border border-border-hairline bg-surface-primary/60 p-5">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
        </div>
      </div>
    </div>
  )
}

function AppContent(): React.JSX.Element {
  const workspace = useChatWorkspaceState()
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [activePage, setActivePage] = React.useState<'chat' | 'settings'>(readPersistedActivePage)
  const [settingsPage, setSettingsPage] = React.useState<SettingsPage>(readPersistedSettingsPage)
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

  React.useEffect(() => {
    const unsubscribe = window.api?.tasks?.onTriggered?.((event) => {
      if (event.sessionId) {
        activePageRef.current = 'chat'
        setActivePage('chat')
        workspace.session.selectConversation(event.sessionId)
      }
    })
    return () => {
      unsubscribe?.()
    }
  }, [workspace.session])

  const {
    startNewChat,
    selectConversation,
    activeConversation,
    refreshProjects,
    refreshCapabilities,
    activeSession
  } = workspace.session
  const leaveSettings = React.useCallback(
    async (changePage: () => void): Promise<void> => {
      pendingExitActionRef.current = changePage
      if (leavingSettingsRef.current) return
      leavingSettingsRef.current = true
      try {
        // Every settings exit observes the same draft and workspace snapshot boundary.
        await commitProviderDrafts()
        if (!activeSession) void refreshCapabilities().catch(() => undefined)
        await refreshProjects().catch(() => undefined)
        const nextAction = pendingExitActionRef.current
        pendingExitActionRef.current = null
        activePageRef.current = 'chat'
        if (nextAction) runPaperTransition('settings', nextAction)
      } finally {
        pendingExitActionRef.current = null
        leavingSettingsRef.current = false
      }
    },
    [activeSession, commitProviderDrafts, refreshCapabilities, refreshProjects]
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
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return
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
    (page: SettingsPage): void => {
      if (activePageRef.current === 'settings') {
        if (page === settingsPage) return
        React.startTransition(() => {
          setSettingsPage(page)
        })
        return
      }

      activePageRef.current = 'settings'
      runPaperTransition('settings', () => {
        setSettingsPage(page)
        setActivePage('settings')
      })
    },
    [settingsPage]
  )

  // Keep every sidebar selection on the same conversation handoff path.
  const activeConversationId = activeConversation?.id ?? null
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

  return (
    <SidebarProvider
      className="home-workspace"
      data-platform={window.api.windowControls.platform}
      resize={sidebarResize}
    >
      <div aria-hidden="true" className="home-workspace__titlebar" />
      <AppSidebar
        awaitingApprovalIds={workspace.awaitingApprovalIds}
        compactingConversationIds={workspace.compactions.compactingConversationIds}
        activeConversationId={workspace.session.activeConversation?.id ?? null}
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
          <React.Suspense fallback={<SettingsMainSkeleton />}>
            <SettingsMain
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
            session={workspace.session}
            responses={workspace.responses}
            compactions={workspace.compactions}
          />
        )}
      </SidebarInset>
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
