import {
  type ChatToolTracePresentation,
  type CodeModeInnerCallStatus,
  type ContextProjectionArtifactPreview,
  getToolTracePresentation
} from '@mico/protocol'
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconTooltipButton,
  Spinner
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { desktopApi } from '@renderer/api'
import {
  getCodeModeRunSummary,
  subscribeCodeModeRunSummary,
  useCodeModeRun,
  useCodeModeRunSummary
} from '@renderer/stores'
import {
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  Code2Icon,
  DatabaseIcon,
  FilePenLineIcon,
  Maximize2Icon,
  Minimize2Icon,
  RefreshCwIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'
import { useReadingPreference } from '../../../settings/appearances/reading-preferences'
import { formatBytes, formatElapsed } from '../context-projection-shared'
import {
  type DecodedCodeModeInnerCall,
  isCodeModeExemptFromFold,
  isCodeModeTool,
  type ResolvedCodeModeTrace,
  resolveCodeModeTrace
} from './code-mode-trace-decoder'
import { decodeToolOutputText } from './json-decode'
import { ToolCodePreview } from './tool-code-preview'
import { ToolPermissionStatus } from './tool-permission-card'
import { ToolNode } from './tool-trace-parts'
import {
  firstErrorLine,
  getToolActivityState,
  getToolNodeState,
  getToolStateWord,
  parseToolInput,
  type ToolActivityPart,
  type ToolActivityState
} from './tool-trace-summary'

const INITIAL_INNER_CALLS = 6

const numberFormatter = new Intl.NumberFormat('en-US')

type InnerCallStatusMeta = {
  readonly label: string
  readonly toneClass: string
}

const INNER_CALL_STATUS_META = {
  running: { label: 'Running', toneClass: 'text-brand' },
  replayed: { label: 'Replayed', toneClass: 'text-text-secondary' },
  paused_approval: { label: 'Awaiting approval', toneClass: 'text-warning' },
  completed: { label: 'Done', toneClass: 'text-success' },
  denied: { label: 'Denied', toneClass: 'text-warning' },
  blocked: { label: 'Blocked', toneClass: 'text-warning' },
  failed: { label: 'Failed', toneClass: 'text-destructive' }
} as const satisfies Record<CodeModeInnerCallStatus, InnerCallStatusMeta>

function InnerCallStatusIcon({
  status
}: {
  readonly status: CodeModeInnerCallStatus
}): React.JSX.Element {
  switch (status) {
    case 'running':
      return (
        <Spinner
          aria-hidden="true"
          aria-label={undefined}
          className="size-3 shrink-0 text-brand motion-reduce:animate-none"
          role={undefined}
        />
      )
    case 'replayed':
      return <RefreshCwIcon aria-hidden="true" className="size-3 shrink-0 text-text-secondary" />
    case 'paused_approval':
      return <ShieldAlertIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
    case 'completed':
      return <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
    case 'denied':
    case 'blocked':
      return <BanIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
    case 'failed':
      return <CircleAlertIcon aria-hidden="true" className="size-3 shrink-0 text-destructive" />
  }
}

function formatInnerCallLabel(call: DecodedCodeModeInnerCall): string {
  if (call.namespace && call.method && call.method !== call.toolName) {
    return `${call.namespace}.${call.method}`
  }
  return call.toolName
}

function formatTokensSavedLabel(tokens: number): string {
  return `~${numberFormatter.format(Math.round(tokens))} tokens saved`
}

function countCodeLines(code: string): number {
  return code ? code.split('\n').length : 0
}

function InnerCallRow({ call }: { readonly call: DecodedCodeModeInnerCall }): React.JSX.Element {
  const statusMeta = INNER_CALL_STATUS_META[call.status]
  const displayLabel = formatInnerCallLabel(call)
  const showToolBadge = displayLabel !== call.toolName

  return (
    <li
      className={cn(
        'flex flex-col gap-0.5 px-3 py-1.5',
        call.status === 'running' && 'bg-surface-well/50',
        call.status === 'paused_approval' && 'bg-warning-surface/30'
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <InnerCallStatusIcon status={call.status} />
        <code className="min-w-0 truncate font-mono text-[11px] font-medium text-foreground">
          {displayLabel}
        </code>
        {showToolBadge ? (
          <span className="shrink-0 text-[11px] text-text-tertiary">{call.toolName}</span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-2.5 text-[11px] tabular-nums">
          <span className={cn('font-medium', statusMeta.toneClass)}>{statusMeta.label}</span>
          {call.durationMs !== undefined ? (
            <span className="text-text-tertiary">{formatElapsed(call.durationMs)}</span>
          ) : null}
          {call.bytes !== undefined ? (
            <span className="text-text-tertiary">{formatBytes(call.bytes)}</span>
          ) : null}
        </div>
      </div>
      {call.error ? (
        <p className="pl-5 font-mono text-[11px] whitespace-pre-wrap text-destructive">
          {call.error}
        </p>
      ) : call.summary ? (
        <p className="pl-5 text-[11px] text-text-tertiary">{call.summary}</p>
      ) : null}
    </li>
  )
}

function InnerCallsSection({
  calls,
  innerRawBytes,
  returnedBytes
}: {
  readonly calls: readonly DecodedCodeModeInnerCall[]
  readonly innerRawBytes?: number
  readonly returnedBytes?: number
}): React.JSX.Element {
  const [showAll, setShowAll] = React.useState(false)
  const needsCap = calls.length > INITIAL_INNER_CALLS
  const latest = calls.at(-1)
  const showTail = latest && latest.status !== 'completed' && latest.status !== 'replayed'
  const visibleCalls =
    showAll || !needsCap
      ? calls
      : showTail
        ? calls.slice(-INITIAL_INNER_CALLS)
        : calls.slice(0, INITIAL_INNER_CALLS)
  const showBytesDelta =
    innerRawBytes !== undefined && returnedBytes !== undefined && innerRawBytes > 0

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-3 py-1.5 text-[11px]">
        <span className="font-medium text-text-secondary tabular-nums">
          Tool calls ({calls.length})
        </span>
        {showBytesDelta ? (
          <span className="text-text-tertiary tabular-nums">
            {formatBytes(innerRawBytes)} &rarr; {formatBytes(returnedBytes)}
          </span>
        ) : null}
      </div>
      <ol aria-label="Code Mode inner calls" className="divide-y divide-border-hairline">
        {visibleCalls.map((call) => (
          <InnerCallRow call={call} key={`${call.seq}-${call.toolCallId}`} />
        ))}
      </ol>
      {needsCap ? (
        <div className="border-t border-border-hairline px-3 py-1">
          <Button
            className="-ml-1.5 px-1.5"
            ink={false}
            onClick={() => setShowAll((current) => !current)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {showAll ? 'Show less' : `Show all (${calls.length})`}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function CodeProgramPreviewSection({
  code,
  defaultOpen
}: {
  readonly code: string
  readonly defaultOpen: boolean
}): React.JSX.Element {
  const [open, setOpen] = React.useState(defaultOpen)
  const lineCount = countCodeLines(code)

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="bg-code-header/60 px-3 py-1.5">
        <CollapsibleTrigger asChild>
          <button
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-[11px] font-medium text-text-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
          >
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                'size-3.5 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
                open && 'rotate-180'
              )}
            />
            <Code2Icon aria-hidden="true" className="size-3.5 text-text-tertiary" />
            <span>Program code</span>
            <span className="font-normal text-text-tertiary tabular-nums">
              ({lineCount} {lineCount === 1 ? 'line' : 'lines'})
            </span>
          </button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="border-t border-border-hairline p-0" ink={false}>
        <ToolCodePreview bare content={code} label="Code Mode program" language="ts" />
      </CollapsibleContent>
    </Collapsible>
  )
}

type ArtifactInspectState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly preview: ContextProjectionArtifactPreview | null }
  | { readonly status: 'failed' }

function SpillArtifactBar({
  sessionId,
  handle
}: {
  readonly sessionId?: string
  readonly handle: string
}): React.JSX.Element {
  const [inspectState, setInspectState] = React.useState<ArtifactInspectState>({ status: 'idle' })
  const [open, setOpen] = React.useState(false)

  const canInspect = Boolean(sessionId && desktopApi.sessions?.readArtifactPreview)

  const loadFullOutput = React.useCallback(async (): Promise<void> => {
    const reader = desktopApi.sessions?.readArtifactPreview
    if (!sessionId || !reader) return
    setOpen(true)
    setInspectState({ status: 'loading' })
    try {
      const preview = await reader({ sessionId, handle })
      setInspectState({ status: 'loaded', preview })
    } catch {
      setInspectState({ status: 'failed' })
    }
  }, [handle, sessionId])

  const handleInspectClick = (): void => {
    if (inspectState.status === 'loaded') {
      setOpen((current) => !current)
      return
    }
    void loadFullOutput()
  }

  return (
    <div className="bg-surface-well/50">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 text-text-secondary">
          <DatabaseIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
          <span>Full output spilled to CAS</span>
          <code className="truncate rounded bg-surface-well-strong/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
            {handle}
          </code>
        </div>
        <Button
          disabled={!canInspect || inspectState.status === 'loading'}
          ink={false}
          onClick={handleInspectClick}
          size="xs"
          title={!sessionId ? 'Session context required to read CAS artifact' : undefined}
          type="button"
          variant="outline"
        >
          {inspectState.status === 'loaded' && open ? 'Hide full output' : 'Inspect full output'}
        </Button>
      </div>

      {open ? (
        <div className="border-t border-border-hairline bg-code-body">
          {inspectState.status === 'loading' ? (
            <div
              className="flex items-center gap-2 px-3 py-2 text-[11px] text-text-secondary"
              role="status"
            >
              <Spinner
                aria-hidden="true"
                aria-label={undefined}
                className="size-3.5 motion-reduce:animate-none"
                role={undefined}
              />
              <span>Loading full output…</span>
            </div>
          ) : inspectState.status === 'failed' ? (
            <div
              className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] text-destructive"
              role="alert"
            >
              <span>Could not load full CAS output.</span>
              <Button
                ink={false}
                onClick={() => void loadFullOutput()}
                size="xs"
                type="button"
                variant="ghost"
              >
                Retry
              </Button>
            </div>
          ) : inspectState.status === 'loaded' && inspectState.preview === null ? (
            <p className="px-3 py-2 text-[11px] text-text-tertiary">
              Full output artifact is no longer available in CAS.
            </p>
          ) : inspectState.status === 'loaded' && inspectState.preview !== null ? (
            <div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-b border-border-hairline bg-code-header px-3 py-1 text-[11px] text-text-tertiary tabular-nums">
                <span>CAS artifact ({formatBytes(inspectState.preview.rawBytes)})</span>
                {inspectState.preview.redactedSecretsCount > 0 ? (
                  <span className="font-medium text-warning">
                    {inspectState.preview.redactedSecretsCount} secrets redacted
                  </span>
                ) : null}
                {inspectState.preview.truncated ? <span>Preview truncated</span> : null}
              </div>
              <pre
                aria-label="Full CAS output"
                className="m-0 overflow-x-auto overscroll-x-contain p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                role="region"
                tabIndex={0}
              >
                {inspectState.preview.text || '(No output)'}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function OutputSection({
  resolved,
  failed,
  settled
}: {
  readonly resolved: ResolvedCodeModeTrace
  readonly failed: boolean
  readonly settled: boolean
}): React.JSX.Element | null {
  if (failed && resolved.errorText !== undefined) {
    return (
      <div className="bg-(--chat-stderr-surface)">
        <p className="border-b border-(--chat-stderr-border) px-3 py-1.5 text-[11px] font-medium text-destructive">
          Error
        </p>
        <pre
          aria-label="Code Mode error"
          className="m-0 overflow-x-auto overscroll-x-contain p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word text-destructive focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          role="log"
          tabIndex={0}
        >
          {resolved.errorText}
        </pre>
      </div>
    )
  }

  const hasSplitConsoleAndReturn =
    Boolean(resolved.consoleOutput) &&
    Boolean(resolved.returnValue) &&
    resolved.consoleOutput !== resolved.returnValue

  if (hasSplitConsoleAndReturn) {
    return (
      <div className="divide-y divide-border-hairline">
        <div>
          <p className="border-b border-border-hairline bg-code-header px-3 py-1.5 text-[11px] font-medium text-text-secondary">
            Console output
          </p>
          <pre
            aria-label="Code Mode console output"
            className="m-0 overflow-x-auto overscroll-x-contain bg-code-body p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            role="log"
            tabIndex={0}
          >
            {resolved.consoleOutput}
          </pre>
        </div>
        <div>
          <p className="border-b border-border-hairline bg-code-header px-3 py-1.5 text-[11px] font-medium text-text-secondary">
            Return value
          </p>
          <pre
            aria-label="Code Mode return value"
            className="m-0 overflow-x-auto overscroll-x-contain bg-code-body p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            role="log"
            tabIndex={0}
          >
            {resolved.returnValue}
          </pre>
        </div>
      </div>
    )
  }

  const text = resolved.returnValue ?? resolved.output
  if (text === undefined && !settled) return null

  return (
    <div>
      <p className="border-b border-border-hairline bg-code-header px-3 py-1.5 text-[11px] font-medium text-text-secondary">
        {resolved.returnValue !== undefined ? 'Return value' : 'Output'}
      </p>
      <pre
        aria-label="Code Mode output"
        className="m-0 overflow-x-auto overscroll-x-contain bg-code-body p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="log"
        tabIndex={0}
      >
        {text || '(No output)'}
      </pre>
      {resolved.isTruncated && !resolved.spillHandle ? (
        <p className="border-t border-border-hairline px-3 py-1 text-[11px] text-text-tertiary">
          Preview truncated
        </p>
      ) : null}
    </div>
  )
}

/** Inner expandable body shared by `CodeModeTrace` and `work-trace.tsx`. */
function CodeModeTraceDetails({
  part,
  presentation,
  state,
  sessionId,
  showSummaryBadges = false
}: {
  readonly part: ToolActivityPart
  readonly presentation?: ChatToolTracePresentation
  readonly state: ToolActivityState
  readonly sessionId?: string
  readonly showSummaryBadges?: boolean
}): React.JSX.Element {
  const liveRun = useCodeModeRun(part.toolCallId)
  const resolved = React.useMemo(
    () => resolveCodeModeTrace(part, presentation, liveRun),
    [liveRun, part, presentation]
  )
  const failed = state === 'failed'
  const settled = failed || state === 'completed'
  const showHeaderStrip =
    showSummaryBadges &&
    (resolved.estimatedTokensSaved > 0 || resolved.epochs > 1 || resolved.mutatedWorkspace)

  return (
    <div className="divide-y divide-border-hairline">
      {showHeaderStrip ? (
        <div className="flex flex-wrap items-center gap-1.5 bg-surface-well/40 px-3 py-1.5">
          {resolved.estimatedTokensSaved > 0 ? (
            <Badge
              className="h-4.5 px-1.5 text-[10px] tabular-nums"
              ink={false}
              size="sm"
              variant="success"
            >
              {formatTokensSavedLabel(resolved.estimatedTokensSaved)}
            </Badge>
          ) : null}
          {resolved.epochs > 1 ? (
            <Badge
              className="h-4.5 px-1.5 text-[10px] tabular-nums"
              ink={false}
              size="sm"
              variant="secondary"
            >
              <RefreshCwIcon aria-hidden="true" className="size-2.5" />
              <span>{resolved.epochs} epochs</span>
            </Badge>
          ) : null}
          {resolved.mutatedWorkspace ? (
            <Badge className="h-4.5 px-1.5 text-[10px]" ink={false} size="sm" variant="warning">
              <FilePenLineIcon aria-hidden="true" className="size-2.5" />
              <span>Modified files</span>
            </Badge>
          ) : null}
        </div>
      ) : null}

      {resolved.isPausedApproval ? (
        <div className="flex items-center gap-2 bg-warning-surface/35 px-3 py-1.5 text-[11px] text-warning">
          <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>
            Paused for approval{resolved.pausedToolName ? ` (${resolved.pausedToolName})` : ''}
            {resolved.pausedReason ? ` — ${resolved.pausedReason}` : ''}
          </span>
        </div>
      ) : null}

      {resolved.innerCalls.length > 0 ? (
        <InnerCallsSection
          calls={resolved.innerCalls}
          innerRawBytes={resolved.innerRawBytes}
          returnedBytes={resolved.returnedBytes}
        />
      ) : null}

      {resolved.code ? (
        <CodeProgramPreviewSection
          code={resolved.code}
          defaultOpen={resolved.innerCalls.length === 0 && !resolved.output && !failed}
        />
      ) : null}

      <OutputSection failed={failed} resolved={resolved} settled={settled} />

      {resolved.spillHandle ? (
        <SpillArtifactBar handle={resolved.spillHandle} sessionId={sessionId} />
      ) : null}
    </div>
  )
}

type CodeModeTraceSummary = {
  readonly text: string
  readonly isError: boolean
}

function summarizeCodeModeText(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  state: ToolActivityState
): CodeModeTraceSummary {
  const liveRun = getCodeModeRunSummary(part.toolCallId)
  const resolved = resolveCodeModeTrace(part, presentation, liveRun)
  if (liveRun?.status === 'denied' || state === 'denied') {
    return {
      text: resolved.innerCalls.length > 0 ? 'Inner call denied' : 'Permission denied',
      isError: false
    }
  }
  const failed = state === 'failed'
  if (failed) {
    return {
      text: firstErrorLine(resolved.errorText ?? part.errorText),
      isError: true
    }
  }
  if (resolved.isPausedApproval) {
    return {
      text: resolved.pausedToolName
        ? `Awaiting approval (${resolved.pausedToolName})`
        : 'Awaiting approval',
      isError: false
    }
  }
  const parts: string[] = []
  if (resolved.callCount > 0) {
    parts.push(`${resolved.callCount} ${resolved.callCount === 1 ? 'call' : 'calls'}`)
  } else if (state === 'executing' || state === 'preparing') {
    parts.push('Running…')
  }
  if (resolved.estimatedTokensSaved > 0) {
    parts.push(formatTokensSavedLabel(resolved.estimatedTokensSaved))
  }
  if (resolved.epochs > 1) {
    parts.push(`${resolved.epochs} epochs`)
  }
  if (resolved.mutatedWorkspace) {
    parts.push('Modified files')
  }
  return {
    text: parts.join(' · ') || 'Completed',
    isError: false
  }
}

/**
 * Full Alma/Pi-style Code Mode trace disclosure for `RunCode` (and legacy `RunCodeProgram`),
 * subscribing live to `code-mode-store` and supporting inline CAS spill inspection.
 */
const CodeModeTrace = React.memo(function CodeModeTrace({
  part,
  isActive = true,
  sessionId
}: {
  readonly part: ToolActivityPart
  readonly isActive?: boolean
  readonly sessionId?: string
}): React.JSX.Element {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null)
  const [hasOpened, setHasOpened] = React.useState(false)
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const [expandedHeight, setExpandedHeight] = React.useState(false)

  const liveRun = useCodeModeRunSummary(part.toolCallId)
  const baseActivityState = getToolActivityState(part, isActive)
  const activityState: ToolActivityState =
    liveRun?.status === 'denied'
      ? 'denied'
      : liveRun?.status === 'paused_approval' && isActive && baseActivityState === 'executing'
        ? 'awaiting-approval'
        : baseActivityState
  const isFailed = activityState === 'failed'
  const nodeState = getToolNodeState(activityState)

  const input = React.useMemo(() => parseToolInput(part, part.input), [part])
  const rawOutput = 'output' in part ? part.output : undefined
  const outputText = React.useMemo(
    () => (rawOutput !== undefined ? decodeToolOutputText(rawOutput) : undefined),
    [rawOutput]
  )
  const presentation = React.useMemo(
    () => getToolTracePresentation(part.toolName, input, outputText),
    [input, outputText, part.toolName]
  )
  const resolved = React.useMemo(
    () => resolveCodeModeTrace(part, presentation, liveRun),
    [liveRun, part, presentation]
  )

  const innerDenied = activityState === 'denied' && resolved.innerCalls.length > 0
  const hasPanel =
    (activityState !== 'denied' || innerDenied) &&
    Boolean(
      resolved.code ||
        resolved.innerCalls.length > 0 ||
        resolved.output !== undefined ||
        resolved.errorText !== undefined ||
        resolved.spillHandle ||
        resolved.hasConsoleOutput
    )

  const tools = useReadingPreference('tools')
  const autoOpen = isFailed || tools === 'all'
  const isExpanded = userExpanded ?? (autoOpen && hasPanel)
  const contentId = React.useId()

  const stateWord = innerDenied ? 'Inner call denied' : getToolStateWord(activityState)
  const callsText =
    resolved.callCount > 0
      ? `${resolved.callCount} ${resolved.callCount === 1 ? 'call' : 'calls'}`
      : activityState === 'executing' || activityState === 'preparing'
        ? 'Running…'
        : null
  const tokensSavedText =
    resolved.estimatedTokensSaved > 0 ? formatTokensSavedLabel(resolved.estimatedTokensSaved) : null
  const epochText = resolved.epochs > 1 ? `${resolved.epochs} epochs` : null
  const mutatedText = resolved.mutatedWorkspace ? 'Modified files' : null
  const failureHeadline = isFailed ? firstErrorLine(resolved.errorText ?? part.errorText) : null

  const summaryText = [callsText, epochText].filter(Boolean).join(' · ')
  const hasMeta = Boolean(tokensSavedText || mutatedText)
  const hasSummaryBadges = Boolean(tokensSavedText || epochText || mutatedText)
  const heightToggleLabel = expandedHeight ? 'Collapse output' : 'Expand output'

  const accessibleName = [
    'Code Mode',
    callsText,
    tokensSavedText,
    epochText,
    mutatedText,
    stateWord,
    failureHeadline
  ]
    .filter(Boolean)
    .join(' ')

  const headerContent = (
    <>
      <ToolNode state={nodeState} toolName={part.toolName} />
      <span className="agent-activity__action">Code Mode</span>
      {summaryText ? (
        <span className="agent-activity__summary tabular-nums" title={summaryText}>
          {summaryText}
        </span>
      ) : null}
      {hasMeta ? (
        <span
          className="agent-activity__meta tabular-nums"
          title={[tokensSavedText, mutatedText].filter(Boolean).join(' · ')}
        >
          {tokensSavedText ? (
            <span className="min-w-0 truncate text-success">{tokensSavedText}</span>
          ) : null}
          {mutatedText ? <span className="shrink-0 text-warning">{mutatedText}</span> : null}
        </span>
      ) : null}
      {stateWord ? (
        <span className="agent-activity__state" data-state={activityState}>
          {stateWord}
        </span>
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
      data-animate-disclosure={animateDisclosure}
      data-code-mode-state={activityState}
      data-open={isExpanded}
      data-state={activityState}
    >
      {hasPanel ? (
        <Button
          aria-controls={contentId}
          aria-expanded={isExpanded}
          aria-label={accessibleName}
          className="agent-activity__trigger hover:text-text-secondary aria-expanded:text-text-secondary"
          ink={false}
          variant="ghost"
          onClick={(event) => {
            setAnimateDisclosure(event.detail > 0)
            setHasOpened(true)
            setUserExpanded(!isExpanded)
          }}
        >
          {headerContent}
        </Button>
      ) : (
        <div aria-label={accessibleName} className="agent-activity__trigger" role="group">
          {headerContent}
        </div>
      )}

      {failureHeadline ? (
        <div className="agent-activity__result agent-activity__result--error">
          <div>{failureHeadline}</div>
        </div>
      ) : null}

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
            {(hasOpened || isExpanded) && (
              <div className="tool-trace__detail">
                <div className="flex items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-3 py-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {hasSummaryBadges ? (
                      <>
                        {tokensSavedText ? (
                          <Badge
                            className="h-4.5 px-1.5 text-[10px] tabular-nums"
                            ink={false}
                            size="sm"
                            variant="success"
                          >
                            {tokensSavedText}
                          </Badge>
                        ) : null}
                        {epochText ? (
                          <Badge
                            className="h-4.5 px-1.5 text-[10px] tabular-nums"
                            ink={false}
                            size="sm"
                            title={`Replayed across ${resolved.epochs} epochs`}
                            variant="secondary"
                          >
                            <RefreshCwIcon aria-hidden="true" className="size-2.5" />
                            <span>{epochText}</span>
                          </Badge>
                        ) : null}
                        {mutatedText ? (
                          <Badge
                            className="h-4.5 px-1.5 text-[10px]"
                            ink={false}
                            size="sm"
                            title="Workspace files were modified during execution"
                            variant="warning"
                          >
                            <FilePenLineIcon aria-hidden="true" className="size-2.5" />
                            <span>{mutatedText}</span>
                          </Badge>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-[11px] font-medium text-text-tertiary">Execution</span>
                    )}
                  </div>
                  <IconTooltipButton
                    aria-pressed={expandedHeight}
                    className="-my-0.5 -mr-1 shrink-0 rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
                    icon={
                      expandedHeight ? (
                        <Minimize2Icon aria-hidden="true" className="size-3.5" />
                      ) : (
                        <Maximize2Icon aria-hidden="true" className="size-3.5" />
                      )
                    }
                    ink={false}
                    label={heightToggleLabel}
                    size="icon-xs"
                    tooltip={heightToggleLabel}
                    type="button"
                    onClick={() => setExpandedHeight((current) => !current)}
                  />
                </div>
                <div
                  aria-label="Code Mode execution"
                  className="agent-activity__terminal-viewport wrap-anywhere text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  data-expanded={expandedHeight ? 'true' : undefined}
                  role="region"
                  tabIndex={0}
                >
                  <CodeModeTraceDetails
                    part={part}
                    presentation={presentation}
                    sessionId={sessionId}
                    showSummaryBadges={false}
                    state={activityState}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  )
})

/** Subscribes to live Code Mode runs for any `RunCode` tool calls in a timeline to guard folding. */
function useHasExemptCodeModeTool(tools: readonly ToolActivityPart[], isLive: boolean): boolean {
  const codeModeParts = React.useMemo(
    () => tools.filter((tool) => isCodeModeTool(tool.toolName)),
    [tools]
  )
  const subscribe = React.useCallback(
    (listener: () => void) => {
      if (codeModeParts.length === 0) return () => undefined
      const unsubscribes = codeModeParts.map((part) =>
        subscribeCodeModeRunSummary(part.toolCallId, listener)
      )
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
    },
    [codeModeParts]
  )
  const getSnapshot = React.useCallback(() => {
    for (const part of codeModeParts) {
      if (isCodeModeExemptFromFold(part, getCodeModeRunSummary(part.toolCallId), isLive)) {
        return true
      }
    }
    return false
  }, [codeModeParts, isLive])

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export {
  CodeModeTrace,
  CodeModeTraceDetails,
  isCodeModeTool,
  summarizeCodeModeText,
  useHasExemptCodeModeTool
}
