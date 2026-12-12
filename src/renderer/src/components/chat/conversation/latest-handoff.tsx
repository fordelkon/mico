import { Button, Popover, PopoverContent, PopoverTrigger } from '@mico/ui'
import type { TaskProgress } from '@mico/coding-agent/contracts'
import { useConversationTranscript, type ConversationTranscriptSource } from '@renderer/hooks/chat'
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
  const [feedback, setFeedback] = React.useState<string>()
  if (!progress) return null

  const count = progress.blockers.length
  return (
    <Popover onOpenChange={() => setFeedback(undefined)}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label="Latest handoff"
          className="ml-auto h-8 shrink-0 gap-1.5 px-2 text-xs font-normal text-text-secondary"
        >
          <ClipboardListIcon aria-hidden="true" />
          Handoff
          {count > 0 && (
            <span className="text-destructive">
              {count} {count === 1 ? 'blocker' : 'blockers'}
            </span>
          )}
          <ChevronDownIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Latest handoff"
        className="flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(24rem,90vw)] flex-col gap-3 rounded-xl p-4 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <p className="text-xs font-medium text-text-secondary">Latest handoff</p>
        <div
          tabIndex={0}
          role="region"
          aria-label="Saved progress"
          className="min-h-0 overflow-y-auto overscroll-contain pr-2 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <TaskProgressDetails progress={progress} />
        </div>
        {progress.next.length > 0 && (
          <div className="flex items-center justify-between gap-3 border-t border-border-subtle pt-3">
            <span role="status" className="text-xs text-text-secondary">
              {feedback}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0 text-xs"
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
        )}
      </PopoverContent>
    </Popover>
  )
}

export { LatestHandoff }
