import {
  getToolPresentation,
  getToolTracePresentation,
  type ToolPermissionData,
  type ToolTraceInput,
  ToolTraceInputSchema,
  toolLabel
} from '@mico/coding-agent/contracts'
import { Button } from '@mico/ui'
import type { DynamicToolUIPart } from 'ai'
import {
  BookOpenIcon,
  ChevronDownIcon,
  FilePenLineIcon,
  FilePlus2Icon,
  FileSearchIcon,
  ListChecksIcon,
  SearchIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon
} from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'
import { useReadingPreferences } from '../../../settings/appearances/reading-preferences'
import { editPreview } from './edit-preview'
import {
  formatGenericToolPayload,
  GenericToolPayloadValueSchema,
  GenericToolTrace
} from './generic-tool-trace'
import { stripTerminalControlSequences } from './terminal-output'
import { ToolPermissionStatus } from './tool-permission-card'
import { ToolTracePresentationView } from './tool-trace-renderers'
import { getWorkTrace } from './work-trace'

type ToolDescription = {
  accessibleDetail?: string
  detail: string | null
  fullDetail?: string
  title: string
}
type ToolOutputStreamChunk = {
  stream: 'stdout' | 'stderr'
  text: string
}
type ToolOutputDelta = {
  chunks?: ToolOutputStreamChunk[]
  preview: string
  stderr: string
  stdout: string
  lastStream?: 'stdout' | 'stderr' | 'preview'
}
type ToolActivityPart = DynamicToolUIPart & {
  liveOutput?: ToolOutputDelta
  permission?: ToolPermissionData
}
type ToolActivityState =
  | 'denied'
  | 'incomplete'
  | 'completed'
  | 'executing'
  | 'failed'
  | 'preparing'
  | 'streaming-output'
  | 'awaiting-approval'

// Keep live summaries stable; full streaming output belongs to the disclosure.
const MAX_SUMMARY_CHARACTERS = 2_000
const MAX_COMMAND_CHARACTERS = 120
const ToolOutputSchema = z.union([
  z.string(),
  z.object({ output: z.string() }).transform(({ output }) => output),
  z.object({ stdout: z.string() }).transform(({ stdout }) => stdout),
  z.object({ content: z.string() }).transform(({ content }) => content),
  z.object({ text: z.string() }).transform(({ text }) => text)
])

const parsedInputCache = new WeakMap<
  ToolActivityPart,
  {
    input: ToolActivityPart['input']
    parsed: ReturnType<typeof ToolTraceInputSchema.safeParse>
  }
>()

function parseToolInput(
  part: ToolActivityPart,
  rawInput: ToolActivityPart['input'] = part.input
): ReturnType<typeof ToolTraceInputSchema.safeParse> {
  const cached = parsedInputCache.get(part)
  if (cached && cached.input === rawInput) return cached.parsed

  const parsed = ToolTraceInputSchema.safeParse(rawInput)
  parsedInputCache.set(part, { input: rawInput, parsed })
  return parsed
}

function getToolActivityState(part: ToolActivityPart, isActive = true): ToolActivityState {
  if (part.state === 'output-available') return 'completed'
  if (part.state === 'output-denied' || part.permission?.state === 'denied') return 'denied'
  if (part.state === 'output-error') return 'failed'
  if (!isActive) return 'incomplete'
  if (part.permission?.state === 'pending') return 'awaiting-approval'
  if (part.state === 'input-streaming') return 'preparing'
  if (part.state === 'input-available') {
    if (part.toolName === 'Bash' && (part.liveOutput?.stdout || part.liveOutput?.stderr))
      return 'streaming-output'
    return 'executing'
  }
  return 'preparing'
}

function truncateSummary(text: string): string {
  return text.length > MAX_SUMMARY_CHARACTERS ? `${text.slice(0, MAX_SUMMARY_CHARACTERS)}…` : text
}

function countLines(text: string): number {
  return text ? text.split('\n').length : 0
}

function countUnits(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

function toLines(text: string): string[] {
  return text.replaceAll('\r', '').split('\n')
}

function countOutputLines(output: string): number {
  // Stored read output can carry a trailing continuation marker; it is not file content.
  return toLines(output).filter(
    (line) => line.trim() && !line.startsWith('[More content available')
  ).length
}

function firstErrorLine(errorText: string | undefined): string {
  const line = toLines(stripTerminalControlSequences(errorText ?? '')).find((candidate) =>
    candidate.trim()
  )
  return truncateSummary(line ?? 'Tool execution failed.')
}

type ToolSummary =
  | { detail: string | null; kind: 'failure'; text: string }
  | { chip?: string; kind: 'message'; isError: boolean; text: string; announce?: boolean }
  | { added: number; kind: 'diff'; removed: number; text: string }
  | { kind: 'output'; text: string }

function compactSearchChip(firstLine: string | undefined): string {
  if (!firstLine) return 'Done'
  const filesMatch = /^Found (\d+) file\(s\)/i.exec(firstLine)
  if (filesMatch) {
    const count = Number(filesMatch[1])
    return `${count} ${count === 1 ? 'file' : 'files'}`
  }
  const matchesMatch = /^Found (\d+) match(?:\(es\)|es)?/i.exec(firstLine)
  if (matchesMatch) {
    const count = Number(matchesMatch[1])
    return `${count} ${count === 1 ? 'match' : 'matches'}`
  }
  if (/^No matches found\.?/i.test(firstLine)) return '0 matches'
  if (/^No entries at this offset\.?/i.test(firstLine)) return '0 entries'
  return firstLine
}

function displayBashCommand(command: string): string {
  const firstLine = command.trim().split('\n')[0] ?? ''
  const withoutDirectory = firstLine.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^;&|]+)\s*&&\s*/, '')
  return withoutDirectory.length > MAX_COMMAND_CHARACTERS
    ? `${withoutDirectory.slice(0, MAX_COMMAND_CHARACTERS)}…`
    : withoutDirectory
}

function getFailureDetail(part: ToolActivityPart, headline: string): string | null {
  const streamed = part.liveOutput?.stderr || part.liveOutput?.stdout
  const candidates = streamed ? toLines(streamed) : toLines(part.errorText ?? '').slice(1)
  const detail = candidates
    .map(stripTerminalControlSequences)
    .findLast((line) => line.trim())
    ?.trim()
  return detail && detail !== headline ? truncateSummary(detail) : null
}

function compactOutputSummary(text: string): Extract<ToolSummary, { kind: 'output' }> {
  const clean = stripTerminalControlSequences(text).trimEnd()
  const lineStart = Math.max(clean.lastIndexOf('\n'), clean.lastIndexOf('\r')) + 1
  return {
    kind: 'output',
    text: truncateSummary(clean.slice(lineStart))
  }
}

function displayToolPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const isAbsolute = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
  const segments = normalized.split('/').filter(Boolean)
  if (!isAbsolute || segments.length <= 3) return normalized
  return `…/${segments.slice(-3).join('/')}`
}

function getRunningSummary(toolName: string): string {
  return (
    {
      Bash: 'Running…',
      Edit: 'Applying changes…',

      Glob: 'Searching…',
      Grep: 'Searching…',
      Read: 'Reading file…',
      LoadSkill: 'Loading skill…',
      ReadSkillResource: 'Reading skill resource…',
      Write: 'Writing file…'
    }[toolName] ?? 'Running…'
  )
}

function getToolSummary(
  part: ToolActivityPart,
  state: ToolActivityState,
  input: ToolTraceInput | undefined,
  output: string | undefined,
  presentation: ReturnType<typeof getToolTracePresentation>,
  liveOutput: ToolOutputDelta | undefined
): ToolSummary {
  if (state === 'failed') {
    const text = firstErrorLine(part.errorText)
    return { detail: getFailureDetail(part, text), kind: 'failure', text }
  }
  if (state === 'preparing') {
    const draft = part.toolName === 'Write' ? input?.content : input?.new_string
    return {
      kind: 'message',
      isError: false,
      text: draft ? `Drafting ${countUnits(countLines(draft), 'line')}…` : 'Preparing…'
    }
  }
  // Approval and interruption read through the row's status word instead of a
  // summary line; ToolTrace never asks for a summary in those states.

  if (state === 'streaming-output' && part.toolName === 'Bash') {
    const latest = liveOutput?.lastStream
      ? liveOutput[liveOutput.lastStream]
      : liveOutput?.stdout || liveOutput?.stderr
    if (latest) return compactOutputSummary(latest)
  }

  if (state === 'executing' || state === 'streaming-output') {
    return {
      kind: 'message',
      isError: false,
      text: getRunningSummary(part.toolName)
    }
  }

  switch (part.toolName) {
    case 'Glob':
    case 'Grep': {
      const firstLine = (presentation?.type === 'search' ? presentation.content : output)?.split(
        '\n'
      )[0]
      return {
        chip: compactSearchChip(firstLine),
        kind: 'message',
        isError: false,
        text: firstLine || 'Search completed.'
      }
    }
    case 'Read':
    case 'LoadSkill':
    case 'ReadSkillResource': {
      const lines = countOutputLines(
        presentation?.type === 'read' ? presentation.content : (output ?? '')
      )
      return {
        chip: `${lines}L`,
        kind: 'message',
        isError: false,
        text: `Read ${countUnits(lines, 'line')}.`
      }
    }
    case 'Edit': {
      const edits = presentation?.type === 'edit' ? presentation.edits : input?.edits
      if (!edits) return { chip: 'Updated', kind: 'message', isError: false, text: 'Updated file.' }
      const previews = edits.map(editPreview)
      const added = previews.reduce((count, edit) => count + edit.addedCount, 0)
      const removed = previews.reduce((count, edit) => count + edit.removedCount, 0)
      return {
        added,
        kind: 'diff',
        removed,
        text: `Added ${countUnits(added, 'line')}, removed ${countUnits(removed, 'line')}.`
      }
    }
    case 'Write': {
      // Restored traces strip input.content for storage; the presentation payload
      // retains it, so fall back before counting zero lines.
      const content = input?.content ?? (presentation?.type === 'write' ? presentation.content : '')
      const lines = countLines(content)
      return {
        chip: `${lines}L`,
        kind: 'message',
        isError: false,
        text: `Wrote ${countUnits(lines, 'line')}.`
      }
    }
    case 'Bash': {
      const content = presentation?.type === 'bash' ? presentation.content : output
      if (content === undefined)
        return { chip: 'Done', kind: 'message', isError: false, text: 'Completed.' }
      if (!content.trim())
        return { chip: '(No output)', kind: 'message', isError: false, text: '(No output)' }
      return compactOutputSummary(content)
    }
    default:
      return { chip: 'Done', kind: 'message', isError: false, text: 'Completed.' }
  }
}

function describeTool(toolName: string, input: ToolTraceInput): ToolDescription {
  // The invocation-label convention: ToolName(key input), e.g. Bash(npm test).
  switch (toolName) {
    case 'CallMcpTool':
      return { title: toolLabel(toolName), detail: input.tool ?? null }
    case 'SearchMcpTools':
      return { title: toolLabel(toolName), detail: input.query ?? null }
    case 'Glob':
    case 'Grep': {
      const abbreviatedPath = input.path ? displayToolPath(input.path) : null
      const detail =
        input.query && abbreviatedPath
          ? `${input.query} in ${abbreviatedPath}`
          : (input.query ?? abbreviatedPath ?? null)
      const fullDetail =
        input.query && input.path
          ? `${input.query} in ${input.path}`
          : (input.query ?? input.path ?? undefined)
      return { title: toolLabel(toolName), detail, fullDetail }
    }
    case 'Bash':
      return input.command
        ? {
            title: toolLabel(toolName),
            detail: displayBashCommand(input.command),
            fullDetail: input.command
          }
        : { title: 'Bash command', detail: null }
    case 'Edit':
    case 'Read':
    case 'Write':
    case 'LoadSkill':
    case 'ReadSkillResource':
      return input.path
        ? {
            title: toolLabel(toolName),
            accessibleDetail: input.path,
            detail: displayToolPath(input.path),
            fullDetail: input.path
          }
        : { title: `${toolLabel(toolName)} file`, detail: null }
    default:
      return { title: toolLabel(toolName), detail: null }
  }
}

type ToolNodeState = 'error' | 'incomplete' | 'running' | 'success'

function getToolNodeState(state: ToolActivityState): ToolNodeState {
  if (state === 'awaiting-approval' || state === 'denied') return 'incomplete'
  if (state === 'failed') return 'error'
  if (state === 'completed') return 'success'
  // An interrupted call must neither claim success nor pulse like it is still running.
  if (state === 'incomplete') return 'incomplete'
  return 'running'
}

/**
 * The row's own word for the three states a node color cannot say alone:
 * failure, approval, and interruption. Every other state reads through the
 * action, the target, and the summary line.
 */
function getToolStateWord(state: ToolActivityState): string | null {
  if (state === 'denied') return 'Not run · permission denied'
  if (state === 'failed') return 'Failed'
  if (state === 'awaiting-approval') return 'Awaiting approval'
  if (state === 'incomplete') return 'Interrupted'
  return null
}

/** Bash rows speak in active verbs while running and drop redundant status on completion. */
function getBashActionVerb(state: ToolActivityState): string | null {
  switch (state) {
    case 'denied':
      return 'Not run · permission denied'
    case 'completed':
      return null
    case 'awaiting-approval':
      return 'Awaiting approval'
    case 'preparing':
      return 'Preparing'
    case 'failed':
      return 'Failed to run'
    case 'incomplete':
      return 'Interrupted'
    default:
      return 'Running'
  }
}

function ToolIcon({ toolName }: { toolName: string }): React.JSX.Element {
  const Icon = {
    command: TerminalIcon,
    edit: FilePenLineIcon,
    handoff: ListChecksIcon,
    research: UsersIcon,
    search: SearchIcon,
    read: FileSearchIcon,
    skill: BookOpenIcon,
    write: FilePlus2Icon,
    tool: WrenchIcon
  }[getToolPresentation(toolName).iconKind]
  return <Icon aria-hidden="true" className="size-3.5" />
}

/** The row's leading marker: the tool's icon in a node box, tinted by run state. */
function ToolNode({
  state,
  toolName
}: {
  state: ToolNodeState
  toolName: string
}): React.JSX.Element {
  return (
    <span aria-hidden="true" className="agent-activity__node" data-state={state}>
      <ToolIcon toolName={toolName} />
    </span>
  )
}

function ToolInlineSummary({ summary }: { summary: ToolSummary }): React.JSX.Element | null {
  if (summary.kind === 'failure') return null
  if (summary.kind === 'diff') {
    return (
      <span className="agent-activity__meta font-mono tabular-nums" title={summary.text}>
        <span className="font-medium text-(--chat-diff-added)">+{summary.added}</span>
        <span className="font-medium text-(--chat-diff-removed)">-{summary.removed}</span>
      </span>
    )
  }
  if (summary.kind === 'output') {
    if (!summary.text) return null
    return (
      <span className="agent-activity__meta font-mono" title={summary.text}>
        <span className="min-w-0 truncate">{summary.text}</span>
      </span>
    )
  }
  if (summary.isError) return null
  const display = summary.chip ?? summary.text
  if (!display) return null
  return (
    <span
      aria-live={summary.announce ? 'polite' : undefined}
      className="agent-activity__meta tabular-nums"
      title={summary.text}
    >
      <span className="min-w-0 truncate">{display}</span>
    </span>
  )
}

function ToolSummaryLine({ summary }: { summary: ToolSummary }): React.JSX.Element {
  if (summary.kind === 'failure') {
    return (
      <div className="agent-activity__result agent-activity__result--error">
        <div>{summary.text}</div>
        {summary.detail ? (
          <div className="agent-activity__error-detail font-mono">{summary.detail}</div>
        ) : null}
      </div>
    )
  }
  if (summary.kind === 'diff') {
    return (
      <div className="agent-activity__result flex items-center gap-2 font-mono text-xs tabular-nums">
        <span className="font-medium text-(--chat-diff-added)">+{summary.added}</span>
        <span className="font-medium text-(--chat-diff-removed)">-{summary.removed}</span>
        <span className="sr-only">{summary.text}</span>
      </div>
    )
  }
  if (summary.kind === 'message') {
    return (
      <div
        aria-live={summary.announce ? 'polite' : undefined}
        className={
          summary.isError
            ? 'agent-activity__result agent-activity__result--error'
            : 'agent-activity__result'
        }
      >
        {summary.text}
      </div>
    )
  }
  return (
    <div className="agent-activity__result agent-activity__result--output">
      <pre>{summary.text}</pre>
    </div>
  )
}

function useElapsedSeconds(active: boolean): number {
  const [elapsedSeconds, setElapsedSeconds] = React.useState(0)

  React.useEffect(() => {
    if (!active) return
    const startedAt = Date.now()
    const intervalId = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1_000))
    }, 1_000)
    return () => window.clearInterval(intervalId)
  }, [active])

  return active ? elapsedSeconds : 0
}

/** A timeline summary uses the same validated input as the tool row. */
function getToolActivityLabel(part: ToolActivityPart): string {
  const input = parseToolInput(part)
  const action = getToolPresentation(part.toolName).activityLabel
  const target = input.success ? describeTool(part.toolName, input.data).detail : null
  return [action, target].filter(Boolean).join(' ')
}

/** Compact invocation with opt-in details; failures remain visible for recovery. */
function genericToolDetails(part: ToolActivityPart) {
  const input = GenericToolPayloadValueSchema.safeParse(part.input)
  const output = GenericToolPayloadValueSchema.safeParse(
    'output' in part ? part.output : part.errorText
  )
  return {
    input: formatGenericToolPayload(input.success ? input.data : undefined),
    output: formatGenericToolPayload(output.success ? output.data : undefined)
  }
}

const ToolTrace = React.memo(function ToolTrace({
  part,
  isActive = true
}: {
  part: ToolActivityPart
  isActive?: boolean
}): React.JSX.Element {
  // Disclosure is derived with a manual override: a failed trace opens by
  // default, the user's own toggle always wins, and streaming updates never
  // reset the choice. Rows stay mounted (the transcript is not virtualized),
  // so local state is the whole owner — no cross-render cache.
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null)
  const [hasOpened, setHasOpened] = React.useState(false)
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const activityState = getToolActivityState(part, isActive)
  const isFailed = activityState === 'failed'
  const nodeState = getToolNodeState(activityState)
  const input = React.useMemo(() => parseToolInput(part, part.input), [part])
  const rawOutput = 'output' in part ? part.output : undefined
  const output = React.useMemo(
    () => (rawOutput !== undefined ? ToolOutputSchema.safeParse(rawOutput) : undefined),
    [rawOutput]
  )
  const tool = React.useMemo(
    () =>
      input.success
        ? describeTool(part.toolName, input.data)
        : { detail: null, title: toolLabel(part.toolName) },
    [input, part.toolName]
  )
  const presentation = React.useMemo(
    () =>
      getToolTracePresentation(
        part.toolName,
        input.success ? input.data : undefined,
        output?.success ? output.data : undefined
      ),
    [input, output, part.toolName]
  )
  const hasGenericPanel = presentation == null && !getToolPresentation(part.toolName).known
  const isRunning = nodeState === 'running'
  const work = React.useMemo(
    () => getWorkTrace(part, presentation, activityState),
    [activityState, part, presentation]
  )
  const elapsedSeconds = useElapsedSeconds(isRunning && part.toolName === 'Bash')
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
          : getToolSummary(
              part,
              activityState,
              input.success ? input.data : undefined,
              output?.success ? output.data : undefined,
              presentation,
              part.liveOutput
            ),
    [activityState, input, isStateWordSummary, output, part, presentation, work]
  )
  // Failed mutations must not render their proposed edits as successfully applied.
  const isFileTool = ['Read', 'Edit', 'Write', 'LoadSkill', 'ReadSkillResource'].includes(
    part.toolName
  )
  const liveProposal = isActive && (presentation?.type === 'write' || presentation?.type === 'edit')
  const hasPanel =
    activityState !== 'denied' &&
    (work
      ? work.details != null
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
  // The name carries the state word wherever the summary line no longer does:
  // non-Bash rows state it as a new word, Bash rows only when the bare status
  // summary was dropped (approval, interruption); otherwise the names keep
  // their established shape.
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
  const { tools } = useReadingPreferences()
  const autoOpen =
    isFailed ||
    tools === 'all' ||
    (tools === 'edits' && (part.toolName === 'Edit' || part.toolName === 'Write'))
  const isExpanded = userExpanded ?? (autoOpen && hasPanel)
  const genericDetails = React.useMemo(
    () => (hasGenericPanel && (hasOpened || isExpanded) ? genericToolDetails(part) : null),
    [hasGenericPanel, hasOpened, isExpanded, part]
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
        <span aria-hidden="true" className="agent-activity__elapsed tabular-nums">
          {isRunning && elapsedSeconds >= 5 ? `${elapsedSeconds}s` : null}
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
              ? (hasOpened || isExpanded) && work.details
              : presentation != null
                ? (hasOpened || isExpanded) && (
                    <ToolTracePresentationView
                      command={input.success ? input.data.command : undefined}
                      errorText={part.state === 'output-error' ? part.errorText : undefined}
                      isDraft={activityState !== 'completed'}
                      isError={isFailed}
                      isStreaming={isRunning}
                      liveOutput={part.liveOutput}
                      path={input.success ? input.data.path : undefined}
                      presentation={presentation}
                    />
                  )
                : genericDetails &&
                  (hasOpened || isExpanded) && (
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
