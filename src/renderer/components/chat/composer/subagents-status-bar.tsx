import { Button } from '@mico/ui'
import { useSessionSubagentSummary } from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'

interface SubagentsStatusBarProps {
  readonly conversationId: string | undefined
  readonly onOpenAgent: (runId: string) => void
  readonly onOpenAgentsTab: () => void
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

  const passiveItems: Array<{ key: string; node: React.ReactNode }> = []

  if (activeCount > 0) {
    passiveItems.push({
      key: 'running',
      node: (
        <Button
          className="h-6 shrink-0 gap-1.5 rounded-md px-1.5 text-xs font-normal text-text-primary hover:bg-surface-hover"
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={onOpenAgentsTab}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 animate-[pulse_2.6s_ease-in-out_infinite] rounded-full bg-brand motion-reduce:animate-none"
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
