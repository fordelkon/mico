import { Alert, Button } from '@mico/ui'
import type { ChatAPI } from '@shared/ipc/contracts'
import { BotIcon, CircleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { AgentsInspectorPane } from './agents-inspector-pane'
import { AgentsTreePane } from './agents-tree-pane'
import { useAgentsTab } from './use-agents-tab'

interface AgentsTabProps {
  readonly sessionId: string
  readonly active?: boolean
  readonly isResponding?: boolean
  readonly dockWidth?: number
  readonly enableApprovalShortcuts?: boolean
  readonly onRespondApproval?: ChatAPI['respondToPermission']
}

function AgentsTab({
  sessionId,
  active = true,
  isResponding,
  dockWidth,
  enableApprovalShortcuts = true,
  onRespondApproval
}: AgentsTabProps): React.JSX.Element {
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const treeListRef = React.useRef<HTMLUListElement | null>(null)
  const [drafts, setDrafts] = React.useState(() => new Map<string, string>())

  const controller = useAgentsTab({
    sessionId,
    active,
    isResponding,
    dockWidth,
    rootRef,
    treeListRef
  })

  if (!sessionId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <BotIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">No active conversation</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Start a chat turn to inspect delegated subagents and isolated worktrees.
        </p>
      </div>
    )
  }

  const listError = controller.listError ? (
    <Alert
      className="shrink-0 rounded-none border-0 px-3 py-2 text-xs"
      ink={false}
      variant="destructive"
    >
      <CircleAlertIcon aria-hidden="true" />
      <div className="col-start-2 flex min-w-0 flex-wrap items-center gap-2">
        <p className="max-h-24 min-w-0 flex-1 overflow-auto wrap-anywhere">
          {controller.listError}
        </p>
        <Button
          ink={false}
          size="xs"
          type="button"
          variant="outline"
          onClick={controller.handleRefresh}
        >
          Retry
        </Button>
      </div>
    </Alert>
  ) : null

  if (controller.summary.totalCount === 0 && !controller.selectedRun) {
    return (
      <div
        ref={rootRef}
        className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center"
        data-layout={controller.isSplitLayout ? 'split' : 'push'}
      >
        {controller.listRefreshing ? (
          <p className="text-xs text-text-secondary" role="status">
            Loading agents…
          </p>
        ) : (
          (listError ?? (
            <>
              <BotIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
              <p className="text-[13px] font-medium text-text-primary">
                No subagents in this session
              </p>
              <p className="mt-1 max-w-xs text-xs text-text-tertiary">
                When Mico delegates tasks to specialized workers, they appear here with live
                activity, approvals, and worktree diffs.
              </p>
            </>
          ))
        )}
      </div>
    )
  }

  const treePane = (className?: string): React.JSX.Element => (
    <AgentsTreePane
      activeCount={controller.activeCount}
      attentionCount={controller.attentionCount}
      className={className}
      filterMode={controller.filterMode}
      isRefreshing={controller.listRefreshing}
      selectedRunId={controller.effectiveSelectedRunId}
      totalCount={controller.summary.totalCount}
      treeListRef={treeListRef}
      visibleItems={controller.visibleItems}
      onFilterChange={controller.setFilterMode}
      onFocusRun={controller.setFocusedRunId}
      onRefresh={controller.handleRefresh}
      onSelectRun={(runId) => controller.handleSelectRun(runId)}
      onTreeKeyDown={controller.handleTreeKeyDown}
    />
  )

  const draftKey = JSON.stringify([sessionId, controller.effectiveSelectedRunId])
  const inspectorPane = (showBackButton: boolean): React.JSX.Element => (
    <AgentsInspectorPane
      key={controller.effectiveSelectedRunId}
      composerText={drafts.get(draftKey) ?? ''}
      onComposerChange={(text) => {
        setDrafts((current) => {
          const next = new Map(current)
          if (text) next.set(draftKey, text)
          else next.delete(draftKey)
          return next
        })
      }}
      actionBusy={controller.actionBusy}
      sendingMessage={controller.sendingMessage}
      requestingWrapUp={controller.requestingWrapUp}
      activeSubTab={controller.activeInspectorTab}
      bubbledApproval={controller.selectedBubbledApproval}
      detail={controller.detail}
      enableApprovalShortcuts={enableApprovalShortcuts}
      feedback={controller.currentFeedback}
      mergeResult={controller.currentMergeFeedback}
      parentRun={controller.parentRun}
      run={controller.selectedRun}
      sessionId={sessionId}
      showBackButton={showBackButton}
      siblingCount={controller.siblingCount}
      siblingIndex={controller.siblingIndex}
      onAbort={controller.handleAbort}
      onBack={() => controller.handleSelectRun(null)}
      onDiscardWorktree={controller.handleDiscardWorktree}
      onMergeWorktree={controller.handleMergeWorktree}
      onRefreshWorktreeDiff={controller.handleRefreshWorktreeDiff}
      onRespondApproval={onRespondApproval}
      onMessage={controller.handleMessage}
      onRefresh={controller.handleRefresh}
      onSelectRun={(runId) => controller.handleSelectRun(runId)}
      onSelectSibling={controller.handleSelectSibling}
      onSubTabChange={controller.setActiveInspectorTab}
      onWrapUp={controller.handleWrapUp}
    />
  )

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-primary"
      data-layout={controller.isSplitLayout ? 'split' : 'push'}
    >
      {listError}
      {controller.isSplitLayout ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {treePane('w-[220px] shrink-0 border-r border-border-hairline')}
          {inspectorPane(false)}
        </div>
      ) : controller.effectiveSelectedRunId !== null ? (
        inspectorPane(true)
      ) : (
        treePane('flex-1')
      )}
    </div>
  )
}

export { AgentsTab, type AgentsTabProps }
