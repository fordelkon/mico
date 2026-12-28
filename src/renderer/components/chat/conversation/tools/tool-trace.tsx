import { getToolPresentation, getToolTracePresentation, toolLabel } from '@mico/protocol'
import { Button } from '@mico/ui'
import { useToolLiveOutput } from '@renderer/stores'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'
import { useReadingPreference } from '../../../settings/appearances/reading-preferences'
import { GenericToolTrace } from './generic-tool-trace'
import { decodeToolOutputText } from './json-decode'
import { SubagentCard } from './subagent-card'
import { isSubagentCardTool } from './subagent-trace-decoder'
import { ToolPermissionStatus } from './tool-permission-card'
import {
  ElapsedSecondsLabel,
  ToolInlineSummary,
  ToolNode,
  ToolSummaryLine,
  useElapsedSeconds
} from './tool-trace-parts'
import { ToolTracePresentationView } from './tool-trace-renderers'
import {
  describeTool,
  firstErrorLine,
  genericToolDetails,
  getBashActionVerb,
  getToolActivityLabel,
  getToolActivityState,
  getToolNodeState,
  getToolStateWord,
  getToolSummary,
  parseToolInput,
  type ToolActivityPart,
  type ToolActivityState,
  type ToolNodeState,
  type ToolOutputDelta,
  type ToolOutputStreamChunk,
  type ToolSummary
} from './tool-trace-summary'
import { getWorkTrace } from './work-trace'

const ToolTrace = React.memo(function ToolTrace({
  part,
  isActive = true,
  sessionId,
  onOpenAgent
}: {
  part: ToolActivityPart
  isActive?: boolean
  sessionId?: string
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const activityState = getToolActivityState(part, isActive)

  if (part.statusOnly) {
    const status =
      getToolStateWord(activityState) ?? (activityState === 'completed' ? 'Completed' : 'Running')
    const showDetail = Boolean(part.toolDetail)
    const showSummary = Boolean(part.toolSummary)
    return (
      <div className="agent-activity__trace text-text-tertiary" data-state={activityState}>
        <div className="agent-activity__trigger">
          <ToolNode state={getToolNodeState(activityState)} toolName={part.toolName} />
          <span className="agent-activity__action">{toolLabel(part.toolName)}</span>
          {showDetail ? (
            <span className="agent-activity__summary font-mono" title={part.toolDetail}>
              {part.toolDetail}
            </span>
          ) : null}
          {showSummary ? (
            <span className="agent-activity__meta" title={part.toolSummary}>
              <span className="min-w-0 truncate">{part.toolSummary}</span>
            </span>
          ) : null}
          <span className="agent-activity__state" data-state={activityState}>
            {status}
          </span>
        </div>
      </div>
    )
  }

  if (isSubagentCardTool(part.toolName)) {
    return (
      <SubagentCard
        activityState={activityState}
        part={part}
        sessionId={sessionId}
        toolName={part.toolName}
        onOpenAgent={onOpenAgent}
      />
    )
  }

  return (
    <StandardToolTrace
      activityState={activityState}
      isActive={isActive}
      part={part}
      sessionId={sessionId}
    />
  )
})

const StandardToolTrace = React.memo(function StandardToolTrace({
  part,
  isActive,
  activityState: baseActivityState,
  sessionId
}: {
  part: ToolActivityPart
  isActive: boolean
  activityState: ToolActivityState
  sessionId?: string
}): React.JSX.Element {
  // Disclosure is derived with a manual override: a failed trace opens by
  // default, the user's own toggle always wins, and streaming updates never
  // reset the choice. Rows stay mounted (the transcript is not virtualized),
  // so local state is the whole owner — no cross-render cache.
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null)
  const [hasOpened, setHasOpened] = React.useState(false)
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const isLiveTool =
    isActive && (part.state === 'input-streaming' || part.state === 'input-available')
  const storeLiveOutput = useToolLiveOutput(isLiveTool ? part.toolCallId : null)
  const liveOutput = React.useMemo<ToolOutputDelta | undefined>(() => {
    if (!storeLiveOutput) return part.liveOutput
    if (!part.liveOutput) return storeLiveOutput
    return {
      chunks: storeLiveOutput.chunks ?? part.liveOutput.chunks,
      preview: storeLiveOutput.preview || part.liveOutput.preview,
      stderr: storeLiveOutput.stderr || part.liveOutput.stderr,
      stdout: storeLiveOutput.stdout || part.liveOutput.stdout,
      lastStream: storeLiveOutput.lastStream ?? part.liveOutput.lastStream
    }
  }, [part.liveOutput, storeLiveOutput])
  const activityState: ToolActivityState =
    baseActivityState === 'executing' &&
    part.toolName === 'Bash' &&
    (liveOutput?.stdout || liveOutput?.stderr)
      ? 'streaming-output'
      : baseActivityState
  const isFailed = activityState === 'failed'
  const nodeState = getToolNodeState(activityState)
  const input = React.useMemo(() => parseToolInput(part, part.input), [part])
  const rawOutput = 'output' in part ? part.output : undefined
  const output = React.useMemo(
    () => (rawOutput !== undefined ? decodeToolOutputText(rawOutput) : undefined),
    [rawOutput]
  )
  const tool = React.useMemo(
    () =>
      input
        ? describeTool(part.toolName, input)
        : { detail: null, title: toolLabel(part.toolName) },
    [input, part.toolName]
  )
  const presentation = React.useMemo(
    () => getToolTracePresentation(part.toolName, input, output),
    [input, output, part.toolName]
  )
  const hasGenericPanel = presentation == null && !getToolPresentation(part.toolName).known
  const isRunning = nodeState === 'running'
  const work = React.useMemo(
    () => getWorkTrace(part, presentation, activityState, sessionId, liveOutput),
    [activityState, liveOutput, part, presentation, sessionId]
  )
  // The bare status words cover the whole summary for approval and interruption;
  // repeating both would make a screen reader announce the same state twice.
  const isStateWordSummary =
    activityState === 'awaiting-approval' ||
    activityState === 'incomplete' ||
    activityState === 'denied'
  const summary: ToolSummary | null = React.useMemo(
    () =>
      isStateWordSummary
        ? null
        : work
          ? work.text
            ? { kind: 'message', text: work.text, isError: work.isError, announce: true }
            : null
          : getToolSummary(part, activityState, input, output, presentation, liveOutput),
    [activityState, input, isStateWordSummary, liveOutput, output, part, presentation, work]
  )
  // Failed mutations must not render their proposed edits as successfully applied.
  const isFileTool = ['Read', 'Edit', 'Write', 'LoadSkill', 'ReadSkillResource'].includes(
    part.toolName
  )
  const liveProposal = isActive && (presentation?.type === 'write' || presentation?.type === 'edit')
  const hasPanel =
    activityState !== 'denied' &&
    (work
      ? work.hasDetails
      : (presentation != null &&
          (activityState !== 'failed' || part.toolName === 'Bash') &&
          (!isFileTool || liveProposal || activityState === 'completed')) ||
        hasGenericPanel)
  const contentId = React.useId()
  const stateWord =
    part.toolName === 'Bash' ? getBashActionVerb(activityState) : getToolStateWord(activityState)
  const accessibleSummary =
    summary == null
      ? null
      : summary.kind === 'output'
        ? activityState === 'completed'
          ? 'Output available'
          : 'Live output'
        : [summary.text, summary.kind === 'failure' ? summary.detail : null]
            .filter(Boolean)
            .join(' ')
  const accessibleStateWord =
    stateWord && (part.toolName !== 'Bash' || isStateWordSummary) ? stateWord : null
  const accessibleName = [
    tool.title,
    tool.accessibleDetail ?? tool.detail,
    accessibleStateWord,
    accessibleSummary
  ]
    .filter(Boolean)
    .join(' ')
  const tools = useReadingPreference('tools')
  const autoOpen =
    isFailed ||
    tools === 'all' ||
    (tools === 'edits' && (part.toolName === 'Edit' || part.toolName === 'Write'))
  const isExpanded = userExpanded ?? (autoOpen && hasPanel)
  const showPanelBody = hasOpened || isExpanded
  const genericDetails = React.useMemo(
    () => (hasGenericPanel && showPanelBody ? genericToolDetails(part) : null),
    [hasGenericPanel, part, showPanelBody]
  )
  const workDetails = React.useMemo(
    () => (work?.renderDetails && showPanelBody ? work.renderDetails() : null),
    [showPanelBody, work]
  )
  const showSecondLineSummary = Boolean(
    summary && (summary.kind === 'failure' || (summary.kind === 'message' && summary.isError))
  )
  const showInlineSummary = Boolean(
    summary &&
      !showSecondLineSummary &&
      (part.toolName !== 'Bash' ||
        (!isExpanded && summary.kind === 'output' && Boolean(summary.text)) ||
        (activityState === 'completed' && summary.kind === 'message'))
  )
  const header = (
    <>
      <ToolNode state={work?.isError ? 'error' : nodeState} toolName={part.toolName} />
      <span className="agent-activity__action">{toolLabel(part.toolName)}</span>
      {tool.detail ? (
        <span className="agent-activity__summary font-mono" title={tool.fullDetail ?? tool.detail}>
          {tool.detail}
        </span>
      ) : null}
      {showInlineSummary && summary ? <ToolInlineSummary summary={summary} /> : null}
      {stateWord ? (
        <span className="agent-activity__state" data-state={activityState}>
          {stateWord}
        </span>
      ) : null}
      {part.toolName === 'Bash' ? (
        <ElapsedSecondsLabel
          active={isRunning}
          className="agent-activity__elapsed tabular-nums"
          minSeconds={5}
          renderEmpty
        />
      ) : null}
      {hasPanel ? (
        <span aria-hidden="true" className="thinking-block__chevron">
          <ChevronDownIcon className="size-3.5" />
        </span>
      ) : null}
    </>
  )

  return (
    <section
      className="thinking-block agent-activity__trace w-full min-w-0 text-sm text-text-tertiary"
      data-open={isExpanded}
      data-animate-disclosure={animateDisclosure}
      data-state={activityState}
    >
      {hasPanel ? (
        <Button
          aria-label={accessibleName}
          aria-controls={contentId}
          aria-expanded={isExpanded}
          className="agent-activity__trigger hover:text-text-secondary aria-expanded:text-text-secondary"
          ink={false}
          variant="ghost"
          onClick={(event) => {
            setAnimateDisclosure(event.detail > 0)
            setHasOpened(true)
            setUserExpanded(!isExpanded)
          }}
        >
          {header}
        </Button>
      ) : (
        <div aria-label={accessibleName} className="agent-activity__trigger" role="group">
          {header}
        </div>
      )}
      {showSecondLineSummary && summary && <ToolSummaryLine summary={summary} />}
      {part.permission &&
        activityState !== 'denied' &&
        activityState !== 'completed' &&
        part.permission.state !== 'approved' &&
        (part.permission.state !== 'pending' || !isActive) && (
          <ToolPermissionStatus permission={part.permission} />
        )}
      {hasPanel ? (
        <div className="thinking-block__panel">
          <div
            aria-hidden={!isExpanded}
            className="thinking-block__panel-inner text-xs"
            id={contentId}
            inert={!isExpanded}
          >
            {work
              ? workDetails
              : presentation != null
                ? showPanelBody && (
                    <ToolTracePresentationView
                      command={input?.command}
                      errorText={part.state === 'output-error' ? part.errorText : undefined}
                      isDraft={activityState !== 'completed'}
                      isError={isFailed}
                      isStreaming={isRunning}
                      liveOutput={liveOutput}
                      path={input?.path}
                      presentation={presentation}
                    />
                  )
                : genericDetails &&
                  showPanelBody && (
                    <GenericToolTrace input={genericDetails.input} output={genericDetails.output} />
                  )}
          </div>
        </div>
      ) : null}
    </section>
  )
})

export {
  firstErrorLine,
  getToolActivityLabel,
  getToolActivityState,
  type ToolActivityPart,
  type ToolActivityState,
  ToolNode,
  type ToolNodeState,
  type ToolOutputDelta,
  type ToolOutputStreamChunk,
  ToolTrace,
  useElapsedSeconds
}
