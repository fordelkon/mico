import { getToolPresentation } from '@mico/protocol'
import { Button } from '@mico/ui'
import { useSessionSubagentSummary } from '@renderer/stores'
import type { ReasoningUIPart } from 'ai'
import { ChevronDownIcon, ListChecksIcon } from 'lucide-react'
import * as React from 'react'

import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import { SubagentShimmerText, SubagentWorkingDots } from '../subagent-status-glyph'
import { CodeModeTrace, isCodeModeTool, useHasExemptCodeModeTool } from './tools/code-mode-trace'
import { decodeSubagentTrace, isSubagentCardTool } from './tools/subagent-trace-decoder'
import { ThinkingTrace } from './tools/thinking-trace'
import {
  getToolActivityLabel,
  getToolActivityState,
  type ToolActivityPart,
  ToolTrace
} from './tools/tool-trace'
import { ToolTraceGroup } from './tools/trace-group'

type AgentActivityPart = ReasoningUIPart | ToolActivityPart

// Consecutive read calls collapse into one group line; any other part breaks the
// group, matching Claude Code's read-group collapsing.
type TimelineSegment =
  | { kind: 'group'; parts: ToolActivityPart[] }
  | { kind: 'reasoning-group'; parts: ReasoningUIPart[] }
  | { kind: 'single'; part: ToolActivityPart }

const ALWAYS_NON_FOLDABLE_TOOL_NAMES = new Set([
  'DelegateResearch',
  'RecordTaskProgress',
  'ReadTaskProgress'
])

const CLEAN_SETTLED_SUBAGENT_STATES = new Set(['completed', 'merged', 'aborted', 'discarded'])

function isSubagentToolNonFoldable(part: ToolActivityPart, isLive: boolean): boolean {
  if (!isSubagentCardTool(part.toolName)) return false
  const rawOutput = 'output' in part ? part.output : undefined
  const decoded = decodeSubagentTrace(part.toolName, part.input, rawOutput)

  if (part.toolName === 'SendAgent' || part.toolName === 'StopAgent') {
    return decoded.entries.some((entry) => Boolean(entry.error))
  }

  if (part.toolName === 'WaitAgents') {
    if (decoded.timedOut) return true
    return decoded.entries.some(
      (entry) =>
        Boolean(entry.error) ||
        Boolean(entry.messages && entry.messages.length > 0) ||
        (entry.state !== undefined && !CLEAN_SETTLED_SUBAGENT_STATES.has(entry.state))
    )
  }

  // SpawnAgent / DelegateTask stay directly reachable when live, when any worker
  // needs attention or failed, or when a user-facing saved report is attached.
  if (isLive) return true
  if (decoded.entries.length === 0) return true
  return decoded.entries.some(
    (entry) =>
      Boolean(entry.summary) ||
      Boolean(entry.error) ||
      entry.status === 'launch_failed' ||
      entry.status === 'running_in_background' ||
      (entry.state !== undefined && !CLEAN_SETTLED_SUBAGENT_STATES.has(entry.state))
  )
}

function isSubagentSegment(segment: TimelineSegment): boolean {
  return (
    segment.kind === 'single' &&
    !segment.part.statusOnly &&
    isSubagentCardTool(segment.part.toolName)
  )
}

function completedToolSummary(tools: ToolActivityPart[]): string {
  const summaries = new Map<string, { count: number; unit: string; verb: string }>()
  for (const tool of tools) {
    const { group, unit, verb } = getToolPresentation(tool.toolName).completedSummary
    const current = summaries.get(group)
    if (current) current.count += 1
    else summaries.set(group, { count: 1, unit, verb })
  }

  return Array.from(
    summaries.values(),
    ({ count, unit, verb }) => `${verb} ${count} ${unit}${count === 1 ? '' : 's'}`
  ).join(', ')
}

function toTimelineSegments(parts: AgentActivityPart[]): TimelineSegment[] {
  const segments: TimelineSegment[] = []
  for (const part of parts) {
    if (part.type === 'reasoning') {
      const last = segments.at(-1)
      if (last?.kind === 'reasoning-group') last.parts.push(part)
      else segments.push({ kind: 'reasoning-group', parts: [part] })
    } else if (part.type === 'dynamic-tool' && part.toolName === 'Read') {
      const last = segments.at(-1)
      if (last?.kind === 'group') last.parts.push(part)
      else segments.push({ kind: 'group', parts: [part] })
    } else {
      segments.push({ kind: 'single', part })
    }
  }
  // Start groups with their first part so later arrivals retain disclosure
  // state, focus, and any mounted file or reasoning viewport.
  return segments
}

function ActivityLiveSpinner(): React.JSX.Element {
  return (
    <span aria-hidden="true" className="agent-activity__node">
      <SubagentWorkingDots className="text-text-tertiary" />
    </span>
  )
}

function AgentLoadingIndicator({ label = 'Thinking' }: { label?: string }): React.JSX.Element {
  return (
    <section aria-label="Agent activity" className="agent-activity">
      <div className="agent-activity__live-status" role="status">
        <ActivityLiveSpinner />
        <SubagentShimmerText active>{label}</SubagentShimmerText>
      </div>
    </section>
  )
}

/** The timeline owns order and disclosure; the transcript owns scroll following. */
const AgentActivityTimeline = React.memo(function AgentActivityTimeline({
  id,
  sessionId,
  isSettled = false,
  isStreaming,
  isRetrying = false,
  parts,
  onOpenAgent
}: {
  id: string
  sessionId?: string
  isSettled?: boolean
  isStreaming: boolean
  isRetrying?: boolean
  parts: AgentActivityPart[]
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const isLive = isStreaming && !isSettled && !isRetrying
  // Keep details open when the user watched this turn stream live so finishing
  // never causes a jarring 200-600px upward collapse jump; historical loaded
  // timelines mount settled and start auto-folded cleanly.
  const [keepDetailsOpen, setKeepDetailsOpen] = React.useState(() => isLive)
  const [hasExpanded, setHasExpanded] = React.useState(() => isLive)
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const timelineId = React.useId()
  const segments = React.useMemo(() => toTimelineSegments(parts), [parts])
  const tools = React.useMemo(
    () => parts.filter((part): part is ToolActivityPart => part.type === 'dynamic-tool'),
    [parts]
  )

  let awaitingApproval = false
  let failed = 0
  let denied = 0
  let incomplete = 0
  let hasNonFoldableTool = false
  const active: ToolActivityPart[] = []
  const completed: ToolActivityPart[] = []
  for (const part of tools) {
    if (isLive && part.permission?.state === 'pending') awaitingApproval = true
    const state = getToolActivityState(part, isLive)
    if (state === 'failed') failed += 1
    else if (state === 'denied') denied += 1
    else if (state === 'incomplete') incomplete += 1
    else if (state === 'completed') completed.push(part)
    else if (state === 'preparing' || state === 'executing' || state === 'streaming-output') {
      active.push(part)
    }
    if (
      !hasNonFoldableTool &&
      (ALWAYS_NON_FOLDABLE_TOOL_NAMES.has(part.toolName) || isSubagentToolNonFoldable(part, isLive))
    ) {
      hasNonFoldableTool = true
    }
  }

  const summary = completed.length
    ? completedToolSummary(completed)
    : tools.length
      ? null
      : 'Thought'
  const subagentSummary = useSessionSubagentSummary(isLive && sessionId ? sessionId : null)
  const activeBackgroundAgents = subagentSummary.runningCount + subagentSummary.wrappingUpCount
  const liveLabel = awaitingApproval
    ? 'Waiting for your approval'
    : active.length > 1
      ? `Running ${active.length} tools`
      : active.length === 1
        ? getToolActivityLabel(active[0])
        : parts.some((part) => part.type === 'reasoning' && part.state === 'streaming') ||
            !parts.length
          ? 'Thinking'
          : 'Working'
  const workingRowLabel =
    liveLabel === 'Working' && activeBackgroundAgents > 0
      ? `Waiting on ${activeBackgroundAgents} background ${activeBackgroundAgents === 1 ? 'agent' : 'agents'}`
      : 'Working'
  const effectiveLiveLabel = liveLabel === 'Working' ? workingRowLabel : liveLabel
  const label = [
    isLive ? effectiveLiveLabel : summary,
    denied ? `${denied} ${denied === 1 ? 'tool' : 'tools'} denied` : null,
    failed ? `${failed} ${failed === 1 ? 'tool' : 'tools'} failed` : null,
    incomplete ? `${incomplete} ${incomplete === 1 ? 'tool' : 'tools'} interrupted` : null
  ]
    .filter(Boolean)
    .join(', ')
  // A long, successful run can yield the reading column to the answer. If the
  // user inspected a row while it ran, keep that row and its viewport mounted.
  // Successful delegations and progress updates can still report failures or blockers.
  const foldTimeline = useReadingPreference('foldTimeline')
  const hasExemptCodeMode = useHasExemptCodeModeTool(tools, isLive)
  const canFold =
    foldTimeline &&
    (!isStreaming || isSettled) &&
    segments.length >= 4 &&
    tools.length > 0 &&
    completed.length === tools.length &&
    !hasExemptCodeMode &&
    !hasNonFoldableTool
  const shouldRenderSegments = !canFold || keepDetailsOpen || hasExpanded
  const waitingForNextPart = isLive && liveLabel === 'Working'
  const waitingKey = waitingForNextPart ? `${id}:${parts.length}:${liveLabel}` : null
  const [readyWaitingKey, setReadyWaitingKey] = React.useState<string | null>(null)

  // Brief inter-tool pauses should not bounce the transcript height up and down.
  React.useEffect(() => {
    if (!waitingKey) return
    const timer = window.setTimeout(() => setReadyWaitingKey(waitingKey), 220)
    return () => window.clearTimeout(timer)
  }, [waitingKey])

  const showWorkingRow = waitingKey !== null && readyWaitingKey === waitingKey

  const revealDetails = React.useCallback((): void => {
    setHasExpanded(true)
    setKeepDetailsOpen(true)
  }, [])

  return (
    <section
      aria-label="Agent activity"
      className="agent-activity"
      data-live={isLive}
      data-testid="agent-activity-event"
    >
      <span className="sr-only" role="status">
        {label}
      </span>
      {canFold && (
        <Button
          aria-controls={timelineId}
          aria-expanded={keepDetailsOpen}
          aria-label={label}
          className="agent-activity__trigger hover:text-text-primary"
          data-animate-disclosure={animateDisclosure}
          ink={false}
          onClick={(event) => {
            setAnimateDisclosure(event.detail > 0)
            const nextOpen = !keepDetailsOpen
            if (nextOpen) setHasExpanded(true)
            setKeepDetailsOpen(nextOpen)
          }}
          size="sm"
          variant="ghost"
        >
          <span aria-hidden="true" className="agent-activity__node">
            <ListChecksIcon className="size-3.5 text-text-tertiary" />
          </span>
          <span className="min-w-0 truncate tabular-nums" title={label}>
            {label}
          </span>
          <span
            aria-hidden="true"
            className="ml-auto shrink-0 text-[11px] font-normal tabular-nums text-text-tertiary"
          >
            {keepDetailsOpen ? `Collapse ${segments.length} steps` : `${segments.length} steps`}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className={
              keepDetailsOpen
                ? 'agent-activity__fold-chevron size-3.5 shrink-0 rotate-180 text-text-tertiary transition-transform duration-180 ease-ui-out motion-reduce:transition-none'
                : 'agent-activity__fold-chevron size-3.5 shrink-0 text-text-tertiary transition-transform duration-180 ease-ui-out motion-reduce:transition-none'
            }
          />
        </Button>
      )}
      <div
        hidden={canFold && !keepDetailsOpen}
        id={timelineId}
        onFocusCapture={revealDetails}
        onClickCapture={revealDetails}
      >
        <div className="agent-activity__body-inner" role="list">
          {shouldRenderSegments &&
            segments.map((segment, index) => {
              const isSubagent = isSubagentSegment(segment)
              const nextIsSubagent =
                !isSubagent && index + 1 < segments.length && isSubagentSegment(segments[index + 1])
              return (
                <div
                  className="agent-activity__item"
                  data-before-subagent={nextIsSubagent ? 'true' : undefined}
                  data-subagent-item={isSubagent ? 'true' : undefined}
                  key={
                    segment.kind === 'group'
                      ? `group-${segment.parts[0]?.toolCallId}`
                      : segment.kind === 'reasoning-group'
                        ? `reasoning-group-${id}-${index}`
                        : segment.part.toolCallId
                  }
                  role="listitem"
                >
                  {segment.kind === 'group' ? (
                    <ToolTraceGroup isLive={isLive} parts={segment.parts} />
                  ) : segment.kind === 'reasoning-group' ? (
                    <ThinkingTrace
                      excerptText={segment.parts.at(-1)?.text}
                      id={`${id}-${index}`}
                      isStreaming={isLive && segment.parts.at(-1)?.state === 'streaming'}
                      labelOverride={
                        segment.parts.length > 1 &&
                        (!isLive || segment.parts.at(-1)?.state !== 'streaming')
                          ? `Thought (${segment.parts.length} steps)`
                          : undefined
                      }
                      text={segment.parts.map((part) => part.text).join('\n\n')}
                    />
                  ) : !segment.part.statusOnly && isCodeModeTool(segment.part.toolName) ? (
                    <CodeModeTrace isActive={isLive} part={segment.part} sessionId={sessionId} />
                  ) : (
                    <ToolTrace
                      isActive={isLive}
                      part={segment.part}
                      sessionId={sessionId}
                      onOpenAgent={onOpenAgent}
                    />
                  )}
                </div>
              )
            })}
        </div>
      </div>
      {isLive && (
        <div
          aria-hidden="true"
          className="agent-activity__working-slot"
          data-visible={showWorkingRow ? 'true' : undefined}
        >
          <div className="agent-activity__working-inner">
            <div className="agent-activity__live-status">
              <ActivityLiveSpinner />
              <SubagentShimmerText active={showWorkingRow}>{workingRowLabel}</SubagentShimmerText>
            </div>
          </div>
        </div>
      )}
    </section>
  )
})

export {
  type AgentActivityPart,
  AgentActivityTimeline,
  AgentLoadingIndicator,
  type ToolActivityPart
}
