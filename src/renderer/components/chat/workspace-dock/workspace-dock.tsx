import type { ContextMeasurement } from '@mico/protocol'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import {
  COMPACT_TABS_WIDTH_THRESHOLD,
  COMPACT_UNBOUND_TABS_WIDTH_THRESHOLD,
  DEFAULT_WORKSPACE_DOCK_WIDTH,
  MAX_WORKSPACE_DOCK_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  MIN_WORKSPACE_DOCK_WIDTH,
  WIN32_HEADER_SAFE_RIGHT_PX,
  WORKSPACE_DOCK_WIDTH_STORAGE_KEY
} from '@renderer/lib'
import { type SubagentSessionSummary, useSessionSubagentSummary } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ChatAPI } from '@shared/ipc/contracts'
import * as React from 'react'
import { ContextProjectionWorkbench } from '../conversation/context-projection-inspector'
import type { ExternalStepSelection } from '../conversation/use-context-projections'
import { AgentsTab } from './agents-tab'
import { ChangesTab } from './changes-tab'
import type { ChatFileActivity } from './chat-file-activity'
import { FilesTab } from './files-tab'
import { PlanTab } from './plan-tab'
import { TerminalTab } from './terminal-tab'
import { useWorkspaceDockDiagnostics } from './use-workspace-dock-diagnostics'
import { useWorkspaceDockResize } from './use-workspace-dock-resize'
import { WorkspaceDockHeader } from './workspace-dock-header'
import {
  computeContextBudgetPct,
  type DesktopPlatform,
  type DockTabButtonRefs,
  parseDesktopPlatform,
  readInitialDesktopPlatform,
  readShortcutDigitIndex,
  WORKSPACE_DOCK_TABS,
  type WorkspaceDockTab
} from './workspace-dock-helpers'

interface WorkspaceDockCssStyle extends React.CSSProperties {
  readonly '--workspace-dock-width': string
}

interface WorkspaceDockProps {
  agentChat?: { expanded: boolean; toggle: () => void }
  sessionId: string
  projectId: string | null
  projectRootPath: string | null
  messages: readonly MicoUIMessage[]
  fileActivity: ChatFileActivity
  blockerCount: number
  terminalRunningCount?: number
  onTerminalRunningCountChange?: (count: number) => void
  subagentSummary?: SubagentSessionSummary
  onRespondApproval?: ChatAPI['respondToPermission']
  activeTab: WorkspaceDockTab
  onTabChange: (tab: WorkspaceDockTab) => void
  contextMeasurement?: ContextMeasurement
  isResponding?: boolean
  externalSelection?: ExternalStepSelection | null
  onCompact?: () => void
  canCompact?: boolean
  onOpenExternalFile?: (relativePath: string) => void
  externalEditorLabel?: string
  onOpenExternalTerminal?: () => void
  externalTerminalLabel?: string
  availableWidth?: number
  isNarrowViewport: boolean
  open: boolean
  onClose: () => void
}

interface ScopedSelectedFile {
  readonly sessionId: string
  readonly path: string | null
}

function WorkspaceDock({
  agentChat,
  sessionId,
  projectId,
  projectRootPath,
  messages,
  fileActivity,
  blockerCount,
  terminalRunningCount = 0,
  onTerminalRunningCountChange,
  subagentSummary,
  onRespondApproval,
  activeTab,
  onTabChange,
  contextMeasurement,
  isResponding = false,
  externalSelection,
  onCompact,
  canCompact = false,
  onOpenExternalFile,
  externalEditorLabel,
  onOpenExternalTerminal,
  externalTerminalLabel,
  availableWidth,
  isNarrowViewport,
  open,
  onClose
}: WorkspaceDockProps): React.JSX.Element | null {
  const idPrefix = React.useId()
  const {
    effectiveWidth,
    maxAllowedWidth,
    expanded,
    isResizing,
    handleToggleExpand,
    handleSashPointerDown,
    handleSashDoubleClick,
    handleSashKeyDown
  } = useWorkspaceDockResize(availableWidth)

  const [domPlatform, setDomPlatform] = React.useState<DesktopPlatform | null>(
    readInitialDesktopPlatform
  )
  const [terminalEverOpened, setTerminalEverOpened] = React.useState(
    Boolean(projectId) && activeTab === 'terminal'
  )
  const fileScope = sessionId || `draft:${projectId ?? ''}`
  const [selectedFileState, setSelectedFileState] = React.useState<ScopedSelectedFile>(() => ({
    sessionId: fileScope,
    path: null
  }))

  const storeSubagentSummary = useSessionSubagentSummary(sessionId || null)
  const effectiveSubagentSummary = subagentSummary ?? storeSubagentSummary

  const visibleTabs = React.useMemo(
    () =>
      WORKSPACE_DOCK_TABS.filter(({ id }) => {
        if (id === 'agents' || id === 'plan') return Boolean(sessionId)
        if (id === 'files' || id === 'terminal') return Boolean(projectId)
        return true
      }),
    [projectId, sessionId]
  )

  const resolvedActiveTab: WorkspaceDockTab = React.useMemo(() => {
    if (visibleTabs.some((tab) => tab.id === activeTab)) return activeTab
    return visibleTabs[0]?.id ?? 'changes'
  }, [activeTab, visibleTabs])

  if (projectId && resolvedActiveTab === 'terminal' && !terminalEverOpened) {
    setTerminalEverOpened(true)
  }

  const { sessionDiagnostics, handleDiagnosticsChange, refreshDiagnostics } =
    useWorkspaceDockDiagnostics({
      sessionId,
      messageCount: messages.length,
      isResponding,
      open,
      resolvedActiveTab
    })

  const asideRef = React.useRef<HTMLElement | null>(null)
  const tabRefs = React.useRef<DockTabButtonRefs>({
    changes: null,
    files: null,
    terminal: null,
    agents: null,
    plan: null,
    context: null
  })
  const prevDesktopOpenRef = React.useRef(false)

  const platform = domPlatform ?? parseDesktopPlatform(getDesktopApi()?.windowControls?.platform)
  const isWin32 = platform === 'win32'
  const panelWidth = agentChat?.expanded ? availableWidth || window.innerWidth : effectiveWidth
  const effectiveTabStripWidth = isNarrowViewport
    ? Math.min(576, (availableWidth ?? window.innerWidth) * 0.94)
    : panelWidth - (isWin32 ? WIN32_HEADER_SAFE_RIGHT_PX : 0)
  // Reserve padding, the action gap and the fixed expand/close controls.
  const stripWidth = effectiveTabStripWidth - (isNarrowViewport ? 56 : isWin32 ? 78 : 88)
  const compactTabsThreshold = !projectId
    ? COMPACT_UNBOUND_TABS_WIDTH_THRESHOLD
    : visibleTabs.length >= 6
      ? COMPACT_TABS_WIDTH_THRESHOLD + 56
      : COMPACT_TABS_WIDTH_THRESHOLD
  const isIconOnlyTabs = effectiveTabStripWidth < compactTabsThreshold
  const selectedFilePath = selectedFileState.sessionId === fileScope ? selectedFileState.path : null
  const contextBudgetPct = computeContextBudgetPct(contextMeasurement)
  const desktopOpen = open && !isNarrowViewport

  // Sync platform from any ancestor [data-platform] attribute after commit (e.g. Win32 safe zone).
  React.useLayoutEffect(() => {
    const ancestorPlatform = parseDesktopPlatform(
      asideRef.current?.closest('[data-platform]')?.getAttribute('data-platform') ??
        document.querySelector('[data-platform]')?.getAttribute('data-platform')
    )
    setDomPlatform((prev) => (prev === ancestorPlatform ? prev : ancestorPlatform))
  }, [open, isNarrowViewport])

  // Keep parent tab state aligned when workspace unbinding hides Files/Terminal.
  React.useEffect(() => {
    if (resolvedActiveTab !== activeTab) {
      onTabChange(resolvedActiveTab)
    }
  }, [activeTab, onTabChange, resolvedActiveTab])

  const shortcutTarget = React.useRef<WorkspaceDockTab | null>(null)
  React.useLayoutEffect(() => {
    if (shortcutTarget.current === resolvedActiveTab) {
      tabRefs.current[resolvedActiveTab]?.focus()
      shortcutTarget.current = null
    }
  }, [resolvedActiveTab])

  // Keep shortcut numbers stable even when a panel moves into the overflow menu.
  React.useEffect(() => {
    if (!open) return

    const handleWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      const matchesModifiers =
        platform === 'darwin'
          ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
          : platform === 'win32' || platform === 'linux'
            ? event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey
            : event.altKey && !event.shiftKey && event.metaKey !== event.ctrlKey
      if (!matchesModifiers) return

      const digitIndex = readShortcutDigitIndex(event)
      if (digitIndex === null || digitIndex >= visibleTabs.length) return
      const targetTab = visibleTabs[digitIndex]
      if (!targetTab) return

      event.preventDefault()
      shortcutTarget.current = tabRefs.current[targetTab.id] ? null : targetTab.id
      onTabChange(targetTab.id)
      tabRefs.current[targetTab.id]?.focus()
    }

    window.addEventListener('keydown', handleWindowKeyDown)
    return () => window.removeEventListener('keydown', handleWindowKeyDown)
  }, [onTabChange, open, platform, visibleTabs])

  // Move focus into the desktop sidebar container when it opens so Escape works immediately.
  React.useEffect(() => {
    const wasOpen = prevDesktopOpenRef.current
    prevDesktopOpenRef.current = desktopOpen
    if (!wasOpen && desktopOpen) {
      asideRef.current?.focus()
    }
  }, [desktopOpen])

  const handleRegisterTabRef = React.useCallback(
    (tab: WorkspaceDockTab, node: HTMLButtonElement | null): void => {
      tabRefs.current[tab] = node
    },
    []
  )

  const handleSelectFilePath = React.useCallback(
    (path: string | null): void => {
      setSelectedFileState({ sessionId: fileScope, path })
    },
    [fileScope]
  )

  const handleJumpToFile = React.useCallback(
    (relativePath: string): void => {
      setSelectedFileState({ sessionId: fileScope, path: relativePath })
      onTabChange('files')
    },
    [onTabChange, fileScope]
  )

  const handleTabListKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      // Moving focus must not start a terminal. Native button activation handles Enter and Space.
      const availableTabs = visibleTabs.filter((tab) => tabRefs.current[tab.id])
      const currentIndex = availableTabs.findIndex(
        (tab) => tabRefs.current[tab.id] === event.target
      )
      if (currentIndex < 0) return

      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % availableTabs.length
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + availableTabs.length) % availableTabs.length
      } else if (event.key === 'Home') {
        nextIndex = 0
      } else if (event.key === 'End') {
        nextIndex = availableTabs.length - 1
      }

      if (nextIndex === null) return
      event.preventDefault()
      const nextTab = availableTabs[nextIndex].id
      tabRefs.current[nextTab]?.focus()
    },
    [visibleTabs]
  )

  const handleAsideKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLElement>): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
      // Keep Escape inside interactive terminal sessions (e.g. vim, shell vi-mode).
      if (event.target instanceof Element && event.target.closest('.xterm')) return
      event.preventDefault()
      onClose()
    },
    [onClose]
  )

  const panelId = `${idPrefix}-panel`
  const getTabId = (tab: WorkspaceDockTab): string => `${idPrefix}-tab-${tab}`

  const dockContent = (
    <div className="workspace-dock-surface flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <WorkspaceDockHeader
        blockerCount={blockerCount}
        contextBudgetPct={contextBudgetPct}
        editedCount={fileActivity.editedFiles.length}
        expanded={agentChat?.expanded ?? expanded}
        getTabId={getTabId}
        isIconOnlyTabs={isIconOnlyTabs}
        isNarrowViewport={isNarrowViewport}
        panelId={panelId}
        platform={platform}
        resolvedActiveTab={resolvedActiveTab}
        stripWidth={stripWidth}
        subagentSummary={effectiveSubagentSummary}
        terminalRunningCount={terminalRunningCount}
        visibleTabs={visibleTabs}
        onClose={onClose}
        onRegisterTabRef={handleRegisterTabRef}
        onTabChange={onTabChange}
        onTabListKeyDown={handleTabListKeyDown}
        onToggleExpand={agentChat?.toggle ?? handleToggleExpand}
      />

      <div
        aria-labelledby={getTabId(resolvedActiveTab)}
        className="workspace-dock-panel flex min-h-0 flex-1 flex-col overflow-hidden"
        id={panelId}
        role="tabpanel"
      >
        {projectId && terminalEverOpened ? (
          <div
            aria-hidden={resolvedActiveTab !== 'terminal' ? true : undefined}
            className={
              resolvedActiveTab === 'terminal'
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : 'hidden'
            }
          >
            <TerminalTab
              active={open && resolvedActiveTab === 'terminal'}
              externalTerminalLabel={externalTerminalLabel}
              projectId={projectId}
              onOpenExternalTerminal={onOpenExternalTerminal}
              onRunningCountChange={onTerminalRunningCountChange}
            />
          </div>
        ) : null}

        <React.Activity
          key={`changes:${fileScope}`}
          mode={resolvedActiveTab === 'changes' ? 'visible' : 'hidden'}
        >
          <ChangesTab
            activity={fileActivity}
            isResponding={isResponding}
            messages={messages}
            projectId={projectId}
            projectRootPath={projectRootPath}
            onSelectFile={handleJumpToFile}
          />
        </React.Activity>
        {projectId && (
          <React.Activity
            key={`files:${fileScope}`}
            mode={resolvedActiveTab === 'files' ? 'visible' : 'hidden'}
          >
            <FilesTab
              dockWidth={isNarrowViewport ? undefined : effectiveWidth}
              externalEditorLabel={externalEditorLabel}
              isResponding={isResponding}
              projectId={projectId}
              projectRootPath={projectRootPath}
              selectedFilePath={selectedFilePath}
              touchedPaths={fileActivity.touchedPaths}
              onOpenExternalFile={onOpenExternalFile}
              onSelectFilePath={handleSelectFilePath}
            />
          </React.Activity>
        )}
        {resolvedActiveTab === 'agents' ? (
          <AgentsTab
            active={open && resolvedActiveTab === 'agents'}
            dockWidth={isNarrowViewport ? undefined : panelWidth}
            expanded={Boolean(agentChat?.expanded)}
            isResponding={isResponding}
            sessionId={sessionId}
            onMainChat={onClose}
            onRespondApproval={onRespondApproval}
          />
        ) : resolvedActiveTab === 'plan' ? (
          <PlanTab
            diagnostics={sessionDiagnostics}
            onRefreshDiagnostics={refreshDiagnostics}
            isResponding={isResponding}
            messages={messages}
            sessionId={sessionId}
            onSelectFile={handleJumpToFile}
          />
        ) : resolvedActiveTab === 'context' ? (
          <ContextProjectionWorkbench
            canCompact={canCompact}
            contextMeasurement={contextMeasurement}
            embedded
            externalSelection={externalSelection}
            isResponding={isResponding}
            sessionId={sessionId}
            onClose={onClose}
            onCompact={onCompact}
            onDiagnosticsChange={handleDiagnosticsChange}
          />
        ) : null}
      </div>
    </div>
  )

  if (!isNarrowViewport) {
    if (!open) return null

    const asideStyle: WorkspaceDockCssStyle = {
      '--workspace-dock-width': agentChat?.expanded ? '100%' : `${effectiveWidth}px`
    }

    return (
      <aside
        ref={asideRef}
        aria-label="Workspace inspector"
        className="workspace-dock-aside workspace-dock-surface relative flex shrink-0 flex-col overflow-hidden border-l border-border-hairline focus:outline-none"
        data-resizing={isResizing ? 'true' : undefined}
        style={asideStyle}
        tabIndex={-1}
        onKeyDown={handleAsideKeyDown}
      >
        <div
          aria-label="Resize workspace panel"
          hidden={agentChat?.expanded}
          aria-orientation="vertical"
          aria-valuemax={maxAllowedWidth}
          aria-valuemin={MIN_WORKSPACE_DOCK_WIDTH}
          aria-valuenow={effectiveWidth}
          className="workspace-dock-sash"
          role="separator"
          tabIndex={0}
          onDoubleClick={handleSashDoubleClick}
          onKeyDown={handleSashKeyDown}
          onPointerDown={handleSashPointerDown}
        />
        {dockContent}
      </aside>
    )
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <SheetContent
        className="flex w-[min(36rem,94vw)] flex-col gap-0 p-0 sm:max-w-[36rem] md:hidden motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
        ink={false}
        showCloseButton={false}
        side="right"
      >
        <SheetTitle className="sr-only">Workspace inspector</SheetTitle>
        <SheetDescription className="sr-only">
          Inspect session changes, workspace files, interactive terminal, delegated subagents, task
          plan, and context projections.
        </SheetDescription>
        {dockContent}
      </SheetContent>
    </Sheet>
  )
}

export type { WorkspaceDockProps, WorkspaceDockTab }
export {
  COMPACT_TABS_WIDTH_THRESHOLD,
  DEFAULT_WORKSPACE_DOCK_WIDTH,
  MAX_WORKSPACE_DOCK_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  MIN_WORKSPACE_DOCK_WIDTH,
  WORKSPACE_DOCK_WIDTH_STORAGE_KEY,
  WorkspaceDock
}
