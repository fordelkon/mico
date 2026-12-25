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
const COMPACT_UNBOUND_TABS_WIDTH_THRESHOLD = 360
const WIN32_HEADER_SAFE_RIGHT_PX = 124
const CONTEXT_BUDGET_BADGE_THRESHOLD = 70
const WORKSPACE_DOCK_WIDTH_STORAGE_KEY = 'mico.workspaceDock.width'
const KEYBOARD_RESIZE_STEP = 24
const CONTEXT_TAB_RING_RADIUS = 5.5
const CONTEXT_TAB_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_TAB_RING_RADIUS

type DesktopPlatform = 'darwin' | 'win32' | 'linux'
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

interface InFlightDiagnosticsRequest {
  readonly key: string
  readonly promise: Promise<SessionDiagnostics | null>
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

function parseDesktopPlatform(value: string | null | undefined): DesktopPlatform | null {
  if (value === 'darwin' || value === 'win32' || value === 'linux') {
    return value
  }
  return null
}

function readInitialDesktopPlatform(): DesktopPlatform | null {
  const domPlatform = parseDesktopPlatform(
    document.querySelector('[data-platform]')?.getAttribute('data-platform')
  )
  if (domPlatform) return domPlatform
  return parseDesktopPlatform(window.api?.windowControls?.platform)
}

function readShortcutDigitIndex(event: KeyboardEvent): number | null {
  if (event.code >= 'Digit1' && event.code <= 'Digit5') {
    return Number(event.code.slice(5)) - 1
  }
  if (event.key >= '1' && event.key <= '5') {
    return Number(event.key) - 1
  }
  return null
}

function formatTabShortcutHint(index: number, platform: DesktopPlatform | null): string {
  const digit = index + 1
  return platform === 'darwin' ? `⌘⌥${digit}` : `Ctrl+Alt+${digit}`
}

function computeContextBudgetPct(contextMeasurement?: ContextMeasurement): number | null {
  const budget = contextMeasurement?.applicationInputBudgetTokens
  if (!contextMeasurement || !budget || budget <= 0) return null
  return Math.round((contextMeasurement.estimatedInputTokens * 100) / budget)
}

function getContextBudgetToneClass(budgetPct: number | null): string {
  if (budgetPct !== null && budgetPct >= 95) return 'font-medium text-destructive'
  if (budgetPct !== null && budgetPct >= 80) return 'font-medium text-warning'
  return 'text-text-tertiary'
}

async function fetchSessionDiagnostics(sessionId: string): Promise<SessionDiagnostics | null> {
  const sessionsApi = window.api?.sessions
  if (sessionsApi?.diagnostics) {
    return sessionsApi.diagnostics(sessionId)
  }
  if (sessionsApi?.contextProjections) {
    const projections = await sessionsApi.contextProjections(sessionId)
    return projections.diagnostics
  }
  return null
}

function ContextTabRing({ budgetPct }: { readonly budgetPct: number | null }): React.JSX.Element {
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
  budgetPct: number | null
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
      return <ContextTabRing budgetPct={budgetPct} />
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
  const [diagnosticsState, setDiagnosticsState] = React.useState<ScopedDiagnostics>(() => ({
    sessionId,
    report: null
  }))
  const [diagnosticsRefreshNonce, setDiagnosticsRefreshNonce] = React.useState(0)

  const visibleTabs = React.useMemo(
    () =>
      WORKSPACE_DOCK_TABS.filter(({ id }) => {
        if (id === 'plan') return Boolean(sessionId)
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

  const dragSessionRef = React.useRef<DragResizeSession | null>(null)
  const asideRef = React.useRef<HTMLElement | null>(null)
  const diagnosticsRequestIdRef = React.useRef(0)
  const inFlightDiagnosticsRef = React.useRef<InFlightDiagnosticsRequest | null>(null)
  const prevDiagSessionIdRef = React.useRef(sessionId)
  const prevDiagMessageCountRef = React.useRef(messages.length)
  const prevDiagRespondingRef = React.useRef(isResponding)
  const tabRefs = React.useRef<DockTabButtonRefs>({
    changes: null,
    files: null,
    terminal: null,
    plan: null,
    context: null
  })
  const prevDesktopOpenRef = React.useRef(false)

  const platform = domPlatform ?? parseDesktopPlatform(window.api?.windowControls?.platform)
  const isWin32 = platform === 'win32'
  const maxAllowedWidth = getMaxAllowedDockWidth(availableWidth)
  const effectiveWidth = clampDockWidth(width, maxAllowedWidth)
  const effectiveTabStripWidth = effectiveWidth - (isWin32 ? WIN32_HEADER_SAFE_RIGHT_PX : 0)
  const compactTabsThreshold =
    visibleTabs.length < WORKSPACE_DOCK_TABS.length
      ? COMPACT_UNBOUND_TABS_WIDTH_THRESHOLD
      : COMPACT_TABS_WIDTH_THRESHOLD
  const isIconOnlyTabs = !isNarrowViewport && effectiveTabStripWidth < compactTabsThreshold
  const selectedFilePath = selectedFileState.sessionId === fileScope ? selectedFileState.path : null
  const sessionDiagnostics =
    diagnosticsState.sessionId === sessionId ? diagnosticsState.report : null
  const contextBudgetPct = computeContextBudgetPct(contextMeasurement)
  const showContextBudgetPct =
    contextBudgetPct !== null && contextBudgetPct >= CONTEXT_BUDGET_BADGE_THRESHOLD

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

  // Quietly trigger diagnostics refresh when messages arrive or a turn completes while Plan is visible.
  React.useEffect(() => {
    const sessionChanged = prevDiagSessionIdRef.current !== sessionId
    const messageCountChanged = prevDiagMessageCountRef.current !== messages.length
    const finishedResponding = prevDiagRespondingRef.current === true && isResponding === false
    prevDiagSessionIdRef.current = sessionId
    prevDiagMessageCountRef.current = messages.length
    prevDiagRespondingRef.current = isResponding

    if (sessionChanged) return
    if (open && resolvedActiveTab === 'plan' && (messageCountChanged || finishedResponding)) {
      queueMicrotask(() => {
        setDiagnosticsRefreshNonce((prev) => prev + 1)
      })
    }
  }, [isResponding, messages.length, open, resolvedActiveTab, sessionId])

  // Decouple sessionDiagnostics from ContextTab so PlanTab receives live run checks directly.
  React.useEffect(() => {
    if (!open || resolvedActiveTab !== 'plan') return
    const sessionsApi = window.api?.sessions
    if (!sessionsApi?.diagnostics && !sessionsApi?.contextProjections) return

    let cancelled = false
    const reqId = ++diagnosticsRequestIdRef.current
    const dedupKey = `${sessionId}:${diagnosticsRefreshNonce}`

    let requestPromise: Promise<SessionDiagnostics | null>
    if (inFlightDiagnosticsRef.current?.key === dedupKey) {
      requestPromise = inFlightDiagnosticsRef.current.promise
    } else {
      requestPromise = fetchSessionDiagnostics(sessionId)
      inFlightDiagnosticsRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightDiagnosticsRef.current?.promise === requestPromise) {
          inFlightDiagnosticsRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (report) => {
        if (cancelled || reqId !== diagnosticsRequestIdRef.current || !report) return
        setDiagnosticsState({ sessionId, report })
      },
      () => {
        // Keep PlanTab calm if diagnostics are unavailable.
      }
    )

    return () => {
      cancelled = true
    }
  }, [diagnosticsRefreshNonce, open, resolvedActiveTab, sessionId])

  // Direct keyboard shortcuts (⌘⌥1–⌘⌥5 on macOS, Ctrl+Alt+1–5 on Windows/Linux) while Dock is open.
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
      onTabChange(targetTab.id)
      tabRefs.current[targetTab.id]?.focus()
    }

    window.addEventListener('keydown', handleWindowKeyDown)
    return () => window.removeEventListener('keydown', handleWindowKeyDown)
  }, [onTabChange, open, platform, visibleTabs])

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
      const currentIndex = visibleTabs.findIndex((tab) => tab.id === resolvedActiveTab)
      if (currentIndex < 0) return

      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % visibleTabs.length
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length
      } else if (event.key === 'Home') {
        nextIndex = 0
      } else if (event.key === 'End') {
        nextIndex = visibleTabs.length - 1
      }

      if (nextIndex === null) return
      event.preventDefault()
      const nextTab = visibleTabs[nextIndex].id
      onTabChange(nextTab)
      tabRefs.current[nextTab]?.focus()
    },
    [onTabChange, resolvedActiveTab, visibleTabs]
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
            {visibleTabs.map((tab, tabIndex) => {
              const selected = resolvedActiveTab === tab.id
              const planAriaLabel =
                blockerCount > 0
                  ? `Plan (${blockerCount} ${blockerCount === 1 ? 'blocker' : 'blockers'})`
                  : 'Plan'
              const changesAriaLabel = editedCount > 0 ? `Changes (${editedCount})` : 'Changes'
              const contextAriaLabel =
                contextBudgetPct !== null ? `Context (${contextBudgetPct}%)` : 'Context'
              const compactAriaLabel =
                tab.id === 'plan'
                  ? planAriaLabel
                  : tab.id === 'changes'
                    ? changesAriaLabel
                    : tab.id === 'context'
                      ? contextAriaLabel
                      : tab.label
              const shortcutHint = formatTabShortcutHint(tabIndex, platform)
              const contextToneClass = getContextBudgetToneClass(contextBudgetPct)

              return (
                <Tooltip key={tab.id} disableHoverableContent>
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
                            : tab.id === 'context' && contextBudgetPct !== null
                              ? contextAriaLabel
                              : undefined
                      }
                      aria-selected={selected}
                      className={cn(
                        isIconOnlyTabs
                          ? cn(
                              'relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none',
                              tab.id === 'context' && showContextBudgetPct
                                ? 'w-auto gap-1 px-1.5'
                                : 'w-7'
                            )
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
                          {renderCompactTabIcon(tab.id, contextBudgetPct)}
                          {tab.id === 'context' && showContextBudgetPct ? (
                            <span
                              className={cn(
                                'text-[10px] leading-none tabular-nums',
                                contextToneClass
                              )}
                            >
                              {contextBudgetPct}%
                            </span>
                          ) : null}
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
                          {tab.id === 'context' ? (
                            <ContextTabRing budgetPct={contextBudgetPct} />
                          ) : null}
                          <span>{tab.label}</span>
                          {tab.id === 'changes' && editedCount > 0 ? (
                            <span className="text-[11px] tabular-nums text-text-tertiary">
                              {editedCount}
                            </span>
                          ) : null}
                          {tab.id === 'context' && showContextBudgetPct ? (
                            <span className={cn('text-[11px] tabular-nums', contextToneClass)}>
                              {contextBudgetPct}%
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
                    <span className="inline-flex items-center gap-2">
                      <span>{compactAriaLabel}</span>
                      <kbd className="font-mono text-[10px] opacity-75">{shortcutHint}</kbd>
                    </span>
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

        {resolvedActiveTab === 'changes' ? (
          <ChangesTab
            activity={fileActivity}
            isResponding={isResponding}
            messages={messages}
            projectId={projectId}
            projectRootPath={projectRootPath}
            onSelectFile={handleJumpToFile}
          />
        ) : resolvedActiveTab === 'files' ? (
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
        ) : resolvedActiveTab === 'plan' ? (
          <PlanTab
            diagnostics={sessionDiagnostics}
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
