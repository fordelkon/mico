import type { TaskProgress } from '@mico/coding-agent/contracts'
import { Badge, Button, Popover, PopoverContent, PopoverTrigger } from '@mico/ui'
import { type ConversationTranscriptSource, useConversationTranscript } from '@renderer/hooks/chat'
import type { MicoUIMessage } from '@renderer/types/chat'
import { ChevronDownIcon, ClipboardListIcon } from 'lucide-react'
import * as React from 'react'
import { readTaskProgress, TaskProgressDetails } from './tools/task-progress-details'

function latestProgress(messages: readonly MicoUIMessage[]): TaskProgress | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const part = messages[i].parts.findLast(
      (part) =>
        part.type === 'dynamic-tool' &&
        part.state === 'output-available' &&
        (part.toolName === 'RecordTaskProgress' || part.toolName === 'ReadTaskProgress')
    )
    if (part?.type === 'dynamic-tool') return readTaskProgress(part)
  }
  return undefined
}

function LatestHandoff({
  source
}: {
  source: ConversationTranscriptSource
}): React.JSX.Element | null {
  const { messages } = useConversationTranscript(source, { throttleMs: 250 })
  const progress = React.useMemo(() => latestProgress(messages), [messages])
  const [open, setOpen] = React.useState(false)
  const [feedback, setFeedback] = React.useState<string>()
  if (!progress) return null

  const blockerCount = progress.blockers.length

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        setFeedback(undefined)
      }}
    >
      <PopoverTrigger asChild>
        <Button
          aria-label="Task progress"
          className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary"
          ink={false}
          size="sm"
          type="button"
          variant="ghost"
        >
          <ClipboardListIcon aria-hidden="true" />
          Progress
          {blockerCount > 0 ? (
            <Badge className="font-normal" ink={false} size="sm" variant="destructive">
              {blockerCount} {blockerCount === 1 ? 'blocker' : 'blockers'}
            </Badge>
          ) : null}
          <ChevronDownIcon
            aria-hidden="true"
            className={
              open
                ? 'size-3.5 rotate-180 transition-transform duration-150 motion-reduce:transition-none'
                : 'size-3.5 transition-transform duration-150 motion-reduce:transition-none'
            }
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Task progress"
        className="flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(25rem,90vw)] flex-col gap-4 rounded-xl p-4 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <p className="text-xs font-medium text-text-secondary">Task progress</p>
        <div
          aria-label="Saved progress"
          className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
        >
          <TaskProgressDetails progress={progress} />
        </div>
        {progress.next.length > 0 && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-text-secondary" role="status">
              {feedback}
            </span>
            <Button
              className="shrink-0 rounded-lg text-xs"
              ink={false}
              size="sm"
              type="button"
              variant="outline"
              onClick={() =>
                void navigator.clipboard.writeText(progress.next.join('\n')).then(
                  () => setFeedback('Copied'),
                  () => setFeedback('Could not copy.')
                )
              }
            >
              Copy next steps
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

export { LatestHandoff }
