import { useOptionalSidebarActions, useOptionalSidebarState } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import { COMPACT_SIDEBAR_BREAKPOINT_QUERY, NARROW_VIEWPORT_QUERY } from '@renderer/lib'
import { selectSubagent } from '@renderer/stores'
import * as React from 'react'
import type { SelectedStepKey } from './conversation/context-projection-shared'
import type { ExternalStepSelection } from './conversation/use-context-projections'
import type { WorkspaceDockTab } from './workspace-dock/workspace-dock'

interface DockTriggerRefs {
  changes: HTMLButtonElement | null
  files: HTMLButtonElement | null
  terminal: HTMLButtonElement | null
  agents: HTMLButtonElement | null
  plan: HTMLButtonElement | null
  context: HTMLButtonElement | null
}

function subscribeNarrowViewport(onStoreChange: () => void): () => void {
  const media = window.matchMedia?.(NARROW_VIEWPORT_QUERY)
  if (!media) return () => undefined
  media.addEventListener('change', onStoreChange)
  return () => {
    media.removeEventListener('change', onStoreChange)
  }
}

function getNarrowViewportSnapshot(): boolean {
  return window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches ?? false
}

function useIsNarrowViewport(): boolean {
  return React.useSyncExternalStore(subscribeNarrowViewport, getNarrowViewportSnapshot, () => false)
}

function subscribeCompactDesktopViewport(onStoreChange: () => void): () => void {
  const media = window.matchMedia?.(COMPACT_SIDEBAR_BREAKPOINT_QUERY)
  if (!media) return () => undefined
  media.addEventListener('change', onStoreChange)
  return () => {
    media.removeEventListener('change', onStoreChange)
  }
}

function getCompactDesktopViewportSnapshot(): boolean {
  return window.matchMedia?.(COMPACT_SIDEBAR_BREAKPOINT_QUERY).matches ?? false
}

function useIsCompactDesktopViewport(): boolean {
  return React.useSyncExternalStore(
    subscribeCompactDesktopViewport,
    getCompactDesktopViewportSnapshot,
    () => false
  )
}

interface UseChatDockLayoutOptions {
  readonly chatPaperRef: React.RefObject<HTMLDivElement | null>
  readonly conversationId: string | undefined
  readonly branchKey: string
  readonly activeProjectId: string | null
  readonly hasWorkspaceDock: boolean
}

function useChatDockLayout({
  chatPaperRef,
  conversationId,
  branchKey,
  activeProjectId,
  hasWorkspaceDock
}: UseChatDockLayoutOptions) {
  const isNarrowViewport = useIsNarrowViewport()
  const isCompactDesktopViewport = useIsCompactDesktopViewport()
  const isCompactDesktop = !isNarrowViewport && isCompactDesktopViewport
  const leftSidebarState = useOptionalSidebarState()
  const leftSidebarActions = useOptionalSidebarActions()
  const setLeftSidebarOpen = leftSidebarActions?.setOpen

  const [availableWidth, setAvailableWidth] = React.useState(0)
  const [workspaceDockOpen, setWorkspaceDockOpen] = React.useState(false)
  const [workspaceDockTab, setWorkspaceDockTab] = React.useState<WorkspaceDockTab>('changes')
  const [dockedStepState, setDockedStepState] = React.useState<{
    readonly branchKey: string
    readonly selection: ExternalStepSelection
  } | null>(null)
  const [dockFocusRestoreNonce, setDockFocusRestoreNonce] = React.useState(0)

  const lastOpenedTabRef = React.useRef<WorkspaceDockTab>('changes')
  const leftSidebarOpen = leftSidebarState?.open ?? false
  const leftSidebarOpenRef = React.useRef(leftSidebarOpen)
  const prevLeftSidebarOpenRef = React.useRef(leftSidebarOpen)
  const prevCompactDesktopRef = React.useRef(isCompactDesktop)
  const triggerRefs = React.useRef<DockTriggerRefs>({
    changes: null,
    files: null,
    terminal: null,
    agents: null,
    plan: null,
    context: null
  })

  React.useLayoutEffect(() => {
    leftSidebarOpenRef.current = leftSidebarOpen
  }, [leftSidebarOpen])

  React.useLayoutEffect(() => {
    if (!workspaceDockOpen) return
    const container = chatPaperRef.current
    if (!container) return
    const updateWidth = (nextWidth: number): void => {
      const rounded = Math.round(nextWidth)
      setAvailableWidth((prev) => (prev === rounded ? prev : rounded))
    }
    const measured = container.getBoundingClientRect().width || container.clientWidth
    if (measured > 0) {
      updateWidth(measured)
    }
    const ResizeObserverCtor = window.ResizeObserver
    if (!ResizeObserverCtor) return
    const observer = new ResizeObserverCtor((entries) => {
      const entry = entries[0]
      if (!entry) return
      updateWidth(entry.contentRect.width)
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [chatPaperRef, workspaceDockOpen])

  const registerTriggerRef = React.useCallback(
    (key: WorkspaceDockTab, node: HTMLButtonElement | null): void => {
      triggerRefs.current[key] = node
    },
    []
  )

  const collapseLeftSidebarIfCompact = React.useCallback((): void => {
    if (isCompactDesktop && leftSidebarOpenRef.current) {
      setLeftSidebarOpen?.(false)
    }
  }, [isCompactDesktop, setLeftSidebarOpen])

  // Expanding the left sidebar in a compact desktop window closes the right inspector to preserve chat width.
  React.useEffect(() => {
    const wasOpen = prevLeftSidebarOpenRef.current
    prevLeftSidebarOpenRef.current = leftSidebarOpen
    if (!wasOpen && leftSidebarOpen && isCompactDesktop && workspaceDockOpen) {
      setWorkspaceDockOpen(false)
    }
  }, [isCompactDesktop, leftSidebarOpen, workspaceDockOpen])

  // Shrinking a wide window below 1360px while both sidebars are open collapses the left sidebar and preserves the inspector.
  React.useEffect(() => {
    const wasCompact = prevCompactDesktopRef.current
    prevCompactDesktopRef.current = isCompactDesktop
    if (
      !wasCompact &&
      isCompactDesktop &&
      leftSidebarOpenRef.current &&
      workspaceDockOpen &&
      hasWorkspaceDock
    ) {
      setLeftSidebarOpen?.(false)
    }
  }, [hasWorkspaceDock, isCompactDesktop, setLeftSidebarOpen, workspaceDockOpen])

  const openWorkspaceDock = React.useCallback(
    (tab: WorkspaceDockTab, step?: SelectedStepKey | null): void => {
      lastOpenedTabRef.current = tab
      collapseLeftSidebarIfCompact()
      setWorkspaceDockTab(tab)
      setWorkspaceDockOpen(true)
      if (step && conversationId) {
        setDockedStepState((prev) => ({
          branchKey,
          selection: { step, nonce: (prev?.selection.nonce ?? 0) + 1 }
        }))
      }
    },
    [collapseLeftSidebarIfCompact, conversationId, branchKey]
  )

  const openAgent = React.useCallback(
    (runId: string): void => {
      if (conversationId) {
        selectSubagent(conversationId, runId)
      }
      openWorkspaceDock('agents')
    },
    [conversationId, openWorkspaceDock]
  )

  const handleHeaderOpenTab = React.useCallback(
    (tab: WorkspaceDockTab): void => {
      lastOpenedTabRef.current = tab
      if (workspaceDockOpen && workspaceDockTab === tab) {
        setWorkspaceDockOpen(false)
        return
      }
      collapseLeftSidebarIfCompact()
      setWorkspaceDockTab(tab)
      setWorkspaceDockOpen(true)
    },
    [collapseLeftSidebarIfCompact, workspaceDockOpen, workspaceDockTab]
  )

  const closeWorkspaceDock = React.useCallback((options?: { restoreFocus?: boolean }): void => {
    setWorkspaceDockOpen(false)
    if (options?.restoreFocus) {
      setDockFocusRestoreNonce((prev) => prev + 1)
    }
  }, [])

  const handleDockTabChange = React.useCallback((nextTab: WorkspaceDockTab): void => {
    setWorkspaceDockTab(nextTab)
  }, [])

  // Restore focus directly to the header icon button that opened the workspace panel once it remounts.
  React.useEffect(() => {
    if (dockFocusRestoreNonce === 0 || workspaceDockOpen) return
    const preferredKey = lastOpenedTabRef.current
    const getTarget = (): HTMLButtonElement | null =>
      triggerRefs.current[preferredKey] ?? triggerRefs.current.changes ?? null
    const immediateTarget = getTarget()
    if (immediateTarget) {
      immediateTarget.focus()
      return
    }
    const frameId = window.requestAnimationFrame(() => {
      getTarget()?.focus()
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [dockFocusRestoreNonce, workspaceDockOpen])

  // Cmd+Option+B / Ctrl+Alt+B toggles the right sidebar; T toggles Terminal; A toggles Agents.
  React.useEffect(() => {
    if (!hasWorkspaceDock) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey) return
      const isMac = isMacPlatform()
      const matchesModifier = isMac
        ? event.metaKey && !event.ctrlKey && event.altKey
        : event.ctrlKey && !event.metaKey && event.altKey
      if (!matchesModifier) return
      if (event.code === 'KeyB') {
        event.preventDefault()
        if (workspaceDockOpen) {
          closeWorkspaceDock({ restoreFocus: true })
        } else {
          const targetTab: WorkspaceDockTab =
            conversationId || workspaceDockTab === 'files' || workspaceDockTab === 'terminal'
              ? workspaceDockTab
              : 'files'
          lastOpenedTabRef.current = targetTab
          collapseLeftSidebarIfCompact()
          setWorkspaceDockTab(targetTab)
          setWorkspaceDockOpen(true)
        }
        return
      }
      if (event.code === 'KeyT' && activeProjectId) {
        event.preventDefault()
        lastOpenedTabRef.current = 'terminal'
        if (workspaceDockOpen && workspaceDockTab === 'terminal') {
          closeWorkspaceDock({ restoreFocus: true })
        } else {
          collapseLeftSidebarIfCompact()
          setWorkspaceDockTab('terminal')
          setWorkspaceDockOpen(true)
        }
        return
      }
      if (event.code === 'KeyA' && conversationId) {
        event.preventDefault()
        lastOpenedTabRef.current = 'agents'
        if (workspaceDockOpen && workspaceDockTab === 'agents') {
          closeWorkspaceDock({ restoreFocus: true })
        } else {
          collapseLeftSidebarIfCompact()
          setWorkspaceDockTab('agents')
          setWorkspaceDockOpen(true)
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeProjectId,
    closeWorkspaceDock,
    collapseLeftSidebarIfCompact,
    conversationId,
    hasWorkspaceDock,
    workspaceDockOpen,
    workspaceDockTab
  ])

  const externalSelection =
    dockedStepState && dockedStepState.branchKey === branchKey ? dockedStepState.selection : null

  return {
    isNarrowViewport,
    availableWidth,
    workspaceDockOpen,
    workspaceDockTab,
    externalSelection,
    registerTriggerRef,
    openWorkspaceDock,
    openAgent,
    handleHeaderOpenTab,
    closeWorkspaceDock,
    handleDockTabChange
  }
}

export { type DockTriggerRefs, useChatDockLayout }
