import { Button, Paper, Spinner } from '@mico/ui'
import { useSessionSubagentSummary } from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldAlertIcon
} from 'lucide-react'
import type * as React from 'react'

interface SubagentsStatusBarProps {
  readonly conversationId: string | undefined
  readonly onOpenAgent: (runId: string) => void
  readonly onOpenAgentsTab: () => void
}

function SubagentsStatusBar({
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
      activeCount > 0 ||
      summary.queuedCount > 0 ||
      summary.mergeConflictCount > 0 ||
      summary.waitingMergeCount > 0 ||
      summary.failedOrPartialCount > 0)

  if (!hasVisibleStatus) return null

  const openTarget = (runId: string | null): void => {
    if (runId) {
      onOpenAgent(runId)
    } else {
      onOpenAgentsTab()
    }
  }

  return (
    <section
      aria-label="Subagent activity"
      className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] shrink-0 px-4 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
    >
      <Paper
        className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border-subtle px-2.5 py-1.5 text-xs [--ll-paper:var(--surface-primary)]"
        ink={false}
        radius={12}
        seed={`subagents-status-${conversationId}`}
        shadow="none"
        stock="slip"
      >
        {summary.waitingApprovalCount > 0 ? (
          <Button
            className="h-6 gap-1.5 rounded-full border border-warning/40 bg-warning-surface px-2.5 text-xs font-medium text-warning hover:bg-warning-surface/85"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => openTarget(summary.firstAttentionRunId)}
          >
            <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="tabular-nums">
              {summary.waitingApprovalCount}{' '}
              {summary.waitingApprovalCount === 1 ? 'agent needs approval' : 'agents need approval'}
            </span>
          </Button>
        ) : null}

        {summary.waitingParentCount > 0 && (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-warning hover:bg-warning-surface/65"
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
        )}

        {activeCount > 0 ? (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-text-primary hover:bg-surface-hover"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onOpenAgentsTab}
          >
            <Spinner
              aria-hidden="true"
              aria-label={undefined}
              className="size-3 shrink-0 text-brand"
              role={undefined}
            />
            <span className="tabular-nums">
              {activeCount} {activeCount === 1 ? 'agent running' : 'agents running'}
            </span>
            {summary.wrappingUpCount > 0 ? (
              <span className="text-[11px] font-normal text-text-tertiary">
                ({summary.wrappingUpCount} wrapping up)
              </span>
            ) : null}
          </Button>
        ) : null}

        {summary.queuedCount > 0 ? (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => openTarget(summary.firstQueuedRunId)}
          >
            <ClockIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="tabular-nums">
              {summary.queuedCount} {summary.queuedCount === 1 ? 'agent queued' : 'agents queued'}
            </span>
          </Button>
        ) : null}

        {summary.mergeConflictCount > 0 && (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-warning hover:bg-warning-surface/65"
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => openTarget(summary.firstConflictRunId)}
          >
            <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {summary.mergeConflictCount}{' '}
            {summary.mergeConflictCount === 1 ? 'merge conflict' : 'merge conflicts'}
          </Button>
        )}
        {summary.waitingMergeCount > 0 ? (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-brand hover:bg-brand-surface/55"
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
        ) : null}

        {summary.failedOrPartialCount > 0 ? (
          <Button
            className="h-6 gap-1.5 rounded-full px-2 text-xs font-medium text-warning hover:bg-warning-surface/65"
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
        ) : null}

        <Button
          className="ml-auto h-6 gap-1 px-2 text-[11px] text-text-secondary hover:text-text-primary"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={onOpenAgentsTab}
        >
          <span>Agents</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </Button>
      </Paper>
    </section>
  )
}

export { SubagentsStatusBar, type SubagentsStatusBarProps }
