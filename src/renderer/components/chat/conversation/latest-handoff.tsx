import type { TaskProgress } from '@mico/coding-agent/contracts'
import { Badge, Button, Paper, Popover, PopoverContent, PopoverTrigger, Separator } from '@mico/ui'
import { type ConversationTranscriptSource, useConversationTranscript } from '@renderer/hooks/chat'
import type { MicoUIMessage } from '@renderer/types/chat'
import { ChevronDownIcon, ClipboardListIcon } from 'lucide-react'
import * as React from 'react'
import { readTaskProgress, TaskProgressDetails } from './tools/task-progress-details'

function latestHandoff(messages: readonly MicoUIMessage[]): TaskProgress | undefined {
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
  const progress = React.useMemo(() => latestHandoff(messages), [messages])
  const [open, setOpen] = React.useState(false)
  const [feedback, setFeedback] = React.useState<string>()
  if (!progress) return null

  const blockerCount = progress.blockers.length
  const totalItems = progress.completed.length + progress.next.length
  const allDone = totalItems > 0 && progress.next.length === 0 && blockerCount === 0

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
          aria-label="Latest handoff"
          className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-muted/70 hover:text-text-primary"
          ink={false}
          size="sm"
          type="button"
          variant="ghost"
        >
          <ClipboardListIcon aria-hidden="true" />
          Handoff
          {blockerCount > 0 ? (
            <Badge className="font-normal" ink={false} size="sm" variant="destructive">
              {blockerCount} {blockerCount === 1 ? 'blocker' : 'blockers'}
            </Badge>
          ) : totalItems > 0 ? (
            <Badge
              className="tabular-nums font-normal"
              ink={false}
              size="sm"
              variant={allDone ? 'success' : 'outline'}
            >
              {progress.completed.length}/{totalItems}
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
        aria-label="Latest handoff"
        className="flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(25rem,90vw)] flex-col gap-3 rounded-xl p-4 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-text-secondary">Latest handoff</p>
          {blockerCount > 0 && (
            <Badge ink={false} size="sm" variant="destructive">
              {blockerCount} {blockerCount === 1 ? 'blocker' : 'blockers'}
            </Badge>
          )}
        </div>
        <Separator className="bg-border-subtle/70" ink={false} variant="hairline" />
        <div
          aria-label="Saved progress"
          className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
        >
          <Paper
            className="rounded-lg border border-border-subtle/70 bg-surface-secondary/45 p-3 before:hidden"
            ink={false}
            shadow="none"
            stock="card"
          >
            <TaskProgressDetails progress={progress} />
          </Paper>
        </div>
        {progress.next.length > 0 && (
          <>
            <Separator className="bg-border-subtle/70" ink={false} variant="hairline" />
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
                    () => setFeedback('Copy failed. Select the steps to copy manually.')
                  )
                }
              >
                Copy next steps
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

export { LatestHandoff }
