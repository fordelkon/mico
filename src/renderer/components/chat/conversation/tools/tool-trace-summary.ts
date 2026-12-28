import {
  getToolPresentation,
  getToolTracePresentation,
  type ToolPermissionData,
  type ToolTraceInput,
  toolLabel
} from '@mico/protocol'
import type { DynamicToolUIPart } from 'ai'
import { editPreview } from './edit-preview'
import { formatGenericToolPayload } from './generic-tool-trace'
import { describeSubagentToolInput, isSubagentCardTool } from './subagent-trace-decoder'
import { stripTerminalControlSequences } from './terminal-output'
import { parseToolTraceInput } from './tool-trace-input'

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
  chunks?: readonly ToolOutputStreamChunk[]
  preview: string
  stderr: string
  stdout: string
  lastStream?: 'stdout' | 'stderr' | 'preview'
}
type ToolActivityPart = DynamicToolUIPart & {
  liveOutput?: ToolOutputDelta
  permission?: ToolPermissionData
  /** Worker milestones carry no inputs or outputs from which to infer a summary. */
  statusOnly?: true
  /** Optional redacted single-line target shown for status-only worker milestones. */
  readonly toolDetail?: string
  /** Optional redacted compact summary shown for status-only worker milestones. */
  readonly toolSummary?: string
  /** Optional execution duration in milliseconds for worker milestones. */
  readonly durationMs?: number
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
type ToolNodeState = 'error' | 'incomplete' | 'running' | 'success'

type ToolSummary =
  | { detail: string | null; kind: 'failure'; text: string }
  | { chip?: string; kind: 'message'; isError: boolean; text: string; announce?: boolean }
  | { added: number; kind: 'diff'; removed: number; text: string }
  | { kind: 'output'; text: string }

// Keep live summaries stable; full streaming output belongs to the disclosure.
const MAX_SUMMARY_CHARACTERS = 2_000
const MAX_COMMAND_CHARACTERS = 120
const COMPACT_OUTPUT_TAIL_WINDOW = 4_096

const parsedInputCache = new WeakMap<WeakKey, ToolTraceInput | undefined>()

function isWeakMapKey<T>(value: T): value is T & WeakKey {
  return value !== null && value !== undefined && Object(value) === value
}

function parseToolInput(
  part: ToolActivityPart,
  rawInput: ToolActivityPart['input'] = part.input
): ToolTraceInput | undefined {
  if (isWeakMapKey(rawInput)) {
    if (parsedInputCache.has(rawInput)) return parsedInputCache.get(rawInput)
    const parsed = parseToolTraceInput(rawInput)
    parsedInputCache.set(rawInput, parsed)
    return parsed
  }
  return parseToolTraceInput(rawInput)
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
  if (!text) return 0
  let count = 1
  let cursor = text.indexOf('\n')
  while (cursor !== -1) {
    count += 1
    cursor = text.indexOf('\n', cursor + 1)
  }
  return count
}

function countUnits(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

function toLines(text: string): string[] {
  return text.replaceAll('\r', '').split('\n')
}

function hasNonWhitespaceChars(text: string, start: number, end: number): boolean {
  let sawPotentialUnicodeSpace = false
  for (let index = start; index < end; index += 1) {
    const ch = text.charCodeAt(index)
    if (ch <= 32) continue
    if (
      ch === 0xa0 ||
      (ch >= 0x2000 && ch <= 0x200a) ||
      ch === 0x2028 ||
      ch === 0x2029 ||
      ch === 0x202f ||
      ch === 0x205f ||
      ch === 0x3000 ||
      ch === 0xfeff
    ) {
      sawPotentialUnicodeSpace = true
      continue
    }
    return true
  }
  return sawPotentialUnicodeSpace ? text.slice(start, end).trim().length > 0 : false
}

function countOutputLines(output: string): number {
  if (!output) return 0
  // Stored read output can carry a trailing continuation marker; it is not file content.
  let count = 0
  let lineStart = 0
  const length = output.length
  while (lineStart <= length) {
    const nextNewline = output.indexOf('\n', lineStart)
    const lineEnd = nextNewline === -1 ? length : nextNewline
    if (lineEnd > lineStart) {
      let firstNonCr = lineStart
      while (firstNonCr < lineEnd && output.charCodeAt(firstNonCr) === 13) {
        firstNonCr += 1
      }
      if (
        hasNonWhitespaceChars(output, firstNonCr, lineEnd) &&
        !output.startsWith('[More content available', firstNonCr)
      ) {
        count += 1
      }
    }
    if (nextNewline === -1) break
    lineStart = nextNewline + 1
  }
  return count
}

function firstErrorLine(errorText: string | undefined): string {
  const line = toLines(stripTerminalControlSequences(errorText ?? '')).find((candidate) =>
    candidate.trim()
  )
  return truncateSummary(line ?? 'Tool execution failed.')
}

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

function getFailureDetail(
  part: ToolActivityPart,
  headline: string,
  liveOutput: ToolOutputDelta | undefined = part.liveOutput
): string | null {
  const streamed = liveOutput?.stderr || liveOutput?.stdout
  const candidates = streamed ? toLines(streamed) : toLines(part.errorText ?? '').slice(1)
  const detail = candidates
    .map(stripTerminalControlSequences)
    .findLast((line) => line.trim())
    ?.trim()
  return detail && detail !== headline ? truncateSummary(detail) : null
}

function compactOutputSummary(text: string): Extract<ToolSummary, { kind: 'output' }> {
  const truncatedWindow = text.length > COMPACT_OUTPUT_TAIL_WINDOW
  const tail = truncatedWindow ? text.slice(text.length - COMPACT_OUTPUT_TAIL_WINDOW) : text

  let end = tail.length
  while (end > 0) {
    const ch = tail.charCodeAt(end - 1)
    if (ch !== 10 && ch !== 13 && ch !== 32 && ch !== 9) break
    end -= 1
  }

  if (end > 0) {
    const rawLineStart =
      Math.max(tail.lastIndexOf('\n', end - 1), tail.lastIndexOf('\r', end - 1)) + 1
    if (rawLineStart > 0 || !truncatedWindow) {
      const rawLineClean = stripTerminalControlSequences(tail.slice(rawLineStart, end)).trimEnd()
      if (rawLineClean.length > 0 || rawLineStart === 0) {
        return {
          kind: 'output',
          text: truncateSummary(rawLineClean)
        }
      }
    }

    const tailClean = stripTerminalControlSequences(tail.slice(0, end)).trimEnd()
    if (tailClean.length > 0 || !truncatedWindow) {
      const lineStart = Math.max(tailClean.lastIndexOf('\n'), tailClean.lastIndexOf('\r')) + 1
      return {
        kind: 'output',
        text: truncateSummary(tailClean.slice(lineStart))
      }
    }
  }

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
      RunCode: 'Running code…',
      RunCodeProgram: 'Running code…',
      LoadSkill: 'Loading skill…',
      ReadSkillResource: 'Reading skill resource…',
      SpawnAgent: 'Spawning agent…',
      SendAgent: 'Messaging agent…',
      WaitAgents: 'Waiting for agents…',
      StopAgent: 'Stopping agent…',
      DelegateTask: 'Delegating task…',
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
    return { detail: getFailureDetail(part, text, liveOutput), kind: 'failure', text }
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
    case 'RunCode':
    case 'RunCodeProgram': {
      const content = presentation?.type === 'code-program' ? presentation.content : output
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

/** A timeline summary uses the same validated input as the tool row. */
function getToolActivityLabel(part: ToolActivityPart): string {
  const action = getToolPresentation(part.toolName).activityLabel
  if (isSubagentCardTool(part.toolName)) {
    const subagentTarget = describeSubagentToolInput(part.toolName, part.input).detail
    return [action, subagentTarget].filter(Boolean).join(' ')
  }
  const input = parseToolInput(part)
  const target = input ? describeTool(part.toolName, input).detail : null
  return [action, target].filter(Boolean).join(' ')
}

/** Compact invocation with opt-in details; failures remain visible for recovery. */
function genericToolDetails(part: ToolActivityPart) {
  return {
    input: formatGenericToolPayload(part.input),
    output: formatGenericToolPayload('output' in part ? part.output : part.errorText)
  }
}

export {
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
  type ToolDescription,
  type ToolNodeState,
  type ToolOutputDelta,
  type ToolOutputStreamChunk,
  type ToolSummary
}
