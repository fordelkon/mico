import {
  type ChatToolTracePresentation,
  type TaskProgress,
  TaskProgressSchema,
  ToolTraceInputSchema
} from '@mico/coding-agent/contracts'
import { Alert, Badge, Separator } from '@mico/ui'
import { ArrowRightIcon, CheckIcon, CircleAlertIcon } from 'lucide-react'
import type * as React from 'react'
import * as z from 'zod'
import type { ToolActivityPart } from './tool-trace'

const liveHandoff = z.string()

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
  const content = saved?.type === 'read' ? saved.content : liveHandoff.safeParse(part.output).data
  if (!content) return
  try {
    return TaskProgressSchema.safeParse(JSON.parse(content)).data
  } catch {
    return
  }
}

function TaskProgressDetails({ progress }: { progress: TaskProgress }): React.JSX.Element {
  const totalItems = progress.completed.length + progress.next.length
  const allDone = totalItems > 0 && progress.next.length === 0 && progress.blockers.length === 0

  return (
    <div className="min-w-0 space-y-3 wrap-anywhere text-xs leading-relaxed text-text-secondary">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium text-foreground">
          {progress.goal}
        </p>
        {totalItems > 0 && (
          <Badge
            className="shrink-0 tabular-nums"
            ink={false}
            size="sm"
            variant={allDone ? 'success' : 'secondary'}
          >
            {progress.completed.length}/{totalItems} done
          </Badge>
        )}
      </div>

      {progress.blockers.length > 0 && (
        <Alert
          className="block space-y-1.5 px-3 py-2.5 text-xs"
          ink={false}
          role="note"
          variant="destructive"
        >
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
        </Alert>
      )}

      {progress.next.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <ArrowRightIcon aria-hidden="true" className="size-3.5 text-brand" />
            Next steps
          </p>
          <ul aria-label="Next steps" className="space-y-1.5 pl-0.5">
            {progress.next.map((note, index) => (
              <li className="flex items-start gap-2 whitespace-pre-wrap" key={index}>
                <span
                  aria-hidden="true"
                  className="mt-1 size-3 shrink-0 rounded-[3px] border border-border-default bg-surface-primary"
                />
                <span className="min-w-0 flex-1">{note}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {progress.completed.length > 0 && (
        <>
          {(progress.blockers.length > 0 || progress.next.length > 0) && (
            <Separator
              className="h-0 border-t border-dashed border-border-subtle bg-transparent"
              ink={false}
              variant="dashed"
            />
          )}
          <div className="space-y-1.5">
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
              Completed
            </p>
            <ul aria-label="Completed" className="space-y-1.5 pl-0.5">
              {progress.completed.map((note, index) => (
                <li className="flex items-start gap-2 whitespace-pre-wrap" key={index}>
                  <span
                    aria-hidden="true"
                    className="mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-success-surface text-success"
                  >
                    <CheckIcon className="size-2.5" />
                  </span>
                  <span className="min-w-0 flex-1">{note}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  )
}

export { readTaskProgress, TaskProgressDetails }
