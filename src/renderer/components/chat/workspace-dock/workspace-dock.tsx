import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import {
  EnsureTooltipProvider,
  IconTooltipButton,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import {
  FileDiffIcon,
  FolderTreeIcon,
  ListChecksIcon,
  Maximize2Icon,
  Minimize2Icon,
  TerminalIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { ContextProjectionWorkbench } from '../conversation/context-projection-inspector'
import type { ExternalStepSelection } from '../conversation/use-context-projections'
import { ChangesTab } from './changes-tab'
import type { ChatFileActivity } from './chat-file-activity'
import { FilesTab } from './files-tab'
import { PlanTab } from './plan-tab'
import { TerminalTab } from './terminal-tab'

const MIN_CHAT_COLUMN_WIDTH = 340
const MIN_WORKSPACE_DOCK_WIDTH = 280
const DEFAULT_WORKSPACE_DOCK_WIDTH = 440
const MAX_WORKSPACE_DOCK_WIDTH = 760
const COMPACT_TABS_WIDTH_THRESHOLD = 430
const WORKSPACE_DOCK_WIDTH_STORAGE_KEY = 'mico.workspaceDock.width'
const KEYBOARD_RESIZE_STEP = 24
const CONTEXT_TAB_RING_RADIUS = 5.5
const CONTEXT_TAB_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_TAB_RING_RADIUS

type WorkspaceDockTab = 'changes' | 'files' | 'terminal' | 'plan' | 'context'

interface WorkspaceDockCssStyle extends React.CSSProperties {
  readonly '--workspace-dock-width': string
}

interface WorkspaceDockProps {
  sessionId: string
  projectId: string | null
  projectRootPath: string | null
  messages: readonly MicoUIMessage[]
  fileActivity: ChatFileActivity
  blockerCount: number
  terminalRunningCount?: number
  onTerminalRunningCountChange?: (count: number) => void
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

interface DockTabButtonRefs {
  changes: HTMLButtonElement | null
  files: HTMLButtonElement | null
  terminal: HTMLButtonElement | null
  plan: HTMLButtonElement | null
  context: HTMLButtonElement | null
}

interface ScopedSelectedFile {
  readonly sessionId: string
  readonly path: string | null
}

interface ScopedDiagnostics {
  readonly sessionId: string
  readonly report: SessionDiagnostics | null
}

interface DragResizeSession {
  readonly startX: number
  readonly startWidth: number
  latestWidth: number
}

interface WorkspaceDockTabDefinition {
  readonly id: WorkspaceDockTab
  readonly label: string
}

const WORKSPACE_DOCK_TABS: readonly WorkspaceDockTabDefinition[] = [
  { id: 'changes', label: 'Changes' },
  { id: 'files', label: 'Files' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'plan', label: 'Plan' },
  { id: 'context', label: 'Context' }
]

function clampDockWidth(width: number, maxWidth: number = MAX_WORKSPACE_DOCK_WIDTH): number {
  const upper = Math.max(MIN_WORKSPACE_DOCK_WIDTH, Math.min(MAX_WORKSPACE_DOCK_WIDTH, maxWidth))
  return Math.max(MIN_WORKSPACE_DOCK_WIDTH, Math.min(upper, Math.round(width)))
}

function getMaxAllowedDockWidth(availableWidth?: number): number {
  if (availableWidth && availableWidth > 0) {
    return Math.max(
      MIN_WORKSPACE_DOCK_WIDTH,
      Math.min(MAX_WORKSPACE_DOCK_WIDTH, Math.floor(availableWidth - MIN_CHAT_COLUMN_WIDTH))
    )
  }
  return MAX_WORKSPACE_DOCK_WIDTH
}

function getDynamicMaxDockWidth(availableWidth?: number): number {
  if (availableWidth && availableWidth > 0) {
    return getMaxAllowedDockWidth(availableWidth)
  }
  const viewportWidth = window.innerWidth || MAX_WORKSPACE_DOCK_WIDTH * 2
  return Math.max(
    MIN_WORKSPACE_DOCK_WIDTH,
    Math.min(MAX_WORKSPACE_DOCK_WIDTH, Math.floor(viewportWidth * 0.55))
  )
}

function getExpandedDockWidth(maxAllowedWidth: number, availableWidth?: number): number {
  const referenceWidth =
    availableWidth && availableWidth > 0
      ? availableWidth
      : window.innerWidth || MAX_WORKSPACE_DOCK_WIDTH * 2
  return clampDockWidth(Math.max(560, Math.floor(referenceWidth * 0.55)), maxAllowedWidth)
}

function readStoredDockWidth(): number {
  try {
    const raw = window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)
    if (!raw) return DEFAULT_WORKSPACE_DOCK_WIDTH
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed)) return DEFAULT_WORKSPACE_DOCK_WIDTH
    return clampDockWidth(parsed)
  } catch {
    return DEFAULT_WORKSPACE_DOCK_WIDTH
  }
}

function writeStoredDockWidth(width: number): void {
  try {
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, String(clampDockWidth(width)))
  } catch {
    // Ignore storage failures in restricted or read-only browser contexts.
  }
}

function ContextTabRing({
  contextMeasurement
}: {
  readonly contextMeasurement?: ContextMeasurement
}): React.JSX.Element {
  const budget = contextMeasurement?.applicationInputBudgetTokens
  const budgetPct =
    contextMeasurement && budget && budget > 0
      ? Math.round((contextMeasurement.estimatedInputTokens * 100) / budget)
      : null
  const clampedPct = budgetPct !== null ? Math.max(0, Math.min(100, budgetPct)) : 0
  const strokeDashoffset = CONTEXT_TAB_RING_CIRCUMFERENCE * (1 - clampedPct / 100)
  const progressClass =
    budgetPct !== null && budgetPct >= 95
      ? 'text-destructive'
      : budgetPct !== null && budgetPct >= 80
        ? 'text-warning'
        : 'text-current'

  return (
    <svg
      aria-hidden="true"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      viewBox="0 0 16 16"
    >
      <circle
        className="opacity-35"
        cx="8"
        cy="8"
        r={CONTEXT_TAB_RING_RADIUS}
        stroke="currentColor"
        strokeWidth="1.75"
      />
      {clampedPct > 0 && (
        <circle
          className={progressClass}
          cx="8"
          cy="8"
          r={CONTEXT_TAB_RING_RADIUS}
          stroke="currentColor"
          strokeDasharray={CONTEXT_TAB_RING_CIRCUMFERENCE}
          strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          strokeWidth="1.75"
        />
      )}
    </svg>
  )
}

function renderCompactTabIcon(
  tabId: WorkspaceDockTab,
  contextMeasurement?: ContextMeasurement
): React.JSX.Element {
  switch (tabId) {
    case 'changes':
      return <FileDiffIcon aria-hidden="true" className="size-3.5" />
    case 'files':
      return <FolderTreeIcon aria-hidden="true" className="size-3.5" />
    case 'terminal':
      return <TerminalIcon aria-hidden="true" className="size-3.5" />
    case 'plan':
      return <ListChecksIcon aria-hidden="true" className="size-3.5" />
    case 'context':
      return <ContextTabRing contextMeasurement={contextMeasurement} />
  }
}

function WorkspaceDock({
  sessionId,
  projectId,
  projectRootPath,
  messages,
  fileActivity,
  blockerCount,
  terminalRunningCount = 0,
  onTerminalRunningCountChange,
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
  const [width, setWidth] = React.useState<number>(readStoredDockWidth)
  const [expanded, setExpanded] = React.useState(false)
  const [restoreWidth, setRestoreWidth] = React.useState<number>(DEFAULT_WORKSPACE_DOCK_WIDTH)
  const [isResizing, setIsResizing] = React.useState(false)
  const [terminalEverOpened, setTerminalEverOpened] = React.useState(activeTab === 'terminal')
  const [selectedFileState, setSelectedFileState] = React.useState<ScopedSelectedFile>(() => ({
    sessionId,
    path: null
  }))
  const [diagnosticsState, setDiagnosticsState] = React.useState<ScopedDiagnostics>(() => ({
    sessionId,
    report: null
  }))

  if (activeTab === 'terminal' && !terminalEverOpened) {
    setTerminalEverOpened(true)
  }

  const dragSessionRef = React.useRef<DragResizeSession | null>(null)
  const asideRef = React.useRef<HTMLElement | null>(null)
  const tabRefs = React.useRef<DockTabButtonRefs>({
    changes: null,
    files: null,
    terminal: null,
    plan: null,
    context: null
  })
  const prevDesktopOpenRef = React.useRef(false)

  const maxAllowedWidth = getMaxAllowedDockWidth(availableWidth)
  const effectiveWidth = clampDockWidth(width, maxAllowedWidth)
  const isIconOnlyTabs = !isNarrowViewport && effectiveWidth < COMPACT_TABS_WIDTH_THRESHOLD
  const selectedFilePath = selectedFileState.sessionId === sessionId ? selectedFileState.path : null
  const sessionDiagnostics =
    diagnosticsState.sessionId === sessionId ? diagnosticsState.report : null

  const desktopOpen = open && !isNarrowViewport

  // Move focus into the desktop sidebar container when it opens so Escape works immediately
  // without opening a tooltip on the active icon tab or dropping focus on width recalculation.
  React.useEffect(() => {
    const wasOpen = prevDesktopOpenRef.current
    prevDesktopOpenRef.current = desktopOpen
    if (!wasOpen && desktopOpen) {
      asideRef.current?.focus()
    }
  }, [desktopOpen])

  // Track pointer dragging globally while resizing so fast cursor travel stays smooth.
  React.useEffect(() => {
    if (!isResizing) return

    const previousUserSelect = document.body.style.userSelect
    const previousCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    const handlePointerMove = (event: PointerEvent): void => {
      const drag = dragSessionRef.current
      if (!drag) return
      const deltaX = drag.startX - event.clientX
      const nextWidth = clampDockWidth(
        drag.startWidth + deltaX,
        getDynamicMaxDockWidth(availableWidth)
      )
      drag.latestWidth = nextWidth
      setWidth(nextWidth)
    }

    const finishDrag = (): void => {
      const drag = dragSessionRef.current
      dragSessionRef.current = null
      setIsResizing(false)
      setExpanded(false)
      if (drag) {
        writeStoredDockWidth(drag.latestWidth)
      }
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)

    return () => {
      document.body.style.userSelect = previousUserSelect
      document.body.style.cursor = previousCursor
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [availableWidth, isResizing])

  const handleSelectFilePath = React.useCallback(
    (path: string | null): void => {
      setSelectedFileState({ sessionId, path })
    },
    [sessionId]
  )

  const handleJumpToFile = React.useCallback(
    (relativePath: string): void => {
      setSelectedFileState({ sessionId, path: relativePath })
      onTabChange('files')
    },
    [onTabChange, sessionId]
  )

  const handleDiagnosticsChange = React.useCallback(
    (report: SessionDiagnostics | undefined): void => {
      setDiagnosticsState({ sessionId, report: report ?? null })
    },
    [sessionId]
  )

  const handleToggleExpand = React.useCallback((): void => {
    if (expanded) {
      const restored = clampDockWidth(restoreWidth, maxAllowedWidth)
      setWidth(restored)
      setExpanded(false)
      writeStoredDockWidth(restored)
      return
    }
    const expandedWidth = getExpandedDockWidth(maxAllowedWidth, availableWidth)
    setRestoreWidth(effectiveWidth)
    setWidth(expandedWidth)
    setExpanded(true)
    writeStoredDockWidth(expandedWidth)
  }, [availableWidth, effectiveWidth, expanded, maxAllowedWidth, restoreWidth])

  const handleSashPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dragSessionRef.current = {
        startX: event.clientX,
        startWidth: effectiveWidth,
        latestWidth: effectiveWidth
      }
      setIsResizing(true)
    },
    [effectiveWidth]
  )

  const handleSashDoubleClick = React.useCallback((): void => {
    const resetWidth = clampDockWidth(DEFAULT_WORKSPACE_DOCK_WIDTH, maxAllowedWidth)
    setWidth(resetWidth)
    setExpanded(false)
    writeStoredDockWidth(resetWidth)
  }, [maxAllowedWidth])

  const handleSashKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        const nextWidth = clampDockWidth(effectiveWidth + KEYBOARD_RESIZE_STEP, maxAllowedWidth)
        setWidth(nextWidth)
        setExpanded(false)
        writeStoredDockWidth(nextWidth)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        const nextWidth = clampDockWidth(effectiveWidth - KEYBOARD_RESIZE_STEP, maxAllowedWidth)
        setWidth(nextWidth)
        setExpanded(false)
        writeStoredDockWidth(nextWidth)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        const resetWidth = clampDockWidth(DEFAULT_WORKSPACE_DOCK_WIDTH, maxAllowedWidth)
        setWidth(resetWidth)
        setExpanded(false)
        writeStoredDockWidth(resetWidth)
      }
    },
    [effectiveWidth, maxAllowedWidth]
  )

  const handleTabListKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      const currentIndex = WORKSPACE_DOCK_TABS.findIndex((tab) => tab.id === activeTab)
      if (currentIndex < 0) return

      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % WORKSPACE_DOCK_TABS.length
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + WORKSPACE_DOCK_TABS.length) % WORKSPACE_DOCK_TABS.length
      } else if (event.key === 'Home') {
        nextIndex = 0
      } else if (event.key === 'End') {
        nextIndex = WORKSPACE_DOCK_TABS.length - 1
      }

      if (nextIndex === null) return
      event.preventDefault()
      const nextTab = WORKSPACE_DOCK_TABS[nextIndex].id
      onTabChange(nextTab)
      tabRefs.current[nextTab]?.focus()
    },
    [activeTab, onTabChange]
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
  const editedCount = fileActivity.editedFiles.length

  const dockContent = (
    <div className="workspace-dock-surface flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
        <div className="workspace-dock-header flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-2.5">
          <div
            aria-label="Workspace panels"
            className={cn(
              'flex min-w-0 flex-1 gap-0.5',
              isIconOnlyTabs ? 'items-center' : 'items-stretch'
            )}
            data-tab-layout={isIconOnlyTabs ? 'icon' : 'label'}
            role="tablist"
            onKeyDown={handleTabListKeyDown}
          >
            {WORKSPACE_DOCK_TABS.map((tab) => {
              const selected = activeTab === tab.id
              const planAriaLabel =
                blockerCount > 0
                  ? `Plan (${blockerCount} ${blockerCount === 1 ? 'blocker' : 'blockers'})`
                  : 'Plan'
              const changesAriaLabel = editedCount > 0 ? `Changes (${editedCount})` : 'Changes'
              const compactAriaLabel =
                tab.id === 'plan'
                  ? planAriaLabel
                  : tab.id === 'changes'
                    ? changesAriaLabel
                    : tab.label

              return (
                <Tooltip
                  key={tab.id}
                  disableHoverableContent
                  open={isIconOnlyTabs ? undefined : false}
                >
                  <TooltipTrigger asChild>
                    <button
                      ref={(node) => {
                        tabRefs.current[tab.id] = node
                      }}
                      aria-controls={panelId}
                      aria-label={
                        isIconOnlyTabs
                          ? compactAriaLabel
                          : tab.id === 'plan' && blockerCount > 0
                            ? planAriaLabel
                            : undefined
                      }
                      aria-selected={selected}
                      className={cn(
                        isIconOnlyTabs
                          ? 'relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none'
                          : 'relative inline-flex h-12 shrink-0 cursor-pointer items-center gap-1.5 px-2 text-xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none',
                        isIconOnlyTabs
                          ? selected
                            ? 'text-text-primary'
                            : 'text-text-tertiary hover:bg-surface-hover hover:text-text-primary'
                          : selected
                            ? 'font-medium text-text-primary'
                            : 'font-normal text-text-tertiary hover:text-text-secondary'
                      )}
                      id={getTabId(tab.id)}
                      role="tab"
                      tabIndex={selected ? 0 : -1}
                      type="button"
                      onClick={() => onTabChange(tab.id)}
                    >
                      {isIconOnlyTabs ? (
                        <>
                          {renderCompactTabIcon(tab.id, contextMeasurement)}
                          {tab.id === 'changes' && editedCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="absolute top-1 right-1 size-1.5 rounded-full bg-brand"
                            />
                          ) : null}
                          {tab.id === 'terminal' && terminalRunningCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                            />
                          ) : null}
                          {tab.id === 'plan' && blockerCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
                            />
                          ) : null}
                          {selected ? (
                            <span
                              aria-hidden="true"
                              className="absolute inset-x-1 -bottom-2.5 h-[2px] rounded-full bg-text-primary"
                            />
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span>{tab.label}</span>
                          {tab.id === 'changes' && editedCount > 0 ? (
                            <span className="text-[11px] tabular-nums text-text-tertiary">
                              {editedCount}
                            </span>
                          ) : null}
                          {tab.id === 'terminal' && terminalRunningCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full bg-success"
                            />
                          ) : null}
                          {tab.id === 'plan' && blockerCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full bg-destructive"
                            />
                          ) : null}
                          {selected ? (
                            <span
                              aria-hidden="true"
                              className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-text-primary"
                            />
                          ) : null}
                        </>
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {compactAriaLabel}
                  </TooltipContent>
                </Tooltip>
              )
            })}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {!isNarrowViewport && (
              <IconTooltipButton
                className="size-7 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                icon={
                  expanded ? (
                    <Minimize2Icon aria-hidden="true" className="size-3.5" />
                  ) : (
                    <Maximize2Icon aria-hidden="true" className="size-3.5" />
                  )
                }
                ink={false}
                label={expanded ? 'Restore workspace panel width' : 'Expand workspace panel'}
                size="icon-sm"
                tooltip={expanded ? 'Restore panel width' : 'Expand panel'}
                tooltipSide="bottom"
                type="button"
                onClick={handleToggleExpand}
              />
            )}
            <IconTooltipButton
              className="size-7 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              icon={<XIcon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label="Close workspace panel"
              size="icon-sm"
              tooltip="Close workspace panel"
              tooltipSide="bottom"
              type="button"
              onClick={onClose}
            />
          </div>
        </div>
      </EnsureTooltipProvider>

      <div
        aria-labelledby={getTabId(activeTab)}
        className="workspace-dock-panel flex min-h-0 flex-1 flex-col overflow-hidden"
        id={panelId}
        role="tabpanel"
      >
        {terminalEverOpened ? (
          <div
            aria-hidden={activeTab !== 'terminal' ? true : undefined}
            className={
              activeTab === 'terminal' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'
            }
          >
            <TerminalTab
              active={open && activeTab === 'terminal'}
              externalTerminalLabel={externalTerminalLabel}
              projectId={projectId}
              onOpenExternalTerminal={onOpenExternalTerminal}
              onRunningCountChange={onTerminalRunningCountChange}
            />
          </div>
        ) : null}

        {activeTab === 'changes' ? (
          <ChangesTab
            activity={fileActivity}
            isResponding={isResponding}
            messages={messages}
            projectId={projectId}
            projectRootPath={projectRootPath}
            onSelectFile={handleJumpToFile}
          />
        ) : activeTab === 'files' ? (
          <FilesTab
            externalEditorLabel={externalEditorLabel}
            isResponding={isResponding}
            projectId={projectId}
            projectRootPath={projectRootPath}
            selectedFilePath={selectedFilePath}
            touchedPaths={fileActivity.touchedPaths}
            onOpenExternalFile={onOpenExternalFile}
            onSelectFilePath={handleSelectFilePath}
          />
        ) : activeTab === 'plan' ? (
          <PlanTab
            diagnostics={sessionDiagnostics}
            isResponding={isResponding}
            messages={messages}
            sessionId={sessionId}
            onSelectFile={handleJumpToFile}
          />
        ) : activeTab === 'context' ? (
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
      '--workspace-dock-width': `${effectiveWidth}px`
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
          Inspect session changes, workspace files, interactive terminal, task plan, and context
          projections.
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
