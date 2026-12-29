import type {
  ContextProjectionArtifactPreview,
  SubagentEventRecord,
  SubagentRunRecord,
  SubagentRunState
} from '@mico/protocol'
import {
  Alert,
  Badge,
  Button,
  EnsureTooltipProvider,
  IconTooltipButton,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { getDesktopApi } from '@renderer/api'
import { ACCESS_LABELS, approvalModeLabel } from '@renderer/lib/permission-modes'
import {
  type BubbledSubagentApproval,
  isRunActive,
  type SubagentDetailDeltas,
  type SubagentDetailEntry,
  type SubagentDetailMeta,
  useSubagentDeltas,
  useSubagentLiveActivity
} from '@renderer/stores'
import type { ChatAPI } from '@shared/ipc/contracts'
import type { AgentsMergeWorktreeResponse } from '@shared/ipc/schemas/agents'
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FileTextIcon,
  FlagIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldIcon,
  SignpostIcon,
  SquareIcon
} from 'lucide-react'
import * as React from 'react'
import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import { isComposerImeKey, isComposerSendKey } from '../composer/composer-keydown'
import { ComposerSurface } from '../composer/composer-surface'
import { useChatComposerDraft } from '../composer/draft/composer-drafts'
import { readString } from '../conversation/tools/json-decode'
import {
  type SubagentGlyphTone,
  SubagentLiveDuration,
  SubagentStateGlyph
} from '../subagent-status-glyph'
import { formatElapsedDuration, formatSubagentSteps } from '../subagent-steps'
import { pendingParentQuestion } from '../subagent-tools'
import { AgentsApprovalStrip } from './agents-approval-strip'
import { AgentsConversation, agentExchanges } from './agents-conversation'
import { AgentsWorktreeDiff } from './agents-worktree-diff'
import {
  type AgentsActionFeedback,
  type AgentsInspectorSubTab,
  formatCompactTokens,
  formatEventKindLabel,
  formatRoleLabel,
  formatSubagentStateLabel
} from './use-agents-tab'

function getInspectorRunTone(state: SubagentRunState): SubagentGlyphTone {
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
    case 'queued':
    case 'aborted':
    case 'discarded':
      return 'muted'
  }
}

function getStateBadgeVariant(
  state: SubagentRunState
): 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning' {
  switch (state) {
    case 'waiting_approval':
    case 'waiting_parent':
    case 'needs_decision':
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

const EVENT_TIME_FORMATTER = (() => {
  try {
    return new Intl.DateTimeFormat([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return null
  }
})()

const formattedEventTimeCache = new WeakMap<SubagentEventRecord, string>()

function formatEventTime(timestamp: number): string {
  try {
    if (EVENT_TIME_FORMATTER) {
      return EVENT_TIME_FORMATTER.format(timestamp)
    }
    return new Date(timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return ''
  }
}

function formatMilestoneEventTime(event: SubagentEventRecord): string {
  const cached = formattedEventTimeCache.get(event)
  if (cached !== undefined) return cached
  const formatted = formatEventTime(event.timestamp)
  formattedEventTimeCache.set(event, formatted)
  return formatted
}

function readInlineDetailDeltas(
  detail: SubagentDetailMeta | SubagentDetailEntry | null
): SubagentDetailDeltas | undefined {
  return detail && 'deltas' in detail ? detail.deltas : undefined
}

const AgentLiveTerminalFallback = React.memo(function AgentLiveTerminalFallback({
  sessionId,
  runId,
  active,
  fallbackDeltas
}: {
  readonly sessionId: string
  readonly runId: string
  readonly active: boolean
  readonly fallbackDeltas?: SubagentDetailDeltas
}): React.JSX.Element | null {
  const storeDeltas = useSubagentDeltas(sessionId, active ? runId : null)
  const deltas =
    fallbackDeltas && fallbackDeltas.updatedAt > storeDeltas.updatedAt
      ? fallbackDeltas
      : storeDeltas
  const hasToolScopedTerminal = Object.keys(deltas.byToolCallId).length > 0
  if (hasToolScopedTerminal) return null
  const liveTerminalText = [deltas.stdout, deltas.stderr].filter(Boolean).join('\n')
  if (!liveTerminalText) return null
  return (
    <pre className="max-h-40 overflow-auto rounded-md bg-code-body p-2 font-mono text-[11px] whitespace-pre-wrap text-text-secondary">
      {liveTerminalText}
    </pre>
  )
})

function formatWrapUp(
  run: SubagentRunRecord,
  detail: SubagentDetailMeta | SubagentDetailEntry | null
): string {
  const transition = detail?.events.findLast((event) => event.kind === 'state_changed')
  const reason = transition?.state === 'wrapping_up' ? transition.payload?.reason : undefined
  const { maxSteps, maxToolCalls } = run.budget
  const report = 'The agent prepared its report with tools disabled.'
  switch (reason) {
    case 'step_limit':
      return `The agent used all ${maxSteps} work ${maxSteps === 1 ? 'step' : 'steps'}. ${report}`
    case 'tool_call_limit':
      return `The agent used all ${maxToolCalls} tool ${maxToolCalls === 1 ? 'call' : 'calls'}. ${report}`
    case 'output_token_limit':
      return `The agent reached its output token limit. ${report}`
    case 'time_limit':
      return `The agent reached its active time limit. ${report}`
    case 'stop_wrap_up':
      return `An early wrap-up was requested. ${report}`
    default:
      return 'The agent reached its work budget. The final report cannot make file changes.'
  }
}

interface ArtifactPreviewState {
  readonly handle: string | null
  readonly status: 'idle' | 'loading' | 'loaded' | 'error'
  readonly preview: ContextProjectionArtifactPreview | null
}

interface AgentsInspectorPaneProps {
  readonly expanded?: boolean
  readonly onMainChat?: () => void
  readonly sessionId: string
  readonly run: SubagentRunRecord | null
  readonly parentRun: SubagentRunRecord | null
  readonly detail: SubagentDetailMeta | SubagentDetailEntry | null
  readonly bubbledApproval: BubbledSubagentApproval | null
  readonly activeSubTab: AgentsInspectorSubTab
  readonly showBackButton: boolean
  readonly siblingCount: number
  readonly siblingIndex: number
  readonly actionBusy: boolean
  readonly sendingMessage: boolean
  readonly requestingWrapUp: boolean
  readonly feedback: AgentsActionFeedback | null
  readonly mergeResult: AgentsMergeWorktreeResponse | null
  readonly enableApprovalShortcuts?: boolean
  readonly onRespondApproval?: ChatAPI['respondToPermission']
  readonly onBack: () => void
  readonly onSelectRun: (runId: string) => void
  readonly onSelectSibling: (direction: -1 | 1) => void
  readonly onSubTabChange: (tab: AgentsInspectorSubTab) => void
  readonly onMessage: (
    message: string,
    mode: 'steer' | 'resume',
    replyTo?: string
  ) => Promise<boolean>
  readonly onRefresh: () => void
  readonly onWrapUp: () => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onRefreshWorktreeDiff: () => void
  readonly onMergeWorktree: () => Promise<void>
  readonly onDiscardWorktree: () => Promise<void>
}

interface AgentComposerBarProps {
  readonly draftKey: string
  readonly active: boolean
  readonly waiting: boolean
  readonly replyTo: string | undefined
  readonly canResume: boolean
  readonly composerDisabled: boolean
  readonly detailLoading: boolean
  readonly resumeUnavailableReason: string | undefined
  readonly scrollToEndRef: React.RefObject<(() => void) | null>
  readonly onMessage: (
    message: string,
    mode: 'steer' | 'resume',
    replyTo?: string
  ) => Promise<boolean>
}

const AgentComposerBar = React.memo(function AgentComposerBar({
  draftKey,
  active,
  waiting,
  replyTo,
  canResume,
  composerDisabled,
  detailLoading,
  resumeUnavailableReason,
  scrollToEndRef,
  onMessage
}: AgentComposerBarProps): React.JSX.Element {
  const sendKey = useReadingPreference('sendKey')
  const [{ text: composerText }, draft] = useChatComposerDraft(draftKey)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)

  const submitComposer = async (): Promise<void> => {
    const trimmed = composerText.trim()
    if (!trimmed || composerDisabled) return
    const acknowledge = draft.captureAcknowledge()
    const ok = await onMessage(trimmed, active ? 'steer' : 'resume', replyTo)
    if (ok) {
      acknowledge()
      scrollToEndRef.current?.()
    }
  }

  return (
    <form
      className="chat-composer mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] shrink-0 px-4 pt-3 pb-5 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
      onSubmit={(event) => {
        event.preventDefault()
        void submitComposer()
      }}
    >
      {resumeUnavailableReason ? (
        <p className="mb-2 text-xs text-text-secondary wrap-anywhere" role="status">
          {resumeUnavailableReason}
        </p>
      ) : null}
      <ComposerSurface textareaRef={textareaRef}>
        <Textarea
          ref={textareaRef}
          aria-label={
            waiting ? 'Reply to agent' : active ? 'Steer agent' : 'Resume agent with follow-up'
          }
          className="min-h-10 max-h-[min(30vh,20rem)] min-w-0 resize-none border-0 px-2 py-2 text-[length:var(--chat-reply-size,0.9375rem)] leading-6 shadow-none focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent"
          disabled={composerDisabled}
          ink={false}
          placeholder={
            waiting
              ? replyTo
                ? 'Reply to this agent…'
                : 'Waiting for the question…'
              : active
                ? 'Message this agent…'
                : canResume
                  ? 'Send a follow-up…'
                  : resumeUnavailableReason
                    ? 'Resume unavailable'
                    : detailLoading
                      ? 'Loading agent history…'
                      : 'History is unavailable for resuming this agent.'
          }
          rows={1}
          value={composerText}
          onChange={(event) => draft.observe(event.target.value)}
          onKeyDown={(event) => {
            if (isComposerImeKey(event.nativeEvent) || event.defaultPrevented) return
            if (isComposerSendKey(event, sendKey)) {
              event.preventDefault()
              if (!event.repeat) void submitComposer()
            }
          }}
        />
        <Button
          className="self-end rounded-full"
          disabled={composerDisabled || !composerText.trim()}
          size="sm"
          type="submit"
          variant={active && !waiting ? 'secondary' : 'default'}
        >
          {active && !waiting ? (
            <SignpostIcon aria-hidden="true" className="size-3.5" />
          ) : (
            <ArrowUpIcon aria-hidden="true" className="size-3.5" />
          )}
          <span>{waiting ? 'Reply' : active ? 'Steer' : 'Resume'}</span>
        </Button>
      </ComposerSurface>
    </form>
  )
})

const AgentsInspectorPane = React.memo(function AgentsInspectorPane({
  expanded = false,
  onMainChat,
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
  sendingMessage,
  requestingWrapUp,
  feedback,
  mergeResult,
  enableApprovalShortcuts = true,
  onRespondApproval,
  onBack,
  onSelectRun,
  onSelectSibling,
  onSubTabChange,
  onMessage,
  onRefresh,
  onWrapUp,
  onAbort,
  onRefreshWorktreeDiff,
  onMergeWorktree,
  onDiscardWorktree
}: AgentsInspectorPaneProps): React.JSX.Element {
  const active = Boolean(run && isRunActive(run.state))
  const blocked = run?.state === 'waiting_parent'
  const question =
    blocked || run?.state === 'running'
      ? pendingParentQuestion(detail?.events, run?.assignmentId)
      : undefined
  const [selectedQuestion, setSelectedQuestion] = React.useState<string>()
  const questionKey =
    question && JSON.stringify([sessionId, run?.runId, run?.assignmentId, question.id])
  const waiting = blocked || (questionKey !== undefined && questionKey === selectedQuestion)
  const replyTo = waiting ? question?.id : undefined
  const draftKey = `agent:${JSON.stringify([sessionId, run?.runId, run?.assignmentId, replyTo])}`
  const scrollToEndRef = React.useRef<(() => void) | null>(null)
  const exchanges = React.useMemo(
    () => agentExchanges(detail?.events ?? [], run?.assignmentId, active),
    [detail?.events, run?.assignmentId, active]
  )
  const liveActivity = useSubagentLiveActivity(sessionId, run?.runId)
  const [timelineOpen, setTimelineOpen] = React.useState<boolean>()
  const [artifactState, setArtifactState] = React.useState<ArtifactPreviewState>({
    handle: null,
    status: 'idle',
    preview: null
  })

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

  const isWrappingUp = run.state === 'wrapping_up' || (active && requestingWrapUp)
  const hasWorktree = Boolean(run.worktree && run.worktree.state !== 'none')
  const worktreeFileCount =
    detail?.worktreeDiff?.files.length ?? run.worktree?.diffStat?.filesChanged ?? 0
  const resumeUnavailableReason =
    !active && detail?.hasHistory ? detail.resumeUnavailableReason : undefined
  const canResume = !active && Boolean(detail?.hasHistory) && !resumeUnavailableReason
  const composerDisabled =
    actionBusy || sendingMessage || isWrappingUp || (!active && !canResume) || (waiting && !replyTo)

  const inlineDeltas = readInlineDetailDeltas(detail)
  const metaHasLiveText = detail && 'hasLiveText' in detail ? detail.hasLiveText : false
  const metaHasLiveReasoning =
    detail && 'hasLiveReasoning' in detail ? detail.hasLiveReasoning : false
  const hasLiveText = Boolean(metaHasLiveText || inlineDeltas?.text || inlineDeltas?.output)
  const hasLiveReasoning = Boolean(metaHasLiveReasoning || inlineDeltas?.reasoning)
  const events = detail?.events ?? []
  const hasConversationContent = Boolean(
    detail?.transcript?.length || exchanges.messages.size || hasLiveText
  )
  const showTimeline = timelineOpen ?? !hasConversationContent
  const isSpecialLifecyclePhase =
    liveActivity.phase === 'retrying' ||
    liveActivity.phase === 'compacting' ||
    liveActivity.phase === 'preparing_worktree' ||
    liveActivity.phase === 'stagger_wait' ||
    liveActivity.phase === 'verifying_merge'
  const hasLiveMessageParts = Boolean(
    hasLiveText || hasLiveReasoning || liveActivity.activeToolCount > 0
  )
  const showHeaderPhasePill =
    active &&
    Boolean(liveActivity.headline) &&
    (activeSubTab === 'changes' || (isSpecialLifecyclePhase && hasLiveMessageParts))
  const showHeaderDuration =
    run.state === 'running' ||
    run.state === 'wrapping_up' ||
    run.state === 'queued' ||
    run.budget.elapsedMs > 0

  const activeArtifactState =
    artifactState.handle === (run.artifactHandle ?? null) ? artifactState : null

  const headline = run.title?.trim() || run.task.trim() || run.workerId
  const permissionsText = `${run.isolationMode === 'worktree' ? 'Isolated worktree' : 'Shared workspace'} · ${ACCESS_LABELS[run.sandboxMode]} · ${approvalModeLabel(run.approvalMode)}`

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 space-y-1.5 border-b border-border-hairline px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {showBackButton ? (
            <IconTooltipButton
              className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              icon={<ArrowLeftIcon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label="Back to agents list"
              size="icon-xs"
              tooltip="Back to agents"
              type="button"
              onClick={onBack}
            />
          ) : null}

          {onMainChat && (
            <Button
              className="h-6 shrink-0 gap-1 px-1.5 text-xs text-text-secondary hover:text-text-primary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={onMainChat}
            >
              <MessagesSquareIcon aria-hidden="true" className="size-3" />
              Main chat
            </Button>
          )}

          {parentRun ? (
            <button
              className="inline-flex h-6 min-w-0 max-w-32 shrink cursor-pointer items-center gap-1 truncate rounded-md px-1.5 text-xs text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              title={`Parent: ${parentRun.title?.trim() || formatRoleLabel(parentRun.role)}`}
              type="button"
              onClick={() => onSelectRun(parentRun.runId)}
            >
              <span className="truncate">
                Parent: {parentRun.title?.trim() || formatRoleLabel(parentRun.role)}
              </span>
            </button>
          ) : null}

          <span
            className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-primary"
            title={headline}
          >
            {headline}
          </span>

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

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <div
            aria-label="Agent details view"
            className="flex min-w-0 items-center gap-1"
            role="tablist"
          >
            <button
              aria-selected={activeSubTab === 'activity'}
              className={cn(
                'inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
                activeSubTab === 'activity'
                  ? 'bg-surface-active text-text-primary'
                  : 'text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
              )}
              role="tab"
              type="button"
              onClick={() => onSubTabChange('activity')}
            >
              Chat
            </button>
            <button
              aria-selected={activeSubTab === 'changes'}
              className={cn(
                'inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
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

          <span className="inline-flex min-w-0 items-center gap-1.5">
            <SubagentStateGlyph
              phase={liveActivity.phase}
              seed={run.runId}
              state={run.state}
              tone={getInspectorRunTone(run.state)}
            />
            <Badge ink={false} size="sm" variant={getStateBadgeVariant(run.state)}>
              {formatSubagentStateLabel(run.state, run.worktree?.state)}
            </Badge>
            {showHeaderPhasePill && liveActivity.headline ? (
              <span
                className={cn(
                  'min-w-0 truncate text-[11px]',
                  liveActivity.phase === 'retrying' ? 'text-warning' : 'text-text-secondary'
                )}
                title={liveActivity.headline}
              >
                {liveActivity.headline}
              </span>
            ) : null}
          </span>

          {active && (
            <div role="group" aria-label="Run controls" className="ml-auto flex items-center gap-1">
              <EnsureTooltipProvider delayDuration={400} skipDelayDuration={300}>
                <Tooltip disableHoverableContent>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label="Force Wrap-Up"
                      className="h-6 gap-1 px-2 text-xs text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                      disabled={actionBusy || isWrappingUp}
                      ink={false}
                      size="xs"
                      type="button"
                      variant="ghost"
                      onClick={() => void onWrapUp()}
                    >
                      <FlagIcon aria-hidden="true" className="size-3" />
                      <span>Wrap up</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={6}>
                    Finish with a report and no further tool calls
                  </TooltipContent>
                </Tooltip>
              </EnsureTooltipProvider>
              <IconTooltipButton
                className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={actionBusy}
                label="Cancel"
                tooltip="Stop this agent"
                size="icon-xs"
                ink={false}
                icon={<SquareIcon aria-hidden="true" className="size-3" />}
                onClick={() => void onAbort()}
              />
            </div>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px] text-text-tertiary">
          <span className="shrink-0 text-text-secondary">{formatRoleLabel(run.role)}</span>
          <span aria-hidden="true" className="shrink-0">
            ·
          </span>
          <span className="shrink-0 tabular-nums">{formatSubagentSteps(run.budget)}</span>
          {run.usage.totalTokens > 0 && (
            <>
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <span className="shrink-0 tabular-nums">
                {formatCompactTokens(run.usage.totalTokens)}
              </span>
            </>
          )}
          {showHeaderDuration ? (
            <>
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <SubagentLiveDuration className="shrink-0" run={run} showQueuedWait />
            </>
          ) : null}
          {run.delegationDepth > 1 ? (
            <>
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <span className="shrink-0 tabular-nums">Depth {run.delegationDepth}</span>
            </>
          ) : null}
          <span aria-hidden="true" className="shrink-0">
            ·
          </span>
          <span
            role="group"
            aria-label="Agent permissions"
            className={cn(
              'inline-flex min-w-0 items-center gap-1 truncate',
              run.sandboxMode === 'full-access' && 'text-warning'
            )}
            title={permissionsText}
          >
            <ShieldIcon aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">{permissionsText}</span>
          </span>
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
            <p className="col-start-2 max-h-24 overflow-auto wrap-anywhere">{feedback.message}</p>
          </Alert>
        </div>
      ) : null}

      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
          expanded && activeSubTab === 'activity' && 'paper-canvas'
        )}
      >
        {activeSubTab === 'changes' ? (
          <AgentsWorktreeDiff
            actionBusy={actionBusy || sendingMessage}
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
          <AgentsConversation
            run={run}
            detail={detail}
            active={active}
            exchanges={exchanges}
            scrollToEndRef={scrollToEndRef}
          >
            <div className="space-y-4 text-xs">
              {run.forkFallbackReason ? (
                <p className="text-[11px] text-text-tertiary">
                  Context mode: {run.effectiveContextMode ?? run.contextMode} (fork fallback:{' '}
                  {run.forkFallbackReason.replaceAll('_', ' ')})
                </p>
              ) : null}

              {run.state === 'timeout' ||
              run.state === 'partial_budget' ||
              run.state === 'needs_decision' ? (
                <div className="space-y-1 rounded-lg bg-warning-surface/40 px-3 py-2 text-[13px] leading-relaxed text-text-primary">
                  <p>
                    {run.state === 'timeout'
                      ? `The agent reached its ${formatElapsedDuration(run.budget.timeoutMs)} active time limit.`
                      : run.state === 'needs_decision'
                        ? 'The agent needs a decision to continue.'
                        : formatWrapUp(run, detail)}
                    {run.worktree?.diffStat?.filesChanged === 0
                      ? ' No file changes were recorded.'
                      : run.worktree?.state === 'discarded' && worktreeFileCount > 0
                        ? ' Changes in the discarded worktree were not kept.'
                        : null}
                    {canResume ? ' Send a follow-up to resume.' : null}
                    {run.worktree?.state === 'ready_for_merge'
                      ? run.state === 'needs_decision'
                        ? ' Resume or discard the isolated changes before quitting Mico. Quitting deletes the isolated worktree.'
                        : ' Review and merge any changes you want to keep before quitting Mico. Quitting deletes the isolated worktree.'
                      : null}
                  </p>
                  {run.worktree?.state === 'ready_for_merge' ? (
                    <Button
                      className="-ml-1.5 gap-1.5 text-xs"
                      ink={false}
                      size="sm"
                      type="button"
                      variant="ghost"
                      onClick={() => onSubTabChange('changes')}
                    >
                      <GitBranchIcon aria-hidden="true" className="size-3.5" />
                      Review unmerged changes
                    </Button>
                  ) : null}
                  {run.error && (
                    <details className="group text-xs text-text-secondary">
                      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="size-3 shrink-0 text-text-tertiary transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                        />
                        <span>Technical details</span>
                      </summary>
                      <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{run.error}</p>
                    </details>
                  )}
                </div>
              ) : !active && run.error && run.error !== feedback?.message ? (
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
                  <p className="col-start-2 wrap-anywhere">{detail.error}</p>
                  <Button
                    className="col-start-2 w-fit"
                    disabled={detail.loading}
                    ink={false}
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={onRefresh}
                  >
                    Retry details
                  </Button>
                </Alert>
              ) : null}

              <AgentLiveTerminalFallback
                active={active}
                fallbackDeltas={inlineDeltas}
                runId={run.runId}
                sessionId={sessionId}
              />

              {run.artifactHandle ? (
                <section
                  aria-label="Saved full report"
                  className="space-y-2 rounded-lg border border-border-hairline bg-surface-well/30 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                      <FileTextIcon aria-hidden="true" className="size-3.5 text-text-tertiary" />
                      <span>Saved report</span>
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

              <details
                aria-label="Agent timeline"
                className="group space-y-1.5 border-t border-border-hairline pt-2"
                open={showTimeline}
                onToggle={(event) => {
                  if (event.currentTarget.open !== showTimeline)
                    setTimelineOpen(event.currentTarget.open)
                }}
              >
                <summary
                  className={cn(
                    'inline-flex cursor-pointer list-none items-center gap-1 rounded-sm font-medium tabular-nums transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none [&::-webkit-details-marker]:hidden',
                    hasConversationContent && !showTimeline
                      ? 'text-text-tertiary'
                      : 'text-text-secondary'
                  )}
                >
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-text-tertiary transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                  />
                  <span>Timeline · {events.length}</span>
                </summary>

                {!showTimeline ? null : events.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border-hairline px-3 py-4 text-center text-[11px] text-text-tertiary">
                    {detail?.loading ? 'Loading milestones…' : 'No milestones recorded yet.'}
                  </p>
                ) : (
                  <ol className="space-y-1.5">
                    {events.map((event) => {
                      const target = readString(event.payload?.target, { trim: true, min: 1 })
                      const summary = readString(event.payload?.summary, { trim: true, min: 1 })
                      return (
                        <li className="flex items-start gap-2 py-1" key={event.id}>
                          <span className="shrink-0 font-mono text-[10px] text-text-tertiary tabular-nums">
                            {formatMilestoneEventTime(event)}
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-text-primary">
                                {exchanges.timelineLabels.get(event.id) ??
                                  formatEventKindLabel(event.kind)}
                              </span>
                              {event.toolName ? (
                                <span className="rounded bg-surface-well px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                                  {event.toolName}
                                </span>
                              ) : null}
                              {target ? (
                                <span
                                  className="max-w-full truncate font-mono text-[10px] text-text-secondary"
                                  title={target}
                                >
                                  {target}
                                </span>
                              ) : null}
                              {summary && summary !== event.message ? (
                                <span
                                  className="max-w-full truncate text-[10px] text-text-tertiary"
                                  title={summary}
                                >
                                  {summary}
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
                      )
                    })}
                  </ol>
                )}
              </details>
            </div>
          </AgentsConversation>
        )}

        {question && !blocked && !isWrappingUp ? (
          <div className="mx-auto flex w-full max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] items-center gap-2 px-4 pt-2 sm:px-6">
            <span
              className="min-w-0 flex-1 truncate text-xs text-text-secondary"
              title={question.message}
            >
              {waiting
                ? 'Replying to this question'
                : 'The agent can keep working while you decide.'}
            </span>
            <Button
              className="shrink-0 text-xs"
              type="button"
              size="xs"
              ink={false}
              disabled={sendingMessage}
              variant="ghost"
              onClick={() => setSelectedQuestion(waiting ? undefined : questionKey)}
            >
              {waiting ? 'Cancel reply' : 'Reply to question'}
            </Button>
          </div>
        ) : null}
        <AgentComposerBar
          active={active}
          canResume={canResume}
          composerDisabled={composerDisabled}
          detailLoading={Boolean(detail?.loading)}
          draftKey={draftKey}
          replyTo={replyTo}
          resumeUnavailableReason={resumeUnavailableReason}
          scrollToEndRef={scrollToEndRef}
          waiting={waiting}
          onMessage={onMessage}
        />
      </div>
    </div>
  )
})

export { AgentsInspectorPane, type AgentsInspectorPaneProps }
