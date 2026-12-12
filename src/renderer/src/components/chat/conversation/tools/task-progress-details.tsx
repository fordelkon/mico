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
  return (
    <div className="min-w-0 space-y-3 wrap-anywhere text-xs leading-relaxed text-text-secondary">
      <p className="whitespace-pre-wrap text-sm font-medium text-foreground">{progress.goal}</p>
      {[
        { label: 'Blockers', notes: progress.blockers, Icon: CircleAlertIcon },
        { label: 'Next steps', notes: progress.next, Icon: ArrowRightIcon },
        { label: 'Completed', notes: progress.completed, Icon: CheckIcon }
      ].map(
        ({ label, notes, Icon }) =>
          notes.length > 0 && (
            <div key={label}>
              <p
                className={`flex items-center gap-1.5 font-medium ${notes === progress.blockers ? 'text-destructive' : 'text-foreground'}`}
              >
                <Icon aria-hidden="true" className="size-3.5" />
                {label}
              </p>
              <ul aria-label={label} className="mt-0.5 list-disc space-y-0.5 pl-5">
                {notes.map((note, index) => (
                  <li className="whitespace-pre-wrap" key={index}>
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )
      )}
    </div>
  )
}

export { readTaskProgress, TaskProgressDetails }
