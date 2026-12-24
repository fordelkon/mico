import {
  type ChatToolTracePresentation,
  type TaskProgress,
  TaskProgressSchema,
  ToolTraceInputSchema
} from '@mico/coding-agent/contracts'
import { ArrowRightIcon, CheckIcon, CircleAlertIcon } from 'lucide-react'
import type * as React from 'react'
import * as z from 'zod'
import type { ToolActivityPart } from './tool-trace'

const liveProgress = z.string()

/** Live calls return JSON. Replayed calls keep a receipt and a saved preview. */
function readTaskProgress(
  part: ToolActivityPart,
  presentation?: ChatToolTracePresentation
): TaskProgress | undefined {
  if (
    part.state !== 'output-available' ||
    (part.toolName !== 'RecordTaskProgress' && part.toolName !== 'ReadTaskProgress')
  )
    return
  const saved = presentation ?? ToolTraceInputSchema.safeParse(part.input).data?.__micoPresentation
  if (saved?.isTruncated) return
  const content = saved?.type === 'read' ? saved.content : liveProgress.safeParse(part.output).data
  if (!content) return
  try {
    return TaskProgressSchema.safeParse(JSON.parse(content)).data
  } catch {
    return
  }
}

function TaskProgressDetails({ progress }: { progress: TaskProgress }): React.JSX.Element {
  const totalItems = progress.completed.length + progress.next.length

  return (
    <div className="min-w-0 space-y-4 wrap-anywhere text-xs leading-relaxed text-text-secondary">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium text-foreground">
          {progress.goal}
        </p>
        {totalItems > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-text-tertiary">
            {progress.completed.length}/{totalItems} done
          </span>
        )}
      </div>

      {progress.blockers.length > 0 && (
        <div className="space-y-1.5 rounded-lg bg-danger-surface px-3 py-2.5 text-xs" role="note">
          <p className="flex items-center gap-1.5 font-medium text-destructive">
            <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            Blockers
          </p>
          <ul aria-label="Blockers" className="list-disc space-y-1 pl-4 text-destructive/95">
            {progress.blockers.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}

      {progress.next.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <ArrowRightIcon aria-hidden="true" className="size-3.5 text-brand" />
            Next steps
          </p>
          <ul aria-label="Next steps" className="list-disc space-y-1 pl-4">
            {progress.next.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}

      {progress.completed.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
            Completed
          </p>
          <ul aria-label="Completed" className="list-disc space-y-1 pl-4">
            {progress.completed.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export { readTaskProgress, TaskProgressDetails }
