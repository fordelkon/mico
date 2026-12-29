import type { SubagentRunRecord, SubagentRunState } from '@mico/protocol'
import { Button, Popover, PopoverContent, PopoverTrigger } from '@mico/ui'
import {
  abortSubagent,
  isRunActive,
  useSessionActiveSubagents,
  useSessionSubagentSummary,
  useSubagentLiveActivity,
  useSubagentTailPreview
} from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldAlertIcon,
  SquareIcon
} from 'lucide-react'
import * as React from 'react'
import {
  type SubagentGlyphTone,
  SubagentLiveDuration,
  SubagentStateGlyph,
  SubagentWorkingDots
} from '../subagent-status-glyph'

interface SubagentsStatusBarProps {
  readonly conversationId: string | undefined
  readonly onOpenAgent: (runId: string) => void
  readonly onOpenAgentsTab: () => void
}

function formatRoleLabel(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return 'Agent'
  return trimmed[0].toUpperCase() + trimmed.slice(1)
}

function toneForRunState(state: SubagentRunState): SubagentGlyphTone {
  switch (state) {
    case 'running':
    case 'wrapping_up':
      return 'active'
    case 'waiting_approval':
    case 'waiting_parent':
    case 'needs_decision':
    case 'waiting_merge':
    case 'partial_budget':
    case 'timeout':
      return 'warning'
    case 'failed':
      return 'error'
    case 'completed':
    case 'merged':
      return 'success'
    default:
      return 'muted'
  }
}

function fallbackHeadlineForState(state: SubagentRunState): string {
  switch (state) {
    case 'running':
      return 'Running'
    case 'wrapping_up':
      return 'Wrapping up'
    case 'queued':
      return 'Queued'
    case 'waiting_approval':
      return 'Waiting approval'
    case 'waiting_parent':
      return 'Waiting for reply'
    case 'needs_decision':
      return 'Needs a decision'
    case 'waiting_merge':
      return 'Ready to merge'
    case 'partial_budget':
      return 'Budget reached'
    case 'timeout':
      return 'Timed out'
    case 'failed':
      return 'Failed'
    default:
      return state
  }
}

function ActiveSubagentPopoverRow({
  conversationId,
  run,
  onOpen,
  onClose
}: {
  readonly conversationId: string
  readonly run: SubagentRunRecord
  readonly onOpen: (runId: string) => void
  readonly onClose: () => void
}): React.JSX.Element {
  const liveActivity = useSubagentLiveActivity(conversationId, run.runId)
  const rawTailPreview = useSubagentTailPreview(conversationId, run.runId)
  const [stopping, setStopping] = React.useState(false)
  const headline = run.title?.trim() || run.task.trim() || run.workerId || run.runId
  const roleLabel = formatRoleLabel(run.role)
  const statusDetail = liveActivity.headline ?? fallbackHeadlineForState(run.state)
  const tailPreview =
    rawTailPreview && rawTailPreview !== headline && rawTailPreview !== statusDetail
      ? rawTailPreview
      : null
  const showQueuedWait =
    liveActivity.phase === 'preparing_worktree' || liveActivity.phase === 'stagger_wait'
  const canStop = isRunActive(run.state)

  const handleOpen = (): void => {
    onClose()
    onOpen(run.runId)
  }

  const handleStop = (): void => {
    if (stopping || !canStop) return
    setStopping(true)
    void abortSubagent(conversationId, run.runId)
      .catch(() => undefined)
      .finally(() => setStopping(false))
  }

  return (
    <li className="group/row flex min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-hover/70">
      <div className="mt-0.5 shrink-0">
        <SubagentStateGlyph
          phase={liveActivity.phase}
          seed={run.runId}
          state={run.state}
          tone={toneForRunState(run.state)}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-[11px] font-medium text-text-secondary">{roleLabel}</span>
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-text-primary"
            title={headline}
          >
            {headline}
          </span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-text-tertiary">
          <span className="min-w-0 flex-1 truncate" title={statusDetail}>
            {statusDetail}
          </span>
          <SubagentLiveDuration
            className="shrink-0 text-[11px] text-text-tertiary"
            run={run}
            showQueuedWait={showQueuedWait}
          />
        </div>
        {tailPreview ? (
          <p
            className="mt-0.5 truncate font-mono text-[11px] leading-[1.35] text-text-tertiary/90"
            title={tailPreview}
          >
            {tailPreview}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 self-center">
        <Button
          aria-label={`Open ${headline}`}
          className="h-6 px-1.5 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          ink={false}
          size="xs"
          title={`Open ${headline}`}
          type="button"
          variant="ghost"
          onClick={handleOpen}
        >
          Open
        </Button>
        {canStop ? (
          <Button
            aria-label={`Stop ${headline}`}
            className="size-6 p-0 text-text-tertiary hover:bg-destructive/10 hover:text-destructive"
            disabled={stopping}
            ink={false}
            size="xs"
            title={`Stop ${headline}`}
            type="button"
            variant="ghost"
            onClick={handleStop}
          >
            <SquareIcon aria-hidden="true" className="size-2.5 fill-current" />
          </Button>
        ) : null}
      </div>
    </li>
  )
}

function ActiveSubagentsPopoverBody({
  conversationId,
  onOpenAgent,
  onOpenAgentsTab,
  onClose
}: {
  readonly conversationId: string
  readonly onOpenAgent: (runId: string) => void
  readonly onOpenAgentsTab: () => void
  readonly onClose: () => void
}): React.JSX.Element {
  const runs = useSessionActiveSubagents(conversationId).filter((run) => isRunActive(run.state))

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-center justify-between border-b border-border-hairline px-3 py-2">
        <span className="text-[11px] font-medium text-text-secondary">Active agents</span>
        <span className="text-[11px] tabular-nums text-text-tertiary">{runs.length}</span>
      </div>
      <ul
        aria-label="Active agents"
        className="max-h-[min(16rem,45vh)] divide-y divide-border-hairline/60 overflow-y-auto px-1 py-1"
        role="list"
      >
        {runs.map((run) => (
          <ActiveSubagentPopoverRow
            conversationId={conversationId}
            key={run.runId}
            run={run}
            onClose={onClose}
            onOpen={onOpenAgent}
          />
        ))}
      </ul>
      <div className="border-t border-border-hairline p-1">
        <Button
          className="h-7 w-full justify-between rounded-md px-2 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => {
            onClose()
            onOpenAgentsTab()
          }}
        >
          <span>Open Agents panel</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
    </div>
  )
}

function RunningAgentsPopover({
  conversationId,
  activeCount,
  wrappingUpCount,
  onOpenAgent,
  onOpenAgentsTab
}: {
  readonly conversationId: string
  readonly activeCount: number
  readonly wrappingUpCount: number
  readonly onOpenAgent: (runId: string) => void
  readonly onOpenAgentsTab: () => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const closePopover = React.useCallback((): void => setOpen(false), [])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          className="h-6 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-normal text-text-primary hover:bg-surface-hover"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
        >
          <SubagentWorkingDots className="text-brand" seed={conversationId} />
          <span className="tabular-nums">
            {activeCount} {activeCount === 1 ? 'agent running' : 'agents running'}
          </span>
          {wrappingUpCount > 0 ? (
            <span className="text-[11px] font-normal text-text-tertiary">
              ({wrappingUpCount} wrapping up)
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Active agents"
        className="w-80 gap-0 overflow-hidden p-0 text-xs"
        seed={`subagent-status-popover-${conversationId}`}
        side="top"
        sideOffset={8}
      >
        <ActiveSubagentsPopoverBody
          conversationId={conversationId}
          onClose={closePopover}
          onOpenAgent={onOpenAgent}
          onOpenAgentsTab={onOpenAgentsTab}
        />
      </PopoverContent>
    </Popover>
  )
}

const SubagentsStatusBar = React.memo(function SubagentsStatusBar({
  conversationId,
  onOpenAgent,
  onOpenAgentsTab
}: SubagentsStatusBarProps): React.JSX.Element | null {
  const summary = useSessionSubagentSummary(conversationId ?? null)
  const activeCount = summary.runningCount + summary.wrappingUpCount

  const hasVisibleStatus =
    Boolean(conversationId) &&
    (summary.waitingApprovalCount > 0 ||
      summary.waitingParentCount > 0 ||
      summary.needsDecisionCount > 0 ||
      activeCount > 0 ||
      summary.queuedCount > 0 ||
      summary.mergeConflictCount > 0 ||
      summary.waitingMergeCount > 0 ||
      summary.failedOrPartialCount > 0)

  if (!hasVisibleStatus || !conversationId) return null

  const openTarget = (runId: string | null): void => {
    if (runId) {
      onOpenAgent(runId)
    } else {
      onOpenAgentsTab()
    }
  }

  const passiveItems: Array<{ key: string; node: React.ReactNode }> = []

  if (activeCount > 0) {
    passiveItems.push({
      key: 'running',
      node: (
        <RunningAgentsPopover
          activeCount={activeCount}
          conversationId={conversationId}
          key={conversationId}
          wrappingUpCount={summary.wrappingUpCount}
          onOpenAgent={onOpenAgent}
          onOpenAgentsTab={onOpenAgentsTab}
        />
      )
    })
  }

  if (summary.queuedCount > 0) {
    passiveItems.push({
      key: 'queued',
      node: (
        <Button
          className="h-6 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => openTarget(summary.firstQueuedRunId)}
        >
          <ClockIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
          <span className="tabular-nums">
            {summary.queuedCount} {summary.queuedCount === 1 ? 'agent queued' : 'agents queued'}
          </span>
        </Button>
      )
    })
  }

  if (summary.waitingMergeCount > 0) {
    passiveItems.push({
      key: 'waiting-merge',
      node: (
        <Button
          className="h-6 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface/55"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => openTarget(summary.firstMergeRunId)}
        >
          <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="tabular-nums">
            {summary.waitingMergeCount}{' '}
            {summary.waitingMergeCount === 1 ? 'worktree ready' : 'worktrees ready'}
          </span>
        </Button>
      )
    })
  }

  if (summary.failedOrPartialCount > 0) {
    passiveItems.push({
      key: 'needs-review',
      node: (
        <Button
          className="h-6 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-medium text-warning hover:bg-warning-surface/55"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => openTarget(summary.firstReviewRunId)}
        >
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="tabular-nums">
            {summary.failedOrPartialCount}{' '}
            {summary.failedOrPartialCount === 1 ? 'agent needs review' : 'agents need review'}
          </span>
        </Button>
      )
    })
  }

  return (
    <section
      aria-label="Subagent activity"
      className="mx-auto w-full max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+2rem)] shrink-0 px-4 sm:max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+3rem)] sm:px-6"
    >
      <div className="flex min-h-7 items-center gap-1 rounded-lg border border-border-hairline bg-surface-well/65 px-2 py-1 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none">
          {summary.waitingApprovalCount > 0 ? (
            <Button
              className="h-6 shrink-0 gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-2 text-xs font-medium text-warning hover:bg-warning-surface/85"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => openTarget(summary.firstAttentionRunId)}
            >
              <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="tabular-nums">
                {summary.waitingApprovalCount}{' '}
                {summary.waitingApprovalCount === 1
                  ? 'agent needs approval'
                  : 'agents need approval'}
              </span>
            </Button>
          ) : null}

          {summary.waitingParentCount > 0 ? (
            <Button
              className="h-6 shrink-0 gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-2 text-xs font-medium text-warning hover:bg-warning-surface/85"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => openTarget(summary.firstWaitingParentRunId)}
            >
              <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="tabular-nums">
                {summary.waitingParentCount} {summary.waitingParentCount === 1 ? 'agent' : 'agents'}{' '}
                waiting for reply
              </span>
            </Button>
          ) : null}

          {summary.needsDecisionCount > 0 ? (
            <Button
              className="h-6 shrink-0 gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-2 text-xs font-medium text-warning hover:bg-warning-surface/85"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => openTarget(summary.firstDecisionRunId)}
            >
              <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="tabular-nums">
                {summary.needsDecisionCount}{' '}
                {summary.needsDecisionCount === 1
                  ? 'agent needs a decision'
                  : 'agents need a decision'}
              </span>
            </Button>
          ) : null}

          {summary.mergeConflictCount > 0 ? (
            <Button
              className="h-6 shrink-0 gap-1.5 rounded-full border border-warning/35 bg-warning-surface px-2 text-xs font-medium text-warning hover:bg-warning-surface/85"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => openTarget(summary.firstConflictRunId)}
            >
              <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="tabular-nums">
                {summary.mergeConflictCount}{' '}
                {summary.mergeConflictCount === 1 ? 'merge conflict' : 'merge conflicts'}
              </span>
            </Button>
          ) : null}

          {passiveItems.map((item, index) => (
            <React.Fragment key={item.key}>
              {index > 0 ? (
                <span aria-hidden="true" className="shrink-0 text-text-tertiary/60 select-none">
                  ·
                </span>
              ) : null}
              {item.node}
            </React.Fragment>
          ))}
        </div>

        <Button
          className="ml-auto h-6 shrink-0 gap-1 rounded-md px-2 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={onOpenAgentsTab}
        >
          <span>Agents</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
    </section>
  )
})

export { SubagentsStatusBar, type SubagentsStatusBarProps }
