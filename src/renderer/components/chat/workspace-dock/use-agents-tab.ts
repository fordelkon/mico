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
  hydrateSubagentDetail,
  isRunActive,
  isRunWaitingMerge,
  loadSessionSubagents,
  loadSubagentWorktreeDiff,
  mergeSubagentWorktree,
  resumeSubagent,
  selectSubagent,
  steerSubagent,
  type SubagentTreeNode,
  useSelectedSubagentId,
  useSessionBubbledApprovals,
  useSessionSubagentSummary,
  useSessionSubagentTree,
  useSubagentDetail,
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

function formatElapsedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSeconds = Math.max(1, Math.round(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function isRunNeedsAttention(run: SubagentRunRecord): boolean {
  return (
    run.state === 'waiting_approval' ||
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

function flattenFilteredTree(
  nodes: readonly SubagentTreeNode[],
  filter: AgentsFilterMode
): readonly FlattenedAgentTreeItem[] {
  const result: FlattenedAgentTreeItem[] = []

  const visit = (node: SubagentTreeNode, displayDepth: number): void => {
    const selfMatches = matchesAgentFilter(node.run, filter)
    if (selfMatches) {
      result.push({ node, run: node.run, depth: displayDepth })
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

function findRunInTree(
  nodes: readonly SubagentTreeNode[],
  runId: string
): SubagentRunRecord | null {
  for (const node of nodes) {
    if (node.run.runId === runId) return node.run
    const nested = findRunInTree(node.children, runId)
    if (nested) return nested
  }
  return null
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
  readonly dockWidth?: number
  readonly rootRef: React.RefObject<HTMLDivElement | null>
  readonly treeListRef: React.RefObject<HTMLUListElement | null>
}

function useAgentsTab({
  sessionId,
  active = true,
  dockWidth,
  rootRef,
  treeListRef
}: UseAgentsTabOptions) {
  const [filterMode, setFilterMode] = React.useState<AgentsFilterMode>('all')
  const [inspectorTabState, setInspectorTabState] = React.useState<{
    readonly runId: string | null
    readonly tab: AgentsInspectorSubTab
  }>({ runId: null, tab: 'activity' })
  const [observedWidth, setObservedWidth] = React.useState<number | null>(null)
  const [focusedRunId, setFocusedRunId] = React.useState<string | null>(null)
  const [listRefreshing, setListRefreshing] = React.useState(false)
  const [actionBusy, setActionBusy] = React.useState(false)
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
      const rounded = Math.round(nextWidth)
      if (rounded > 0) {
        setObservedWidth((prev) => (prev === rounded ? prev : rounded))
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

  const effectiveContainerWidth =
    observedWidth !== null && observedWidth > 0 ? observedWidth : (dockWidth ?? 0)
  const isSplitLayout = effectiveContainerWidth >= AGENTS_SPLIT_VIEW_WIDTH_THRESHOLD

  const visibleItems = React.useMemo(
    () => flattenFilteredTree(tree, filterMode),
    [filterMode, tree]
  )
  const allFlatItems = React.useMemo(() => flattenFilteredTree(tree, 'all'), [tree])

  const selectedRunFromTree = React.useMemo(
    () => (selectedRunId ? findRunInTree(tree, selectedRunId) : null),
    [selectedRunId, tree]
  )

  const effectiveSelectedRunId = React.useMemo((): string | null => {
    if (selectedRunId && selectedRunFromTree) return selectedRunId
    if (selectedRunId && tree.length === 0) return selectedRunId
    if (isSplitLayout) {
      return visibleItems[0]?.run.runId ?? allFlatItems[0]?.run.runId ?? null
    }
    return null
  }, [allFlatItems, isSplitLayout, selectedRunFromTree, selectedRunId, tree.length, visibleItems])

  const detail = useSubagentDetail(sessionId || null, effectiveSelectedRunId)
  const selectedRun = selectedRunFromTree ?? detail?.run ?? null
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

  // Load session subagent runs when opening or changing session.
  React.useEffect(() => {
    if (!sessionId || !active) return
    void loadSessionSubagents(sessionId)
  }, [active, sessionId])

  // Refresh only at worker checkpoints, never on individual streaming tokens.
  React.useEffect(() => {
    if (!sessionId || !effectiveSelectedRunId || !active) return
    void hydrateSubagentDetail(sessionId, effectiveSelectedRunId, { force: true })
  }, [active, effectiveSelectedRunId, sessionId, selectedRun?.budget.stepsUsed, selectedRun?.state])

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

  const handleSelectRun = React.useCallback(
    (runId: string | null): void => {
      if (!sessionId) return
      setActionFeedback(null)
      selectSubagent(sessionId, runId)
    },
    [sessionId]
  )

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
    if (!sessionId) return
    setListRefreshing(true)
    void loadSessionSubagents(sessionId)
      .then(() => {
        if (effectiveSelectedRunId) {
          return hydrateSubagentDetail(sessionId, effectiveSelectedRunId, { force: true })
        }
        return null
      })
      .finally(() => setListRefreshing(false))
  }, [effectiveSelectedRunId, sessionId])

  const handleRefreshWorktreeDiff = React.useCallback((): void => {
    if (!sessionId || !effectiveSelectedRunId) return
    void loadSubagentWorktreeDiff(sessionId, effectiveSelectedRunId)
  }, [effectiveSelectedRunId, sessionId])

  const handleSteer = React.useCallback(
    async (message: string): Promise<boolean> => {
      if (!sessionId || !effectiveSelectedRunId) return false
      const trimmed = message.trim()
      if (!trimmed) return false
      setActionBusy(true)
      setActionFeedback(null)
      try {
        await steerSubagent(sessionId, effectiveSelectedRunId, trimmed)
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'success',
          message: 'Steering message delivered.'
        })
        return true
      } catch (cause) {
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'error',
          message: getActionErrorMessage(
            cause instanceof Error ? cause : null,
            'Could not steer this agent.'
          )
        })
        return false
      } finally {
        setActionBusy(false)
      }
    },
    [effectiveSelectedRunId, sessionId]
  )

  const handleResume = React.useCallback(
    async (message: string): Promise<boolean> => {
      if (!sessionId || !effectiveSelectedRunId) return false
      const trimmed = message.trim()
      if (!trimmed) return false
      setActionBusy(true)
      setActionFeedback(null)
      try {
        await resumeSubagent(sessionId, effectiveSelectedRunId, trimmed)
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'success',
          message: 'Agent resumed.'
        })
        return true
      } catch (cause) {
        setActionFeedback({
          runId: effectiveSelectedRunId,
          tone: 'error',
          message: getActionErrorMessage(
            cause instanceof Error ? cause : null,
            'Could not resume this agent.'
          )
        })
        return false
      } finally {
        setActionBusy(false)
      }
    },
    [effectiveSelectedRunId, sessionId]
  )

  const handleWrapUp = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !effectiveSelectedRunId) return
    setActionBusy(true)
    setActionFeedback(null)
    try {
      await wrapUpSubagent(sessionId, effectiveSelectedRunId)
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'success',
        message: 'Wrap-up requested.'
      })
    } catch (cause) {
      setActionFeedback({
        runId: effectiveSelectedRunId,
        tone: 'error',
        message: getActionErrorMessage(
          cause instanceof Error ? cause : null,
          'Could not request wrap-up.'
        )
      })
    } finally {
      setActionBusy(false)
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
    summary.waitingApprovalCount
  const attentionCount = allFlatItems.filter(({ run }) => isRunNeedsAttention(run)).length

  const currentFeedback =
    actionFeedback && actionFeedback.runId === effectiveSelectedRunId ? actionFeedback : null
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
    actionBusy,
    currentFeedback,
    currentMergeFeedback,
    setFocusedRunId,
    handleSelectRun,
    handleSelectSibling,
    handleTreeKeyDown,
    handleRefresh,
    handleRefreshWorktreeDiff,
    handleSteer,
    handleResume,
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
  formatElapsedDuration,
  formatEventKindLabel,
  formatRoleLabel,
  formatSubagentStateLabel,
  formatWorktreeStateLabel,
  isRunNeedsAttention,
  matchesAgentFilter,
  useAgentsTab
}
