import type { ChatToolTracePresentation } from '@mico/protocol'
import { Button } from '@mico/ui'
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleStopIcon,
  ClockIcon
} from 'lucide-react'
import * as React from 'react'
import { CodeModeTraceDetails, isCodeModeTool, summarizeCodeModeText } from './code-mode-trace'
import {
  decodeJsonObject,
  hasOnlyKeys,
  isJsonArray,
  isJsonObject,
  parseJsonText,
  readEnum,
  readString,
  readStringArray
} from './json-decode'
import {
  getResearchTaskState,
  MAX_TASKS_PER_BATCH,
  RESEARCH_MODES,
  RESEARCH_OUTPUT_FORMATS,
  RESEARCH_PREMISE_KINDS,
  type ResearchInput,
  type ResearchResult
} from './legacy-research'
import { getMcpTrace } from './mcp-trace'
import { decodeSubagentTrace, isSubagentCardTool } from './subagent-trace-decoder'
import { readTaskProgress, TaskProgressDetails } from './task-progress-details'
import type { ToolActivityPart, ToolActivityState, ToolOutputDelta } from './tool-trace'

const INITIAL_RESEARCH_TASKS = 5
const MAX_RESEARCH_RESULTS_CACHE = 32
const RESEARCH_INPUT_KEYS = new Set([
  'tasks',
  'mode',
  'role',
  'taskRoles',
  'outputFormat',
  'taskOutputFormats',
  'premises'
])
const PREMISE_KEYS = new Set(['kind', 'source', 'claim'])

const researchInputCache = new WeakMap<object, { readonly result: ResearchInput | undefined }>()
const researchResultsCache = new Map<string, ResearchResult[] | undefined>()

function isObjectWeakKey<T>(value: T): value is T & object {
  if (!value) return false
  return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]'
}

function decodeResearchInputUncached<T>(raw: T): ResearchInput | undefined {
  const record = decodeJsonObject(raw)
  if (!record || !hasOnlyKeys(record, RESEARCH_INPUT_KEYS)) return undefined
  const tasks = readStringArray(record.tasks, {
    trim: true,
    min: 1,
    max: 2_048,
    minItems: 1,
    maxItems: MAX_TASKS_PER_BATCH
  })
  if (!tasks) return undefined

  const result: ResearchInput = { tasks }
  if (record.mode !== undefined) {
    const mode = readEnum(record.mode, RESEARCH_MODES)
    if (!mode) return undefined
    result.mode = mode
  }
  if (record.role !== undefined) {
    const role = readString(record.role, { trim: true, min: 1, max: 64 })
    if (!role) return undefined
    result.role = role
  }
  if (record.taskRoles !== undefined) {
    const taskRoles = readStringArray(record.taskRoles, {
      trim: true,
      min: 1,
      max: 64,
      maxItems: MAX_TASKS_PER_BATCH
    })
    if (!taskRoles) return undefined
    result.taskRoles = taskRoles
  }
  if (record.outputFormat !== undefined) {
    const outputFormat = readEnum(record.outputFormat, RESEARCH_OUTPUT_FORMATS)
    if (!outputFormat) return undefined
    result.outputFormat = outputFormat
  }
  if (record.taskOutputFormats !== undefined) {
    if (
      !isJsonArray(record.taskOutputFormats) ||
      record.taskOutputFormats.length > MAX_TASKS_PER_BATCH
    ) {
      return undefined
    }
    const formats: (typeof RESEARCH_OUTPUT_FORMATS)[number][] = []
    for (const item of record.taskOutputFormats) {
      const fmt = readEnum(item, RESEARCH_OUTPUT_FORMATS)
      if (!fmt) return undefined
      formats.push(fmt)
    }
    result.taskOutputFormats = formats
  }
  if (record.premises !== undefined) {
    if (!isJsonArray(record.premises) || record.premises.length > 16) return undefined
    const premises: NonNullable<ResearchInput['premises']> = []
    for (const entry of record.premises) {
      if (!isJsonObject(entry) || !hasOnlyKeys(entry, PREMISE_KEYS)) return undefined
      const kind = readEnum(entry.kind, RESEARCH_PREMISE_KINDS)
      const source = readString(entry.source, { trim: true, min: 1, max: 256 })
      const claim = readString(entry.claim, { trim: true, min: 1, max: 512 })
      if (!kind || !source || !claim) return undefined
      premises.push({ kind, source, claim })
    }
    result.premises = premises
  }
  return result
}

function decodeResearchInput<T>(raw: T): ResearchInput | undefined {
  if (isObjectWeakKey(raw)) {
    const cached = researchInputCache.get(raw)
    if (cached) return cached.result
    const result = decodeResearchInputUncached(raw)
    researchInputCache.set(raw, { result })
    return result
  }
  return decodeResearchInputUncached(raw)
}

function parseResearchResultsUncached(content: string): ResearchResult[] | undefined {
  const parsed = parseJsonText(content)
  if (!isJsonArray(parsed) || parsed.length < 1 || parsed.length > MAX_TASKS_PER_BATCH) {
    return undefined
  }
  const results: ResearchResult[] = []
  for (const entry of parsed) {
    if (!isJsonObject(entry)) return undefined
    const task = readString(entry.task, { trim: true, min: 1, max: 2_048 })
    if (!task) return undefined
    const roleUsed =
      entry.roleUsed !== undefined
        ? readString(entry.roleUsed, { trim: true, min: 1, max: 64 })
        : undefined
    if (entry.roleUsed !== undefined && roleUsed === undefined) return undefined
    const forkFallbackReason =
      entry.forkFallbackReason !== undefined
        ? readString(entry.forkFallbackReason, { trim: true, min: 1, max: 64 })
        : undefined
    if (entry.forkFallbackReason !== undefined && forkFallbackReason === undefined) return undefined

    if (entry.status === 'completed') {
      const report = readString(entry.report)
      if (report === undefined) return undefined
      const item: Extract<ResearchResult, { status: 'completed' }> = {
        task,
        status: 'completed',
        report
      }
      if (roleUsed !== undefined) item.roleUsed = roleUsed
      if (forkFallbackReason !== undefined) item.forkFallbackReason = forkFallbackReason
      if (entry.outputFormat !== undefined) {
        const outputFormat = readEnum(entry.outputFormat, RESEARCH_OUTPUT_FORMATS)
        if (!outputFormat) return undefined
        item.outputFormat = outputFormat
      }
      if (entry.unverifiedPremises !== undefined) {
        const unverifiedPremises = readStringArray(entry.unverifiedPremises, { trim: true, min: 1 })
        if (!unverifiedPremises) return undefined
        item.unverifiedPremises = unverifiedPremises
      }
      results.push(item)
    } else if (entry.status === 'failed') {
      const error = readString(entry.error)
      if (error === undefined) return undefined
      const item: Extract<ResearchResult, { status: 'failed' }> = {
        task,
        status: 'failed',
        error
      }
      if (roleUsed !== undefined) item.roleUsed = roleUsed
      if (forkFallbackReason !== undefined) item.forkFallbackReason = forkFallbackReason
      results.push(item)
    } else {
      return undefined
    }
  }
  return results
}

function parseResearchResults(content: string): ResearchResult[] | undefined {
  if (researchResultsCache.has(content)) {
    return researchResultsCache.get(content)
  }
  const results = parseResearchResultsUncached(content)
  if (researchResultsCache.size >= MAX_RESEARCH_RESULTS_CACHE) {
    const oldestKey = researchResultsCache.keys().next().value
    if (oldestKey !== undefined) researchResultsCache.delete(oldestKey)
  }
  researchResultsCache.set(content, results)
  return results
}

type ResearchTask =
  | ResearchResult
  | {
      task: string
      status: ReturnType<typeof getResearchTaskState> | 'interrupted'
    }
type WorkTrace = {
  readonly text: string
  readonly isError: boolean
  readonly hasDetails: boolean
  readonly renderDetails: (() => React.JSX.Element) | null
}

function WorkDetails({
  label,
  flush = false,
  children
}: {
  label: string
  flush?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="tool-trace__detail">
      <div
        aria-label={label}
        className={
          flush
            ? 'tool-trace__content overflow-y-auto wrap-anywhere text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
            : 'tool-trace__content overflow-y-auto wrap-anywhere p-3 text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
        }
        role="region"
        tabIndex={0}
      >
        {children}
      </div>
    </div>
  )
}

const taskStates = {
  queued: { label: 'Queued', Icon: ClockIcon },
  running: { label: 'Running', Icon: CircleDashedIcon },
  completed: { label: 'Completed', Icon: CheckIcon },
  failed: { label: 'Failed', Icon: CircleAlertIcon },
  interrupted: { label: 'Interrupted', Icon: CircleStopIcon }
}

function Report({ report, index }: { report: string; index: number }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const id = React.useId()
  // Bound both long lines and many short ones so siblings remain discoverable.
  const preview = Array.from(report.split('\n', 4).join('\n')).slice(0, 280).join('')
  const label = expanded ? 'Show less' : 'Show full report'
  return (
    <div className="space-y-1">
      <p id={id} className="whitespace-pre-wrap">
        {expanded || preview.length === report.length ? report : `${preview}…`}
      </p>
      {preview.length < report.length && (
        <Button
          aria-controls={id}
          aria-expanded={expanded}
          aria-label={`${label} for task ${index + 1}`}
          className="-ml-1.5 px-1.5"
          ink={false}
          onClick={() => setExpanded(!expanded)}
          size="xs"
          type="button"
          variant="ghost"
        >
          {label}
        </Button>
      )}
    </div>
  )
}

function ResearchTaskList({ tasks }: { tasks: readonly ResearchTask[] }): React.JSX.Element {
  const [showAll, setShowAll] = React.useState(false)
  const visibleTasks = showAll ? tasks : tasks.slice(0, INITIAL_RESEARCH_TASKS)
  const hasMore = tasks.length > INITIAL_RESEARCH_TASKS

  return (
    <div className="space-y-2">
      <ol className="divide-y divide-border-hairline">
        {visibleTasks.map((task, index) => {
          const { label, Icon } = taskStates[task.status]
          return (
            <li key={index} className="space-y-1 py-2 first:pt-0 last:pb-0">
              <div className="flex items-start gap-3">
                <span className="min-w-0 flex-1 whitespace-pre-wrap font-medium text-foreground">
                  {task.task}
                </span>
                <span
                  className={`flex shrink-0 items-center gap-1 ${task.status === 'failed' ? 'text-destructive' : ''}`}
                >
                  <Icon aria-hidden="true" className="size-3.5" />
                  {label}
                </span>
              </div>
              {'report' in task && <Report report={task.report} index={index} />}
              {'error' in task && (
                <p className="whitespace-pre-wrap text-destructive">{task.error}</p>
              )}
            </li>
          )
        })}
      </ol>
      {hasMore ? (
        <Button
          className="-ml-1.5 px-1.5"
          ink={false}
          onClick={() => setShowAll((current) => !current)}
          size="xs"
          type="button"
          variant="ghost"
        >
          {showAll ? 'Show less' : 'Show more'}
        </Button>
      ) : null}
    </div>
  )
}

function researchTrace(tasks: ResearchTask[], truncated = false): WorkTrace {
  const text = Object.keys(taskStates)
    .flatMap((status) => {
      const count = tasks.filter((task) => task.status === status).length
      return count ? [`${count} ${status}`] : []
    })
    .join(', ')
  return {
    text: truncated ? `${text}, preview shortened` : text,
    isError: tasks.some((task) => task.status === 'failed'),
    hasDetails: true,
    renderDetails: () => (
      <WorkDetails label="Research tasks">
        <ResearchTaskList tasks={tasks} />
      </WorkDetails>
    )
  }
}

function firstNonEmptyLine(text: string): string {
  const line = text
    .split('\n')
    .find((candidate) => candidate.trim())
    ?.trim()
  return line ? line.slice(0, 160) : ''
}

function getWorkTrace(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  state: ToolActivityState,
  sessionId?: string,
  liveOutput: ToolOutputDelta | undefined = part.liveOutput
): WorkTrace | null {
  if (part.toolName === 'SearchMcpTools' || part.toolName === 'CallMcpTool') {
    const mcp = getMcpTrace(part, presentation)
    if (!mcp) return null
    return {
      text: mcp.text,
      isError: mcp.isError,
      hasDetails: true,
      renderDetails: () => (
        <WorkDetails
          flush={part.toolName === 'CallMcpTool'}
          label={part.toolName === 'CallMcpTool' ? 'MCP tool result' : 'MCP tool catalog'}
        >
          {mcp.renderDetails()}
        </WorkDetails>
      )
    }
  }
  if (isCodeModeTool(part.toolName)) {
    const summary = summarizeCodeModeText(part, presentation, state)
    return {
      text: summary.text,
      isError: summary.isError,
      hasDetails: true,
      renderDetails: () => (
        <WorkDetails flush label="Code Mode execution">
          <CodeModeTraceDetails
            part={part}
            presentation={presentation}
            sessionId={sessionId}
            showSummaryBadges
            state={state}
          />
        </WorkDetails>
      )
    }
  }
  if (isSubagentCardTool(part.toolName)) {
    const rawOutput = 'output' in part ? part.output : undefined
    const decoded = decodeSubagentTrace(part.toolName, part.input, rawOutput)
    const count = decoded.entries.length
    const isError =
      part.state === 'output-error' ||
      decoded.entries.some((entry) => entry.state === 'failed' || entry.status === 'failed')
    const firstSummary = decoded.entries[0]?.error ?? decoded.entries[0]?.summary
    const text =
      firstSummary ??
      (count > 1
        ? `${count} agents`
        : decoded.entries[0]
          ? `${decoded.entries[0].role}${decoded.entries[0].state ? ` (${decoded.entries[0].state})` : ''}`
          : '')
    return {
      text,
      isError,
      hasDetails: false,
      renderDetails: null
    }
  }
  const research = part.toolName === 'DelegateResearch'
  if (!research && part.toolName !== 'RecordTaskProgress' && part.toolName !== 'ReadTaskProgress')
    return null
  if (research && part.state === 'input-available') {
    const input = decodeResearchInput(part.input)
    if (!input) return null
    return researchTrace(
      input.tasks.map((task, index) => {
        const status = getResearchTaskState(index, liveOutput?.preview ?? '')
        return {
          task,
          status:
            state === 'incomplete' && (status === 'running' || status === 'queued')
              ? 'interrupted'
              : status
        }
      })
    )
  }

  if (part.state !== 'output-available' && part.state !== 'output-error') return null
  const saved = presentation?.type === 'read' ? presentation : undefined
  const content = saved?.content ?? part.errorText
  if (content === undefined) return null
  if (research) {
    const results = parseResearchResults(content)
    if (results) return researchTrace(results, saved?.isTruncated)
  } else if (part.state === 'output-available') {
    if (part.toolName === 'ReadTaskProgress' && content === 'null')
      return {
        text: 'No task progress recorded yet.',
        isError: false,
        hasDetails: false,
        renderDetails: null
      }
    const progress = readTaskProgress(part, saved)
    if (progress) {
      const { completed, next, blockers } = progress
      return {
        text: [
          `${completed.length} completed`,
          `${next.length} next`,
          blockers.length ? `${blockers.length} blocker${blockers.length === 1 ? '' : 's'}` : null
        ]
          .filter(Boolean)
          .join(', '),
        isError: false,
        hasDetails: true,
        renderDetails: () => (
          <WorkDetails label="Task progress">
            <TaskProgressDetails progress={progress} />
          </WorkDetails>
        )
      }
    }
  }
  if (part.state === 'output-error' && !saved) return null
  return {
    text: saved?.isTruncated ? 'Preview truncated' : firstNonEmptyLine(content),
    isError: part.state === 'output-error',
    hasDetails: true,
    renderDetails: () => (
      <WorkDetails label="Tool output">
        <pre className="whitespace-pre-wrap">{content}</pre>
      </WorkDetails>
    )
  }
}

export { getWorkTrace, type WorkTrace }
