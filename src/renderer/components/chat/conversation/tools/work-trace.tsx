import {
  type ChatToolTracePresentation,
  getResearchTaskState,
  parseResearchResults,
  ResearchInputSchema,
  type ResearchResult
} from '@mico/coding-agent/contracts'
import { Button } from '@mico/ui'
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleStopIcon,
  ClockIcon
} from 'lucide-react'
import * as React from 'react'
import { getMcpTrace } from './mcp-trace'
import { getProgramTrace } from './program-trace'
import { readTaskProgress, TaskProgressDetails } from './task-progress-details'
import type { ToolActivityPart, ToolActivityState } from './tool-trace'

const INITIAL_RESEARCH_TASKS = 5

type ResearchTask =
  | ResearchResult
  | {
      task: string
      status: ReturnType<typeof getResearchTaskState> | 'interrupted'
    }
type WorkTrace = {
  text: string
  isError: boolean
  details: React.JSX.Element | null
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
    details: (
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
  state: ToolActivityState
): WorkTrace | null {
  if (part.toolName === 'SearchMcpTools' || part.toolName === 'CallMcpTool') {
    const mcp = getMcpTrace(part, presentation)
    if (!mcp) return null
    return {
      ...mcp,
      details: (
        <WorkDetails
          flush={part.toolName === 'CallMcpTool'}
          label={part.toolName === 'CallMcpTool' ? 'MCP tool result' : 'MCP tool catalog'}
        >
          {mcp.details}
        </WorkDetails>
      )
    }
  }
  if (part.toolName === 'RunToolProgram') {
    const program = getProgramTrace(part, presentation, state === 'executing')
    if (!program) return null
    return {
      ...program,
      details: (
        <WorkDetails flush label="Read sequence">
          {program.details}
        </WorkDetails>
      )
    }
  }
  const research = part.toolName === 'DelegateResearch'
  if (!research && part.toolName !== 'RecordTaskProgress' && part.toolName !== 'ReadTaskProgress')
    return null
  if (research && part.state === 'input-available') {
    const input = ResearchInputSchema.safeParse(part.input)
    if (!input.success) return null
    return researchTrace(
      input.data.tasks.map((task, index) => {
        const status = getResearchTaskState(index, part.liveOutput?.preview ?? '')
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
      return { text: 'No task progress recorded yet.', isError: false, details: null }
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
        details: (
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
    details: (
      <WorkDetails label="Tool output">
        <pre className="whitespace-pre-wrap">{content}</pre>
      </WorkDetails>
    )
  }
}

export { getWorkTrace }
