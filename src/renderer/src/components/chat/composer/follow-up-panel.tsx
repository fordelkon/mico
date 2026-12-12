import { Button, IconTooltipButton, Textarea } from '@mico/ui'
import type { ChatResponseSlice } from '@renderer/hooks/chat'
import { FOLLOW_UP_TEXT_LIMIT } from '@shared/ipc/schemas/follow-ups'
import { ListOrderedIcon, PauseIcon, PencilIcon, PlayIcon, XIcon } from 'lucide-react'
import { readCompactCommand } from './composer-commands'

type Queue = NonNullable<ChatResponseSlice['followUps']>

function FollowUpPanel({
  queue,
  disabled
}: {
  queue: Queue
  disabled: boolean
}): React.JSX.Element | null {
  const { items, busy, paused, editing, error } = queue
  if (!items.length && !error) return null
  return (
    <section
      className="mx-auto mt-2 w-full max-w-[50rem] shrink-0 px-4 sm:px-6"
      aria-label="Follow-up queue"
    >
      <div className="rounded-xl border border-border bg-background px-3 py-1 text-xs">
        <div className="flex items-center gap-2 text-text-secondary">
          <ListOrderedIcon className="size-4" aria-hidden="true" />
          <span role="status" className="min-w-0 flex-1 truncate font-medium">
            {paused ? 'Queue paused' : editing ? 'Editing queue' : 'Up next'} · {items.length}
          </span>
          {error ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              disabled={busy}
              onClick={() => void queue.refresh()}
            >
              Refresh queue
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              disabled={disabled || Boolean(editing) || busy}
              onClick={() => queue.setPaused(!paused)}
            >
              {paused ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
              {paused ? 'Resume queue' : 'Pause queue'}
            </Button>
          )}
        </div>
        {error && (
          <p className="py-1 text-destructive" role="alert">
            {error}
          </p>
        )}
        <ol className="max-h-[22vh] overflow-y-auto overscroll-contain">
          {items.map((item, index) => (
            <li key={item.id} className="flex min-w-0 items-center gap-2">
              <span className="w-4 shrink-0 text-center tabular-nums text-text-tertiary">
                {index + 1}
              </span>
              {editing?.id === item.id ? (
                <div className="min-w-0 flex-1 py-1">
                  <Textarea
                    aria-label="Edit follow-up"
                    rows={2}
                    className="max-h-24 min-h-12 resize-none text-sm"
                    ref={focusEditor}
                    disabled={busy}
                    value={editing.text}
                    maxLength={FOLLOW_UP_TEXT_LIMIT}
                    onChange={(event) => queue.edit({ id: item.id, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing) queue.edit()
                    }}
                  />
                  <div className="mt-1 flex justify-end gap-1">
                    <Button
                      type="button"
                      className="h-7 text-xs"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => queue.edit()}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      className="h-7 text-xs"
                      size="sm"
                      disabled={
                        busy || !editing.text.trim() || Boolean(readCompactCommand(editing.text))
                      }
                      onClick={() => void queue.save()}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-sm" title={item.text}>
                    {item.text}
                  </span>
                  <IconTooltipButton
                    label={`Edit message ${index + 1}`}
                    icon={<PencilIcon aria-hidden="true" />}
                    className="size-7"
                    type="button"
                    disabled={busy || Boolean(editing) || Boolean(error)}
                    onClick={() => queue.edit(item)}
                  />
                  <IconTooltipButton
                    label={`Remove message ${index + 1}`}
                    icon={<XIcon aria-hidden="true" />}
                    className="size-7"
                    type="button"
                    disabled={busy || Boolean(editing) || Boolean(error)}
                    onClick={() => void queue.remove(item.id)}
                  />
                </>
              )}
            </li>
          ))}
        </ol>
      </div>
    </section>
  )
}

function focusEditor(node: HTMLTextAreaElement | null): void {
  node?.focus()
}

export { FollowUpPanel }
