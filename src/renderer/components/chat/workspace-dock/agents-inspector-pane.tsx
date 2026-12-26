import type {
  ContextProjectionArtifactPreview,
  SubagentRunRecord,
  SubagentRunState
} from '@mico/protocol'
import { Alert, Badge, Button, IconTooltipButton, Spinner, Textarea } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { getDesktopApi } from '@renderer/api'
import {
  type BubbledSubagentApproval,
  isRunActive,
  type SubagentDetailEntry
} from '@renderer/stores'
import type { ChatAPI } from '@shared/ipc/contracts'
import type { AgentsMergeWorktreeResponse } from '@shared/ipc/schemas/agents'
import {
  ArrowLeftIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FileTextIcon,
  GitBranchIcon,
  PlayIcon,
  SendHorizontalIcon,
  SquareIcon,
  WrapTextIcon
} from 'lucide-react'
import * as React from 'react'
import { AgentsApprovalStrip } from './agents-approval-strip'
import { AgentsWorktreeDiff } from './agents-worktree-diff'
import {
  type AgentsActionFeedback,
  type AgentsInspectorSubTab,
  formatCompactTokens,
  formatElapsedDuration,
  formatEventKindLabel,
  formatRoleLabel,
  formatSubagentStateLabel
} from './use-agents-tab'

function getStateBadgeVariant(
  state: SubagentRunState
): 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' {
  switch (state) {
    case 'waiting_approval':
    case 'partial_budget':
    case 'timeout':
    case 'waiting_merge':
      return 'warning'
    case 'failed':
      return 'destructive'
    case 'completed':
    case 'merged':
      return 'success'
    case 'running':
    case 'wrapping_up':
      return 'default'
    case 'queued':
    case 'aborted':
    case 'discarded':
      return 'secondary'
  }
}

function formatEventTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return ''
  }
}

interface ArtifactPreviewState {
  readonly handle: string | null
  readonly status: 'idle' | 'loading' | 'loaded' | 'error'
  readonly preview: ContextProjectionArtifactPreview | null
}

interface AgentsInspectorPaneProps {
  readonly sessionId: string
  readonly run: SubagentRunRecord | null
  readonly parentRun: SubagentRunRecord | null
  readonly detail: SubagentDetailEntry | null
  readonly bubbledApproval: BubbledSubagentApproval | null
  readonly activeSubTab: AgentsInspectorSubTab
  readonly showBackButton: boolean
  readonly siblingCount: number
  readonly siblingIndex: number
  readonly actionBusy: boolean
  readonly feedback: AgentsActionFeedback | null
  readonly mergeResult: AgentsMergeWorktreeResponse | null
  readonly enableApprovalShortcuts?: boolean
  readonly onRespondApproval?: ChatAPI['respondToPermission']
  readonly onBack: () => void
  readonly onSelectRun: (runId: string) => void
  readonly onSelectSibling: (direction: -1 | 1) => void
  readonly onSubTabChange: (tab: AgentsInspectorSubTab) => void
  readonly onSteer: (message: string) => Promise<boolean>
  readonly onResume: (message: string) => Promise<boolean>
  readonly onWrapUp: () => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onRefreshWorktreeDiff: () => void
  readonly onMergeWorktree: () => Promise<void>
  readonly onDiscardWorktree: () => Promise<void>
}

function AgentsInspectorPane({
  sessionId,
  run,
  parentRun,
  detail,
  bubbledApproval,
  activeSubTab,
  showBackButton,
  siblingCount,
  siblingIndex,
  actionBusy,
  feedback,
  mergeResult,
  enableApprovalShortcuts = true,
  onRespondApproval,
  onBack,
  onSelectRun,
  onSelectSibling,
  onSubTabChange,
  onSteer,
  onResume,
  onWrapUp,
  onAbort,
  onRefreshWorktreeDiff,
  onMergeWorktree,
  onDiscardWorktree
}: AgentsInspectorPaneProps): React.JSX.Element {
  const [composerText, setComposerText] = React.useState('')
  const [artifactState, setArtifactState] = React.useState<ArtifactPreviewState>({
    handle: null,
    status: 'idle',
    preview: null
  })
  const composerRef = React.useRef<HTMLTextAreaElement | null>(null)

  const handleLoadArtifact = React.useCallback(async (): Promise<void> => {
    const handle = run?.artifactHandle
    const reader = getDesktopApi()?.sessions?.readArtifactPreview
    if (!handle || !reader) return
    setArtifactState({ handle, status: 'loading', preview: null })
    try {
      const preview = await reader({ sessionId, handle })
      setArtifactState({ handle, status: 'loaded', preview })
    } catch {
      setArtifactState({ handle, status: 'error', preview: null })
    }
  }, [run?.artifactHandle, sessionId])

  if (!run) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <BotIcon aria-hidden="true" className="mb-2 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">Select an agent</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Inspect live output, tool milestones, pending approvals, or isolated worktree diffs.
        </p>
      </div>
    )
  }

  const active = isRunActive(run.state)
  const isWrappingUp = run.state === 'wrapping_up'
  const hasWorktree = Boolean(run.worktree && run.worktree.state !== 'none')
  const worktreeFileCount =
    detail?.worktreeDiff?.files.length ?? run.worktree?.diffStat?.filesChanged ?? 0
  const canResume = !active && (detail?.hasHistory ?? true)

  const deltas = detail?.deltas
  const liveOutputText = [deltas?.text, deltas?.output].filter(Boolean).join('')
  const liveReasoningText = deltas?.reasoning ?? ''
  const liveTerminalText = [deltas?.stdout, deltas?.stderr].filter(Boolean).join('\n')
  const hasLiveDeltas = Boolean(liveOutputText || liveReasoningText || liveTerminalText)
  const events = detail?.events ?? []

  const activeArtifactState =
    artifactState.handle === (run.artifactHandle ?? null) ? artifactState : null

  const submitComposer = async (): Promise<void> => {
    const trimmed = composerText.trim()
    if (!trimmed || actionBusy) return
    const ok = active ? await onSteer(trimmed) : await onResume(trimmed)
    if (ok) {
      setComposerText('')
    }
  }

  const headline = run.title?.trim() || run.workerId

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-primary">
      <div className="shrink-0 space-y-2 border-b border-border-hairline px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          {showBackButton ? (
            <IconTooltipButton
              className="size-7 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              icon={<ArrowLeftIcon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label="Back to agents list"
              size="icon-sm"
              tooltip="Back to agents"
              type="button"
              onClick={onBack}
            />
          ) : null}

          <Badge ink={false} size="sm" variant="secondary">
            {formatRoleLabel(run.role)}
          </Badge>
          <span
            className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-primary"
            title={headline}
          >
            {headline}
          </span>
          <Badge ink={false} size="sm" variant={getStateBadgeVariant(run.state)}>
            {formatSubagentStateLabel(run.state)}
          </Badge>

          {siblingCount > 1 ? (
            <div className="flex shrink-0 items-center gap-0.5 pl-1">
              <IconTooltipButton
                className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                icon={<ChevronLeftIcon aria-hidden="true" className="size-3.5" />}
                ink={false}
                label="Previous agent"
                size="icon-xs"
                tooltip="Previous agent ([)"
                type="button"
                onClick={() => onSelectSibling(-1)}
              />
              <span className="px-0.5 text-[10px] text-text-tertiary tabular-nums">
                {siblingIndex >= 0 ? `${siblingIndex + 1}/${siblingCount}` : siblingCount}
              </span>
              <IconTooltipButton
                className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                icon={<ChevronRightIcon aria-hidden="true" className="size-3.5" />}
                ink={false}
                label="Next agent"
                size="icon-xs"
                tooltip="Next agent (])"
                type="button"
                onClick={() => onSelectSibling(1)}
              />
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-text-tertiary">
            {parentRun ? (
              <button
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                type="button"
                onClick={() => onSelectRun(parentRun.runId)}
              >
                <span>Parent: {parentRun.title?.trim() || formatRoleLabel(parentRun.role)}</span>
              </button>
            ) : null}
            <span className="tabular-nums">
              {run.budget.stepsUsed}/{run.budget.maxSteps} steps
            </span>
            <span className="tabular-nums">{formatCompactTokens(run.usage.totalTokens)}</span>
            {run.budget.elapsedMs > 0 ? (
              <span className="tabular-nums">{formatElapsedDuration(run.budget.elapsedMs)}</span>
            ) : null}
            {run.delegationDepth > 1 ? <span>Depth {run.delegationDepth}</span> : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {active ? (
              <>
                <Button
                  disabled={actionBusy || isWrappingUp}
                  ink={false}
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => void onWrapUp()}
                >
                  <WrapTextIcon aria-hidden="true" className="size-3" />
                  Force Wrap-Up
                </Button>
                <Button
                  disabled={actionBusy}
                  ink={false}
                  size="xs"
                  type="button"
                  variant="destructive"
                  onClick={() => void onAbort()}
                >
                  <SquareIcon aria-hidden="true" className="size-3" />
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                disabled={actionBusy || !canResume}
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={() => composerRef.current?.focus()}
              >
                <PlayIcon aria-hidden="true" className="size-3" />
                Resume
              </Button>
            )}
          </div>
        </div>

        <div
          aria-label="Agent details view"
          className="flex items-center gap-1 pt-0.5"
          role="tablist"
        >
          <button
            aria-selected={activeSubTab === 'activity'}
            className={cn(
              'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
              activeSubTab === 'activity'
                ? 'bg-surface-active text-text-primary'
                : 'text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
            )}
            role="tab"
            type="button"
            onClick={() => onSubTabChange('activity')}
          >
            Activity
          </button>
          <button
            aria-selected={activeSubTab === 'changes'}
            className={cn(
              'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
              activeSubTab === 'changes'
                ? 'bg-surface-active text-text-primary'
                : 'text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
            )}
            role="tab"
            type="button"
            onClick={() => onSubTabChange('changes')}
          >
            <GitBranchIcon aria-hidden="true" className="size-3" />
            <span>Changes</span>
            {hasWorktree && worktreeFileCount > 0 ? (
              <span className="text-[11px] tabular-nums text-text-tertiary">
                {worktreeFileCount}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      <AgentsApprovalStrip
        bubbledApproval={bubbledApproval}
        enableGlobalShortcuts={enableApprovalShortcuts}
        run={run}
        onRespond={onRespondApproval}
      />

      {feedback ? (
        <div className="shrink-0 border-b border-border-hairline px-3 py-2">
          <Alert
            className="rounded-lg border-0 px-2.5 py-1.5 text-xs"
            ink={false}
            variant={feedback.tone === 'error' ? 'destructive' : 'default'}
          >
            {feedback.tone === 'error' ? (
              <CircleAlertIcon aria-hidden="true" className="size-3.5" />
            ) : null}
            <p className="col-start-2">{feedback.message}</p>
          </Alert>
        </div>
      ) : null}

      {activeSubTab === 'changes' ? (
        <AgentsWorktreeDiff
          actionBusy={actionBusy}
          diff={detail?.worktreeDiff ?? null}
          error={detail?.worktreeDiffError ?? null}
          loading={detail?.worktreeDiffLoading ?? false}
          mergeResult={mergeResult}
          run={run}
          onDiscard={onDiscardWorktree}
          onMerge={onMergeWorktree}
          onRefresh={onRefreshWorktreeDiff}
        />
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 text-xs">
          <div className="rounded-lg border border-border-hairline bg-surface-well/45 px-3 py-2">
            <p className="text-[11px] font-medium text-text-tertiary">Task</p>
            <p className="mt-0.5 leading-relaxed whitespace-pre-wrap text-text-primary wrap-anywhere">
              {run.task}
            </p>
            {run.forkFallbackReason ? (
              <p className="mt-1.5 text-[11px] text-text-tertiary">
                Context mode: {run.effectiveContextMode ?? run.contextMode} (fork fallback:{' '}
                {run.forkFallbackReason.replaceAll('_', ' ')})
              </p>
            ) : null}
          </div>

          {run.error ? (
            <Alert
              className="rounded-lg border-0 px-3 py-2 text-xs"
              ink={false}
              variant="destructive"
            >
              <CircleAlertIcon aria-hidden="true" className="size-3.5" />
              <p className="col-start-2 whitespace-pre-wrap wrap-anywhere">{run.error}</p>
            </Alert>
          ) : null}

          {detail?.error ? (
            <Alert
              className="rounded-lg border-0 px-3 py-2 text-xs"
              ink={false}
              variant="destructive"
            >
              <CircleAlertIcon aria-hidden="true" className="size-3.5" />
              <p className="col-start-2">{detail.error}</p>
            </Alert>
          ) : null}

          {hasLiveDeltas ? (
            <section
              aria-label="Live agent output"
              className="space-y-2 rounded-lg border border-border-hairline bg-surface-primary p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                  {active ? <Spinner className="size-3 text-brand" /> : null}
                  <span>Live stream</span>
                </span>
                {deltas && deltas.lastStep > 0 ? (
                  <span className="text-[10px] text-text-tertiary tabular-nums">
                    Step {deltas.lastStep}
                  </span>
                ) : null}
              </div>

              {liveReasoningText ? (
                <details className="rounded-md bg-surface-well/55 px-2.5 py-1.5 text-[11px] text-text-secondary">
                  <summary className="cursor-pointer font-medium text-text-tertiary">
                    Thinking
                  </summary>
                  <pre className="mt-1.5 font-sans whitespace-pre-wrap wrap-anywhere text-text-secondary">
                    {liveReasoningText}
                  </pre>
                </details>
              ) : null}

              {liveOutputText ? (
                <div className="leading-relaxed whitespace-pre-wrap wrap-anywhere text-text-primary">
                  {liveOutputText}
                </div>
              ) : null}

              {liveTerminalText ? (
                <pre className="max-h-40 overflow-auto rounded-md bg-code-body p-2 font-mono text-[11px] whitespace-pre-wrap text-text-secondary">
                  {liveTerminalText}
                </pre>
              ) : null}
            </section>
          ) : null}

          {run.summary ? (
            <section
              aria-label="Agent summary"
              className="space-y-1.5 rounded-lg border border-border-hairline bg-surface-well/30 p-3"
            >
              <p className="text-[11px] font-medium text-text-tertiary">Summary</p>
              <p className="leading-relaxed whitespace-pre-wrap wrap-anywhere text-text-primary">
                {run.summary}
              </p>
            </section>
          ) : null}

          {run.artifactHandle ? (
            <section
              aria-label="Saved full report"
              className="space-y-2 rounded-lg border border-border-hairline bg-surface-well/30 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                  <FileTextIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
                  <span>Full spilled output</span>
                </span>
                {getDesktopApi()?.sessions?.readArtifactPreview ? (
                  <Button
                    disabled={activeArtifactState?.status === 'loading'}
                    ink={false}
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={() => void handleLoadArtifact()}
                  >
                    {activeArtifactState?.status === 'loading'
                      ? 'Loading…'
                      : activeArtifactState?.status === 'loaded'
                        ? 'Reload output'
                        : 'Load full output'}
                  </Button>
                ) : null}
              </div>
              {activeArtifactState?.status === 'error' ? (
                <p className="text-[11px] text-destructive">
                  Could not load the saved artifact preview.
                </p>
              ) : null}
              {activeArtifactState?.status === 'loaded' && activeArtifactState.preview ? (
                <pre className="max-h-60 overflow-auto rounded-md bg-code-body p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-text-primary">
                  {activeArtifactState.preview.text}
                </pre>
              ) : null}
            </section>
          ) : null}

          <section aria-label="Agent timeline" className="space-y-1.5">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-medium text-text-tertiary">Timeline</p>
              {detail?.loading ? <Spinner className="size-3 text-text-tertiary" /> : null}
            </div>
            {events.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border-hairline px-3 py-4 text-center text-[11px] text-text-tertiary">
                {detail?.loading ? 'Loading milestones…' : 'No milestones recorded yet.'}
              </p>
            ) : (
              <ol className="space-y-1.5">
                {events.map((event) => (
                  <li
                    className="flex items-start gap-2 rounded-lg border border-border-hairline/70 bg-surface-primary px-2.5 py-1.5"
                    key={event.id}
                  >
                    <span className="shrink-0 font-mono text-[10px] text-text-tertiary tabular-nums">
                      {formatEventTime(event.timestamp)}
                    </span>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-text-primary">
                          {formatEventKindLabel(event.kind)}
                        </span>
                        {event.toolName ? (
                          <span className="rounded bg-surface-well px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                            {event.toolName}
                          </span>
                        ) : null}
                        {event.state ? (
                          <span className="text-[10px] text-text-tertiary">
                            {formatSubagentStateLabel(event.state)}
                          </span>
                        ) : null}
                      </div>
                      {event.message ? (
                        <p className="leading-snug whitespace-pre-wrap wrap-anywhere text-text-secondary">
                          {event.message}
                        </p>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}

      <form
        className="shrink-0 border-t border-border-hairline bg-surface-primary p-2.5"
        onSubmit={(event) => {
          event.preventDefault()
          void submitComposer()
        }}
      >
        <div className="flex items-end gap-2">
          <Textarea
            ref={composerRef}
            aria-label={active ? 'Steer agent' : 'Resume agent with follow-up'}
            className="max-h-24 min-h-9 flex-1 resize-none rounded-lg text-xs"
            disabled={actionBusy || (!active && !canResume)}
            ink={false}
            placeholder={
              active
                ? 'Steer this agent mid-run…'
                : canResume
                  ? 'Send a follow-up to resume this agent…'
                  : 'History is unavailable for resuming this agent.'
            }
            rows={1}
            value={composerText}
            onChange={(event) => setComposerText(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (
                event.key === 'Enter' &&
                (event.metaKey || event.ctrlKey) &&
                !event.shiftKey &&
                !event.altKey
              ) {
                event.preventDefault()
                void submitComposer()
              }
            }}
          />
          <Button
            disabled={actionBusy || !composerText.trim() || (!active && !canResume)}
            ink={false}
            size="sm"
            type="submit"
            variant="default"
          >
            <SendHorizontalIcon aria-hidden="true" className="size-3.5" />
            <span>{active ? 'Steer' : 'Resume'}</span>
          </Button>
        </div>
      </form>
    </div>
  )
}

export { AgentsInspectorPane, type AgentsInspectorPaneProps }
