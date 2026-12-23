import { useReadingLayout } from './components/settings/appearances/reading-preferences'
import { InkProvider, SidebarInset, SidebarProvider, Spinner, TooltipProvider } from '@mico/ui'
import { runPaperTransition } from '@renderer/utils/paper-transition'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { ChatMain } from './components/chat/chat-main'
import {
  ProviderLibraryProvider,
  useProviderLibraryActions
} from './components/providers/provider-library'
import type { SettingsPage } from './components/settings/settings-main'
import { AppSidebar } from './components/sidebar/app-sidebar'
import {
  readPersistedSidebarWidth,
  SIDEBAR_RESIZE_BOUNDS
} from './components/sidebar/sidebar-width'
import { WindowControls } from './components/window-controls/window-controls'
import { useChatWorkspaceState } from './hooks/chat'
import { runLegacyStorageMigrations } from './hooks/use-preferences'

const SettingsMain = React.lazy(() => import('./components/settings/settings-main'))

function AppContent(): React.JSX.Element {
  const workspace = useChatWorkspaceState()
  const { commitProviderDrafts } = useProviderLibraryActions()
  const [activePage, setActivePage] = React.useState<'chat' | 'settings'>('chat')
  const [settingsPage, setSettingsPage] = React.useState<SettingsPage>('providers')
  const [sidebarResize] = React.useState(() => ({
    ...SIDEBAR_RESIZE_BOUNDS,
    defaultWidth: readPersistedSidebarWidth()
  }))
  const activePageRef = React.useRef<'chat' | 'settings'>(activePage)

  React.useEffect(() => {
    activePageRef.current = activePage
  }, [activePage])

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
  const handleOpenSettings = React.useCallback((): void => {
    if (activePageRef.current === 'settings') return

    activePageRef.current = 'settings'
    runPaperTransition('settings', () => setActivePage('settings'))
  }, [])

  const leaveSettings = React.useCallback(
    async (changePage: () => void): Promise<void> => {
      // Every settings exit observes the same draft and workspace snapshot boundary.
      await commitProviderDrafts()
      if (!activeSession) void refreshCapabilities().catch(() => undefined)
      await refreshProjects().catch(() => undefined)
      activePageRef.current = 'chat'
      runPaperTransition('settings', changePage)
    },
    [activeSession, commitProviderDrafts, refreshCapabilities, refreshProjects]
  )

  const handleBackFromSettings = React.useCallback(
    (): Promise<void> => leaveSettings(() => setActivePage('chat')),
    [leaveSettings]
  )

  const handleNewChat = React.useCallback((): void => {
    const start = (): void => {
      activePageRef.current = 'chat'
      setActivePage('chat')
      startNewChat()
    }
    if (activePage === 'settings') void leaveSettings(start)
    else start()
  }, [activePage, leaveSettings, startNewChat])

  // A sidebar project click starts that project's empty draft; the composer
  // mirrors the same workspace handoff whether leaving settings or not.
  const handleSelectProject = React.useCallback(
    (project: WorkspaceProject): void => {
      const start = (): void => {
        activePageRef.current = 'chat'
        setActivePage('chat')
        startNewChat(project)
      }
      if (activePage === 'settings') void leaveSettings(start)
      else start()
    },
    [activePage, leaveSettings, startNewChat]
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
      if (activePage === 'settings') {
        void leaveSettings(() => {
          setActivePage('chat')
          selectConversation(conversationId, options)
        })
        return
      }
      // Rename flows and active-conversation re-selections skip visual transition.
      runPaperTransition('conversation', () => selectConversation(conversationId, options), {
        skip: activeConversationId === conversationId || options?.focusComposer === false
      })
    },
    [activeConversationId, activePage, leaveSettings, selectConversation]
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
      />
      <SidebarInset
        aria-label="Main content"
        className="home-workspace__content"
        data-page={activePage}
      >
        {activePage === 'settings' ? (
          <React.Suspense
            fallback={
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <Spinner className="size-5 text-text-tertiary" />
              </div>
            }
          >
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
      <WindowControls />
    </SidebarProvider>
  )
}

function App(): React.JSX.Element {
  const density = useReadingLayout()
  return (
    <InkProvider tier="lo" density={density}>
      <ProviderLibraryProvider>
        <TooltipProvider delayDuration={500} skipDelayDuration={300}>
          <AppContent />
        </TooltipProvider>
      </ProviderLibraryProvider>
    </InkProvider>
  )
}

export default App
