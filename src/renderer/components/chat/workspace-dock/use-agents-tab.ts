import type {
  SubagentEventKind,
  SubagentRunRecord,
  SubagentRunState,
  SubagentWorktreeState
} from '@mico/protocol'
import { isEditableElement } from '@renderer/lib'
import {
  abortSubagent,
  type BubbledSubagentApproval,
  discardSubagentWorktree,
  getSubagentRun,
  hydrateSubagentDetail,
  isRunActive,
  isRunWaitingMerge,
  loadSessionSubagents,
  loadSubagentWorktreeDiff,
  mergeSubagentWorktree,
  resumeSubagent,
  type SubagentTreeNode,
  selectSubagent,
  steerSubagent,
  useSelectedSubagentId,
  useSessionBubbledApprovals,
  useSessionSubagentSummary,
  useSessionSubagentTree,
  useSubagentDetailMeta,
  useSubagentRun,
  wrapUpSubagent
} from '@renderer/stores'
import type { AgentsMergeWorktreeResponse } from '@shared/ipc/schemas/agents'
import * as React from 'react'

const AGENTS_SPLIT_VIEW_WIDTH_THRESHOLD = 600

type AgentsFilterMode = 'all' | 'active' | 'attention'
type AgentsInspectorSubTab = 'activity' | 'changes'

type FlattenedAgentTreeItem = {
  readonly node: SubagentTreeNode
  readonly run: SubagentRunRecord
  readonly depth: number
}

type AgentsActionFeedback = {
  readonly runId: string
  readonly tone: 'error' | 'success' | 'warning'
  readonly message: string
}

type WorktreeMergeFeedback = {
  readonly runId: string
  readonly response: AgentsMergeWorktreeResponse
}

function formatRoleLabel(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return 'Agent'
  return trimmed[0].toUpperCase() + trimmed.slice(1)
}

function formatSubagentStateLabel(
  state: SubagentRunState,
  worktree?: SubagentWorktreeState
): string {
  switch (state) {
    case 'queued':
      return 'Queued'
    case 'running':
      return 'Running'
    case 'waiting_approval':
      return 'Waiting approval'
    case 'waiting_parent':
      return 'Waiting for reply'
    case 'needs_decision':
      return 'Needs a decision'
    case 'wrapping_up':
      return 'Wrapping up'
    case 'partial_budget':
      return 'Budget reached'
    case 'waiting_merge':
      return worktree === 'conflict' ? 'Merge conflict' : 'Ready to merge'
    case 'completed':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'timeout':
      return 'Timed out'
    case 'aborted':
      return 'Aborted'
    case 'merged':
      return 'Merged'
    case 'discarded':
      return 'Discarded'
  }
}

function formatWorktreeStateLabel(state: SubagentWorktreeState): string {
  switch (state) {
    case 'none':
      return 'Read-only'
    case 'active':
      return 'Worktree'
    case 'ready_for_merge':
      return 'Ready to merge'
    case 'merged':
      return 'Merged'
    case 'conflict':
      return 'Conflict'
    case 'discarded':
      return 'Discarded'
  }
}

function formatEventKindLabel(kind: SubagentEventKind): string {
  switch (kind) {
    case 'spawned':
      return 'Spawned'
    case 'state_changed':
      return 'State'
    case 'tool_call':
      return 'Tool'
    case 'approval_requested':
      return 'Approval requested'
    case 'approval_resolved':
      return 'Approval resolved'
    case 'message_sent':
      return 'Message'
    case 'progress':
      return 'Progress'
    case 'budget_warning':
      return 'Budget warning'
    case 'worktree_updated':
      return 'Worktree'
    case 'completed':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'aborted':
      return 'Aborted'
  }
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 tok'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`
  return `${Math.round(tokens)} tok`
}

function isRunNeedsAttention(run: SubagentRunRecord): boolean {
  return (
    run.state === 'waiting_approval' ||
    run.state === 'waiting_parent' ||
    run.state === 'needs_decision' ||
    isRunWaitingMerge(run) ||
    run.state === 'partial_budget' ||
    run.state === 'failed' ||
    run.state === 'timeout'
  )
}

function matchesAgentFilter(run: SubagentRunRecord, filter: AgentsFilterMode): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return isRunActive(run.state)
  return isRunNeedsAttention(run)
}

const flattenedTreeItemCache = new WeakMap<SubagentTreeNode, Map<number, FlattenedAgentTreeItem>>()

function getFlattenedTreeItem(node: SubagentTreeNode, depth: number): FlattenedAgentTreeItem {
  let byDepth = flattenedTreeItemCache.get(node)
  if (!byDepth) {
    byDepth = new Map()
    flattenedTreeItemCache.set(node, byDepth)
  }
  let item = byDepth.get(depth)
  if (!item) {
    item = Object.freeze({ node, run: node.run, depth })
    byDepth.set(depth, item)
  }
  return item
}

function flattenFilteredTree(
  nodes: readonly SubagentTreeNode[],
  filter: AgentsFilterMode
): readonly FlattenedAgentTreeItem[] {
  const result: FlattenedAgentTreeItem[] = []

  const visit = (node: SubagentTreeNode, displayDepth: number): void => {
    const selfMatches = matchesAgentFilter(node.run, filter)
    if (selfMatches) {
      result.push(getFlattenedTreeItem(node, displayDepth))
    }
    const nextDepth = selfMatches ? displayDepth + 1 : displayDepth
    for (const child of node.children) {
      visit(child, nextDepth)
    }
  }

  for (const root of nodes) {
    visit(root, 0)
  }
  return result
}

function getActionErrorMessage(
  cause: Error | string | number | boolean | null | undefined,
  fallback: string
): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message
  return fallback
}

type UseAgentsTabOptions = {
  readonly sessionId: string
  readonly active?: boolean
  readonly isResponding?: boolean
  readonly dockWidth?: number
  readonly rootRef: React.RefObject<HTMLDivElement | null>
  readonly treeListRef: React.RefObject<HTMLUListElement | null>
}

function useAgentsTab({
  sessionId,
  active = true,
  isResponding,
  dockWidth,
  rootRef,
  treeListRef
}: UseAgentsTabOptions) {
  const [filterMode, setFilterMode] = React.useState<AgentsFilterMode>('all')
  const [inspectorTabState, setInspectorTabState] = React.useState<{
    readonly runId: string | null
    readonly tab: AgentsInspectorSubTab
  }>({ runId: null, tab: 'activity' })
  const [observedSplitLayout, setObservedSplitLayout] = React.useState<boolean | null>(null)
  const [focusedRunId, setFocusedRunId] = React.useState<string | null>(null)
  const [refreshRevision, setRefreshRevision] = React.useState(0)
  const [listResult, setListResult] = React.useState<{
    sessionId: string
    revision: number
    error: string | null
  } | null>(null)
  const listRefreshing =
    listResult?.sessionId !== sessionId || listResult.revision !== refreshRevision
  const listError = listRefreshing ? null : listResult.error
  const [actionBusy, setActionBusy] = React.useState(false)
  const [pendingMessages, setPendingMessages] = React.useState<ReadonlySet<string>>(() => new Set())
  const [pendingWrapUps, setPendingWrapUps] = React.useState<ReadonlySet<string>>(() => new Set())
  const [actionFeedback, setActionFeedback] = React.useState<AgentsActionFeedback | null>(null)
  const [mergeFeedback, setMergeFeedback] = React.useState<WorktreeMergeFeedback | null>(null)

  const summary = useSessionSubagentSummary(sessionId || null)
  const tree = useSessionSubagentTree(sessionId || null)
  const selectedRunId = useSelectedSubagentId(sessionId || null)
  const bubbledApprovals = useSessionBubbledApprovals(sessionId || null)

  React.useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const updateWidth = (nextWidth: number): void => {
      if (nextWidth > 0) {
        const nextSplit = nextWidth >= AGENTS_SPLIT_VIEW_WIDTH_THRESHOLD
        setObservedSplitLayout((prev) => (prev === nextSplit ? prev : nextSplit))
      }
    }
    if (node.clientWidth > 0) {
      updateWidth(node.clientWidth)
    }
    const ResizeObserverCtor = window.ResizeObserver
    if (!ResizeObserverCtor) return
    const observer = new ResizeObserverCtor((entriesList) => {
      const first = entriesList[0]
      if (first) updateWidth(first.contentRect.width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [rootRef, sessionId])

  const isSplitLayout =
    observedSplitLayout !== null
      ? observedSplitLayout
      : (dockWidth ?? 0) >= AGENTS_SPLIT_VIEW_WIDTH_THRESHOLD

  const visibleItems = React.useMemo(
    () => flattenFilteredTree(tree, filterMode),
    [filterMode, tree]
  )
  const allFlatItems = React.useMemo(() => flattenFilteredTree(tree, 'all'), [tree])

  const effectiveSelectedRunId = React.useMemo((): string | null => {
    if (
      selectedRunId &&
      (allFlatItems.length === 0 || allFlatItems.some(({ run }) => run.runId === selectedRunId))
    )
      return selectedRunId
    if (isSplitLayout) {
      return visibleItems[0]?.run.runId ?? allFlatItems[0]?.run.runId ?? null
    }
    return null
  }, [allFlatItems, isSplitLayout, selectedRunId, visibleItems])

  const detail = useSubagentDetailMeta(sessionId || null, effectiveSelectedRunId)
  const selectedRun = useSubagentRun(sessionId, effectiveSelectedRunId) ?? detail?.run ?? null
  const parentRun = useSubagentRun(sessionId || null, selectedRun?.parentRunId ?? null)

  const activeInspectorTab: AgentsInspectorSubTab =
    inspectorTabState.runId === effectiveSelectedRunId ? inspectorTabState.tab : 'activity'

  const setActiveInspectorTab = React.useCallback(
    (tab: AgentsInspectorSubTab): void => {
      setInspectorTabState({ runId: effectiveSelectedRunId, tab })
    },
    [effectiveSelectedRunId]
  )

  const selectedBubbledApproval = React.useMemo((): BubbledSubagentApproval | null => {
    if (!effectiveSelectedRunId) return null
    return (
      bubbledApprovals.find((approval) => approval.subagentRunId === effectiveSelectedRunId) ?? null
    )
  }, [bubbledApprovals, effectiveSelectedRunId])

  // Ignore responses from an earlier session or refresh without dropping live runs.
  React.useEffect(() => {
    if (!sessionId || !active) return
    let current = true
    const finish = (error: string | null): void => {
      if (current) setListResult({ sessionId, revision: refreshRevision, error })
    }
    void loadSessionSubagents(sessionId).then(
      () => finish(null),
      (cause: Error | string) => finish(getActionErrorMessage(cause, 'Could not load agents.'))
    )
    return () => {
      current = false
    }
  }, [active, refreshRevision, sessionId])

  // A new parent turn can restore resume support after reopening a saved chat.
  React.useEffect(() => {
    if (!sessionId || !effectiveSelectedRunId || !active) return
    void hydrateSubagentDetail(sessionId, effectiveSelectedRunId, { force: true })
  }, [
    active,
    effectiveSelectedRunId,
    isResponding,
    refreshRevision,
    sessionId,
    selectedRun?.budget.stepsUsed,
    selectedRun?.state
  ])

  // Lazily fetch worktree diff when the Changes sub-tab is active for a worktree-backed worker.
  const hasWorktree = Boolean(selectedRun?.worktree && selectedRun.worktree.state !== 'none')
  React.useEffect(() => {
    if (!sessionId || !effectiveSelectedRunId || !active) return
    if (activeInspectorTab !== 'changes' || !hasWorktree) return
    if (detail?.worktreeDiff || detail?.worktreeDiffLoading || detail?.worktreeDiffError) return
    void loadSubagentWorktreeDiff(sessionId, effectiveSelectedRunId)
  }, [
    active,
    activeInspectorTab,
    detail?.worktreeDiff,
    detail?.worktreeDiffError,
    detail?.worktreeDiffLoading,
    effectiveSelectedRunId,
    hasWorktree,
    sessionId
  ])

  const cyclePool = visibleItems.length > 0 ? visibleItems : allFlatItems
  const selectedCycleIndex = React.useMemo(
    () =>
      effectiveSelectedRunId
        ? cyclePool.findIndex((item) => item.run.runId === effectiveSelectedRunId)
        : -1,
    [cyclePool, effectiveSelectedRunId]
  )

  const pendingReturnFocusRef = React.useRef<{
    readonly sessionId: string
    readonly runId: string
  } | null>(null)

  const handleSelectRun = React.useCallback(
    (runId: string | null): void => {
      if (!sessionId) return
      if (runId === null && !isSplitLayout && effectiveSelectedRunId) {
        pendingReturnFocusRef.current = { sessionId, runId: effectiveSelectedRunId }
      } else {
        pendingReturnFocusRef.current = null
      }
      setActionFeedback(null)
      selectSubagent(sessionId, runId)
    },
    [effectiveSelectedRunId, isSplitLayout, sessionId]
  )

  // Restore keyboard focus to the previously inspected tree item when returning in narrow Push Mode.
  React.useEffect(() => {
    if (isSplitLayout || effectiveSelectedRunId !== null) return
    const pending = pendingReturnFocusRef.current
    if (!pending) return
    pendingReturnFocusRef.current = null
    if (pending.sessionId !== sessionId) return

    const frameId = window.requestAnimationFrame(() => {
      const buttons = treeListRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[data-agent-run-id]'
      )
      if (!buttons || buttons.length === 0) return
      for (const button of buttons) {
        if (button.dataset.agentRunId === pending.runId) {
          setFocusedRunId(pending.runId)
          button.focus()
          return
        }
      }
      const fallback = buttons[0]
      const fallbackRunId = fallback.dataset.agentRunId
      if (fallbackRunId) setFocusedRunId(fallbackRunId)
      fallback.focus()
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [effectiveSelectedRunId, isSplitLayout, sessionId, treeListRef])

  const handleSelectSibling = React.useCallback(
    (direction: -1 | 1): void => {
      if (!sessionId || cyclePool.length < 2) return
      const current = selectedCycleIndex >= 0 ? selectedCycleIndex : 0
      const nextIndex = (current + direction + cyclePool.length) % cyclePool.length
      const nextItem = cyclePool[nextIndex]
      if (nextItem) {
        setActionFeedback(null)
        selectSubagent(sessionId, nextItem.run.runId)
      }
    },
    [cyclePool, selectedCycleIndex, sessionId]
  )

  // Keyboard sibling cycling (`[` / `]`) when Agents tab is active and focus is not in an editor.
  React.useEffect(() => {
    if (!active || cyclePool.length < 2) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return
      if (event.key === '[') {
        event.preventDefault()
        handleSelectSibling(-1)
      } else if (event.key === ']') {
        event.preventDefault()
        handleSelectSibling(1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [active, cyclePool.length, handleSelectSibling])

  const focusTreeRun = React.useCallback(
    (runId: string): void => {
      setFocusedRunId(runId)
      const buttons = treeListRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[data-agent-run-id]'
      )
      if (!buttons) return
      for (const button of buttons) {
        if (button.dataset.agentRunId === runId) {
          button.focus()
          return
        }
      }
    },
    [treeListRef]
  )

  const handleTreeKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLUListElement>): void => {
      if (visibleItems.length === 0) return
      const activeButton =
        event.target instanceof HTMLElement
          ? event.target.closest<HTMLButtonElement>('button[data-agent-run-id]')
          : null
      const activeRunId =
        activeButton?.dataset.agentRunId ?? focusedRunId ?? visibleItems[0]?.run.runId
      const currentIndex = visibleItems.findIndex((item) => item.run.runId === activeRunId)
      if (currentIndex < 0) return

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const next = visibleItems[Math.min(visibleItems.length - 1, currentIndex + 1)]
        if (next) focusTreeRun(next.run.runId)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = visibleItems[Math.max(0, currentIndex - 1)]
        if (prev) focusTreeRun(prev.run.runId)
      } else if (event.key === 'Home') {
        event.preventDefault()
        if (visibleItems[0]) focusTreeRun(visibleItems[0].run.runId)
      } else if (event.key === 'End') {
        event.preventDefault()
        const last = visibleItems[visibleItems.length - 1]
        if (last) focusTreeRun(last.run.runId)
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        handleSelectRun(visibleItems[currentIndex].run.runId)
      }
    },
    [focusTreeRun, focusedRunId, handleSelectRun, visibleItems]
  )

  const handleRefresh = React.useCallback((): void => {
    setRefreshRevision((revision) => revision + 1)
  }, [])

  const handleRefreshWorktreeDiff = React.useCallback((): void => {
    if (!sessionId || !effectiveSelectedRunId) return
    void loadSubagentWorktreeDiff(sessionId, effectiveSelectedRunId)
  }, [effectiveSelectedRunId, sessionId])

  const assignmentId = selectedRun?.assignmentId
  const handleMessage = React.useCallback(
    async (message: string, mode: 'steer' | 'resume', replyTo?: string): Promise<boolean> => {
      if (!sessionId || !effectiveSelectedRunId) return false
      const trimmed = message.trim()
      if (!trimmed) return false
      setPendingMessages((current) => new Set(current).add(effectiveSelectedRunId))
      setActionFeedback(null)
      try {
        const result =
          mode === 'steer'
            ? await steerSubagent(sessionId, effectiveSelectedRunId, trimmed, replyTo, assignmentId)
            : await resumeSubagent(sessionId, effectiveSelectedRunId, trimmed, assignmentId)
        const state = result.run?.state ?? result.state
        if (result.error || state === 'failed' || state === 'timeout' || state === 'aborted') {
          setActionFeedback((current) =>
            current?.runId === effectiveSelectedRunId && state === 'aborted'
              ? current
              : {
                  runId: effectiveSelectedRunId,
                  tone: 'error',
                  message:
                    result.error ||
                    result.run?.error ||
                    `Agent status is ${formatSubagentStateLabel(state).toLowerCase()}.`
                }
          )
          return false
        }
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'success',
          message:
            result.delivery === 'resumed'
              ? 'Agent resumed.'
              : replyTo
                ? 'Reply queued.'
                : 'Instruction queued.'
        })
        return true
      } catch (cause) {
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'error',
          message: getActionErrorMessage(
            cause instanceof Error ? cause : null,
            replyTo
              ? 'Could not reply to this agent.'
              : mode === 'steer'
                ? 'Could not steer this agent.'
                : 'Could not resume this agent.'
          )
        })
        return false
      } finally {
        setPendingMessages((current) => {
          const next = new Set(current)
          next.delete(effectiveSelectedRunId)
          return next
        })
      }
    },
    [assignmentId, effectiveSelectedRunId, sessionId]
  )

  const handleWrapUp = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !effectiveSelectedRunId) return
    // Wrap-up waits for the report. Keep Cancel and the other workers available.
    setPendingWrapUps((current) => new Set(current).add(effectiveSelectedRunId))
    setActionFeedback({
      runId: effectiveSelectedRunId,
      tone: 'success',
      message: 'Wrap-up requested.'
    })
    try {
      await wrapUpSubagent(sessionId, effectiveSelectedRunId)
    } catch (cause) {
      const current = getSubagentRun(sessionId, effectiveSelectedRunId)
      if (!current || !isRunActive(current.state)) return
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'error',
        message: getActionErrorMessage(
          cause instanceof Error ? cause : null,
          'Could not request wrap-up.'
        )
      })
    } finally {
      setPendingWrapUps((current) => {
        const next = new Set(current)
        next.delete(effectiveSelectedRunId)
        return next
      })
    }
  }, [effectiveSelectedRunId, sessionId])

  const handleAbort = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !effectiveSelectedRunId) return
    setActionBusy(true)
    setActionFeedback(null)
    try {
      const result = await abortSubagent(sessionId, effectiveSelectedRunId)
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'warning',
        message:
          result.state === 'aborted'
            ? 'Agent cancelled.'
            : `Current status: ${formatSubagentStateLabel(result.state)}.`
      })
    } catch (cause) {
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'error',
        message: getActionErrorMessage(
          cause instanceof Error ? cause : null,
          'Could not cancel this agent.'
        )
      })
    } finally {
      setActionBusy(false)
    }
  }, [effectiveSelectedRunId, sessionId])

  const handleMergeWorktree = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !effectiveSelectedRunId) return
    setActionBusy(true)
    setActionFeedback(null)
    try {
      const response = await mergeSubagentWorktree(sessionId, effectiveSelectedRunId)
      setMergeFeedback({ runId: effectiveSelectedRunId, response })
      if (!response.committed) {
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'error',
          message: response.reason ?? 'Worktree merge could not be committed.'
        })
      }
    } catch (cause) {
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'error',
        message: getActionErrorMessage(
          cause instanceof Error ? cause : null,
          'Could not merge this worktree.'
        )
      })
    } finally {
      setActionBusy(false)
    }
  }, [effectiveSelectedRunId, sessionId])

  const handleDiscardWorktree = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !effectiveSelectedRunId) return
    setActionBusy(true)
    setActionFeedback(null)
    try {
      await discardSubagentWorktree(sessionId, effectiveSelectedRunId)
      setMergeFeedback(null)
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'warning',
        message: 'Worktree discarded.'
      })
    } catch (cause) {
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'error',
        message: getActionErrorMessage(
          cause instanceof Error ? cause : null,
          'Could not discard this worktree.'
        )
      })
    } finally {
      setActionBusy(false)
    }
  }, [effectiveSelectedRunId, sessionId])

  const activeCount =
    summary.queuedCount +
    summary.runningCount +
    summary.wrappingUpCount +
    summary.waitingParentCount +
    summary.waitingApprovalCount
  const attentionCount = allFlatItems.filter(({ run }) => isRunNeedsAttention(run)).length

  const currentFeedback =
    actionFeedback?.runId === effectiveSelectedRunId &&
    (actionFeedback.tone !== 'success' || (selectedRun && isRunActive(selectedRun.state)))
      ? actionFeedback
      : null
  const currentMergeFeedback =
    mergeFeedback && mergeFeedback.runId === effectiveSelectedRunId ? mergeFeedback.response : null

  return {
    summary,
    activeCount,
    attentionCount,
    filterMode,
    setFilterMode,
    visibleItems,
    isSplitLayout,
    effectiveSelectedRunId,
    selectedRun,
    parentRun,
    detail,
    selectedBubbledApproval,
    activeInspectorTab,
    setActiveInspectorTab,
    siblingCount: cyclePool.length,
    siblingIndex: selectedCycleIndex,
    listRefreshing,
    listError,
    actionBusy,
    sendingMessage: effectiveSelectedRunId !== null && pendingMessages.has(effectiveSelectedRunId),
    requestingWrapUp: effectiveSelectedRunId !== null && pendingWrapUps.has(effectiveSelectedRunId),
    currentFeedback,
    currentMergeFeedback,
    setFocusedRunId,
    handleSelectRun,
    handleSelectSibling,
    handleTreeKeyDown,
    handleRefresh,
    handleRefreshWorktreeDiff,
    handleMessage,
    handleWrapUp,
    handleAbort,
    handleMergeWorktree,
    handleDiscardWorktree
  }
}

export {
  AGENTS_SPLIT_VIEW_WIDTH_THRESHOLD,
  type AgentsActionFeedback,
  type AgentsFilterMode,
  type AgentsInspectorSubTab,
  type FlattenedAgentTreeItem,
  flattenFilteredTree,
  formatCompactTokens,
  formatEventKindLabel,
  formatRoleLabel,
  formatSubagentStateLabel,
  formatWorktreeStateLabel,
  isRunNeedsAttention,
  matchesAgentFilter,
  useAgentsTab
}
