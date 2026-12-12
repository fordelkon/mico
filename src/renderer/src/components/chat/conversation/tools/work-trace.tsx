import {
  getResearchTaskState,
  ResearchInputSchema,
  ResearchResultsSchema,
  TaskProgressSchema,
  type ChatToolTracePresentation,
  type ResearchResult,
  type TaskProgress
} from '@mico/coding-agent/contracts'
import type * as React from 'react'
import type { ToolActivityPart } from './tool-trace'

type ResearchTask =
  | ResearchResult
  | {
      task: string
      status: ReturnType<typeof getResearchTaskState>
    }
type WorkTrace = {
  text: string
  isError: boolean
  details: React.JSX.Element | null
}

function WorkDetails({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="tool-trace__detail">
      <div
        aria-label={label}
        className="tool-trace__content overflow-y-auto p-3 text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {children}
      </div>
    </div>
  )
}

function Handoff({ progress }: { progress: TaskProgress }): React.JSX.Element {
  return (
    <WorkDetails label="Task handoff">
      <p className="whitespace-pre-wrap text-sm font-medium text-foreground">{progress.goal}</p>
      {[
        { label: 'Completed', notes: progress.completed },
        { label: 'Next steps', notes: progress.next },
        { label: 'Blockers', notes: progress.blockers }
      ].map(
        ({ label, notes }) =>
          notes.length > 0 && (
            <div key={label} className="mt-2">
              <p
                className={
                  notes === progress.blockers
                    ? 'font-medium text-destructive'
                    : 'font-medium text-foreground'
                }
              >
                {label}
              </p>
              <ul aria-label={label} className="list-disc space-y-0.5 pl-4">
                {notes.map((note, index) => (
                  <li className="whitespace-pre-wrap" key={index}>
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )
      )}
    </WorkDetails>
  )
}

const statusLabels = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed'
}

function Research({ tasks }: { tasks: ResearchTask[] }): React.JSX.Element {
  return (
    <WorkDetails label="Research tasks">
      <ol className="divide-y divide-border-subtle">
        {tasks.map((task, index) => (
          <li key={index} className="space-y-1 py-2 first:pt-0 last:pb-0">
            <div className="flex items-start gap-3">
              <span className="min-w-0 flex-1 whitespace-pre-wrap font-medium text-foreground">
                {task.task}
              </span>
              <span className={task.status === 'failed' ? 'shrink-0 text-destructive' : 'shrink-0'}>
                {statusLabels[task.status]}
              </span>
            </div>
            {'report' in task && <p className="whitespace-pre-wrap">{task.report}</p>}
            {'error' in task && (
              <p className="whitespace-pre-wrap text-destructive">{task.error}</p>
            )}
          </li>
        ))}
      </ol>
    </WorkDetails>
  )
}

function researchTrace(tasks: ResearchTask[]): WorkTrace {
  const text = Object.keys(statusLabels)
    .flatMap((status) => {
      const count = tasks.filter((task) => task.status === status).length
      return count ? [`${count} ${status}`] : []
    })
    .join(' · ')
  return {
    text,
    isError: tasks.some((task) => task.status === 'failed'),
    details: <Research tasks={tasks} />
  }
}

function getWorkTrace(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  isRunning: boolean
): WorkTrace | null {
  const research = part.toolName === 'DelegateResearch'
  if (!research && part.toolName !== 'RecordTaskProgress' && part.toolName !== 'ReadTaskProgress')
    return null
  if (research && isRunning && part.state === 'input-available') {
    const input = ResearchInputSchema.safeParse(part.input)
    if (!input.success) return null
    return researchTrace(
      input.data.tasks.map((task, index) => ({
        task,
        status: getResearchTaskState(index, part.liveOutput?.preview ?? '')
      }))
    )
  }

  // Replayed turns keep a short receipt in output/errorText and the actual
  // result in the saved preview. Live all-failed batches use errorText.
  if (part.state !== 'output-available' && part.state !== 'output-error') return null
  const saved = presentation?.type === 'read' ? presentation : undefined
  const content = saved?.content ?? part.errorText
  if (content === undefined) return null
  if (!saved?.isTruncated) {
    try {
      if (research) {
        const results = ResearchResultsSchema.safeParse(JSON.parse(content))
        if (results.success) return researchTrace(results.data)
      } else if (part.state === 'output-available') {
        if (part.toolName === 'ReadTaskProgress' && content === 'null')
          return { text: 'No handoff recorded yet.', isError: false, details: null }
        const handoff = TaskProgressSchema.safeParse(JSON.parse(content))
        if (handoff.success) {
          const { completed, next, blockers } = handoff.data
          return {
            text: [
              `${completed.length} completed`,
              `${next.length} next`,
              blockers.length
                ? `${blockers.length} blocker${blockers.length === 1 ? '' : 's'}`
                : null
            ]
              .filter(Boolean)
              .join(' · '),
            isError: false,
            details: <Handoff progress={handoff.data} />
          }
        }
      }
    } catch {
      // Older previews and plain-text tool failures can contain non-JSON text.
    }
  }
  if (part.state === 'output-error' && !saved) return null
  return {
    text: saved?.isTruncated
      ? 'Preview truncated.'
      : part.state === 'output-error'
        ? 'See error details.'
        : 'See tool output.',
    isError: part.state === 'output-error',
    details: (
      <WorkDetails label="Tool output">
        <pre className="whitespace-pre-wrap">{content}</pre>
      </WorkDetails>
    )
  }
}

export { getWorkTrace }
