import { Alert, Button, IconTooltipButton, Kbd, Paper, Separator, Textarea } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import type { ChatResponseSlice } from '@renderer/hooks/chat'
import { FOLLOW_UP_TEXT_LIMIT } from '@shared/ipc/constants/follow-ups'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { readLocalCommand } from './composer-commands'

type Queue = NonNullable<ChatResponseSlice['followUps']>

const FollowUpPanel = React.memo(function FollowUpPanel({
  queue,
  disabled,
  compact = false
}: {
  queue: Queue
  disabled: boolean
  compact?: boolean
}): React.JSX.Element | null {
  const { items, busy, paused, editingId, error } = queue
  const [collapsed, setCollapsed] = React.useState(false)
  const [compactOverride, setCompactOverride] = React.useState<{
    readonly compact: boolean
    readonly expanded: boolean
  }>({ compact, expanded: false })
  const listId = React.useId()
  if (!items.length && !error && !busy) return null
  const isEditing = Boolean(editingId)
  const expandedInCompact = compact && compactOverride.compact && compactOverride.expanded
  const open = isEditing || Boolean(error) || (compact ? expandedInCompact : !collapsed)
  const toggleOpen = (): void => {
    if (compact) {
      setCompactOverride({ compact: true, expanded: !open })
    } else {
      setCollapsed(open)
    }
  }
  const label = busy
    ? 'Updating queue…'
    : paused
      ? 'Queue paused'
      : isEditing
        ? 'Editing queue'
        : 'Up next'
  return (
    <section
      className="mx-auto w-full max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+2rem)] shrink-0 px-4 sm:max-w-[calc(min(var(--chat-column-max-width,48rem),64rem)+3rem)] sm:px-6"
      aria-label="Follow-up queue"
    >
      <Paper
        stock="slip"
        shadow="slip"
        ink={true}
        radius={14}
        seed="follow-up-panel"
        className="rounded-[14px] px-2.5 py-1.5 text-xs"
      >
        <div className="flex items-center gap-1.5 text-text-secondary">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            ink={false}
            aria-label={open ? 'Collapse queue' : 'Expand queue'}
            aria-expanded={open}
            aria-controls={listId}
            disabled={isEditing || Boolean(error)}
            className="h-7 min-w-0 flex-1 justify-start gap-1.5 rounded-lg px-1.5 text-xs font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            onClick={toggleOpen}
          >
            {open ? (
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span role="status" className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{label}</span>
              {!busy && (compact || items.length > 1) && (
                <span className="shrink-0 font-normal tabular-nums text-text-tertiary">
                  {compact ? `· ${items.length} queued` : `${items.length} queued`}
                </span>
              )}
            </span>
          </Button>
          {error ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ink={false}
              className="text-xs"
              onClick={() => void queue.refresh()}
            >
              Refresh queue
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ink={false}
              className="text-xs"
              disabled={paused && (disabled || isEditing || busy)}
              onClick={() => queue.setPaused(!paused)}
            >
              {paused ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
              {paused ? 'Resume queue' : 'Pause queue'}
            </Button>
          )}
        </div>
        {error && (
          <Alert
            variant="destructive"
            ink={false}
            className="my-1 flex items-center rounded-lg border-0 px-2.5 py-1.5 text-xs"
          >
            <p className="min-w-0 flex-1 leading-snug">{error}</p>
          </Alert>
        )}
        <ol
          id={listId}
          hidden={!open}
          className="max-h-[22vh] overflow-x-hidden overflow-y-auto overscroll-contain p-0.5"
        >
          {items.map((item, index) => (
            <QueueRow key={item.id} item={item} position={index + 1} queue={queue} />
          ))}
        </ol>
      </Paper>
    </section>
  )
})

function QueueRow({
  item,
  position,
  queue
}: {
  item: FollowUp
  position: number
  queue: Queue
}): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const previewId = React.useId()
  const contentId = React.useId()
  const previewButton = React.useRef<HTMLButtonElement>(null)
  const movingFrom = React.useRef<HTMLButtonElement>(null)
  const editButton = React.useRef<HTMLButtonElement>(null)
  const isEditing = queue.editingId === item.id
  const wasEditing = React.useRef(false)
  React.useEffect(() => {
    if (wasEditing.current && !isEditing && document.activeElement === document.body)
      editButton.current?.focus()
    wasEditing.current = isEditing
  }, [isEditing])
  const locked = queue.busy || Boolean(queue.editingId) || Boolean(queue.error)
  const preview = item.text.slice(0, 160).split('\n', 1)[0]
  const isExpandable = preview.length < item.text.length
  const movable = queue.items.length > 1
  const move = (direction: -1 | 1, trigger: HTMLButtonElement): void => {
    const neighbor = queue.items[position - 1 + direction]
    if (!neighbor || locked) return
    movingFrom.current = trigger
    if (direction === -1) void queue.swap(neighbor.id, item.id)
    else void queue.swap(item.id, neighbor.id)
  }
  const handleMoveKey = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (!movable || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    move(event.key === 'ArrowUp' ? -1 : 1, event.currentTarget)
  }
  // A move can disable its own arrow. Keep keyboard navigation on the same
  // message after the host confirms, unless focus has already left the row.
  React.useLayoutEffect(() => {
    if (queue.busy || !movingFrom.current) return
    if (document.activeElement === movingFrom.current || document.activeElement === document.body) {
      previewButton.current?.focus({ preventScroll: true })
      previewButton.current?.scrollIntoView?.({ block: 'nearest' })
    }
    movingFrom.current = null
  }, [position, queue.busy])
  return (
    <li className="group/queue-row flex min-w-0 flex-col">
      {position > 1 && (
        <Separator variant="hairline" ink={false} className="my-0.5 bg-border-hairline" />
      )}
      <div className="flex min-w-0 items-start gap-1">
        <span className="w-6 shrink-0 text-center leading-7 tabular-nums text-text-tertiary">
          {position}
        </span>
        {isEditing ? (
          <QueueEditor key={item.id} queue={queue} item={item} />
        ) : (
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <Button
                ref={previewButton}
                type="button"
                variant="ghost"
                size="sm"
                ink={false}
                className={
                  isExpandable
                    ? 'min-w-0 flex-1 justify-start px-1 text-[13px] font-normal text-text-primary hover:bg-surface-hover'
                    : 'min-w-0 flex-1 cursor-default justify-start px-1 text-[13px] font-normal text-text-primary hover:bg-transparent active:scale-100'
                }
                aria-label={`Preview message ${position}`}
                aria-describedby={previewId}
                aria-expanded={isExpandable ? expanded : undefined}
                aria-controls={isExpandable ? contentId : undefined}
                aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                onKeyDown={handleMoveKey}
                onClick={isExpandable ? () => setExpanded(!expanded) : undefined}
              >
                <span id={previewId} className="min-w-0 truncate">
                  {preview}
                  {isExpandable ? '…' : ''}
                </span>
                {isExpandable ? (
                  expanded ? (
                    <ChevronDownIcon aria-hidden="true" className="text-text-tertiary" />
                  ) : (
                    <ChevronRightIcon aria-hidden="true" className="text-text-tertiary" />
                  )
                ) : null}
              </Button>
              <div className="flex shrink-0 items-center gap-0.5 transition-opacity duration-150 ease-ui-out [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/queue-row:opacity-100 group-focus-within/queue-row:opacity-100 motion-reduce:transition-none">
                {movable && (
                  <>
                    <IconTooltipButton
                      type="button"
                      size="icon-sm"
                      ink={false}
                      className="text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                      icon={<ArrowUpIcon aria-hidden="true" />}
                      label={`Move message ${position} up`}
                      tooltip={
                        <span className="inline-flex items-center gap-1.5">
                          <span>Move up</span>
                          <span className="inline-flex items-center gap-0.5">
                            <Kbd ink={false}>Alt</Kbd>
                            <Kbd ink={false}>↑</Kbd>
                          </span>
                        </span>
                      }
                      disabled={locked || position === 1}
                      onKeyDown={handleMoveKey}
                      onClick={(event) => move(-1, event.currentTarget)}
                    />
                    <IconTooltipButton
                      type="button"
                      size="icon-sm"
                      ink={false}
                      className="text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                      icon={<ArrowDownIcon aria-hidden="true" />}
                      label={`Move message ${position} down`}
                      tooltip={
                        <span className="inline-flex items-center gap-1.5">
                          <span>Move down</span>
                          <span className="inline-flex items-center gap-0.5">
                            <Kbd ink={false}>Alt</Kbd>
                            <Kbd ink={false}>↓</Kbd>
                          </span>
                        </span>
                      }
                      disabled={locked || position === queue.items.length}
                      onKeyDown={handleMoveKey}
                      onClick={(event) => move(1, event.currentTarget)}
                    />
                  </>
                )}
                <IconTooltipButton
                  ref={editButton}
                  onFocus={(event) => {
                    if (wasEditing.current) event.preventDefault()
                  }}
                  className="text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  label={`Edit message ${position}`}
                  icon={<PencilIcon aria-hidden="true" />}
                  size="icon-sm"
                  ink={false}
                  type="button"
                  disabled={locked}
                  onClick={() => queue.edit(item.id)}
                />
                <IconTooltipButton
                  className="text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  label={`Remove message ${position}`}
                  icon={<XIcon aria-hidden="true" />}
                  size="icon-sm"
                  ink={false}
                  type="button"
                  disabled={locked}
                  onClick={() => void queue.remove(item.id)}
                />
              </div>
            </div>
            {isExpandable ? (
              <p
                id={contentId}
                hidden={!expanded}
                className="px-1 pt-1 pb-2 text-[13px] leading-relaxed whitespace-pre-wrap text-text-secondary wrap-anywhere"
              >
                {expanded && item.text}
              </p>
            ) : null}
          </div>
        )}
      </div>
    </li>
  )
}

function QueueEditor({ queue, item }: { queue: Queue; item: FollowUp }): React.JSX.Element {
  const [text, setText] = React.useState(() => queue.editingDraft?.read() ?? item.text)
  const trimmed = text.trim()
  const command = readLocalCommand(trimmed)
  const issue = !trimmed
    ? 'Enter a message or cancel this edit.'
    : trimmed.length > FOLLOW_UP_TEXT_LIMIT
      ? `Shorten the message by ${(trimmed.length - FOLLOW_UP_TEXT_LIMIT).toLocaleString()} characters.`
      : command?.token === '/context'
        ? 'Use /context in the message box to inspect this reply.'
        : command
          ? 'Use /compact in the message box after this reply.'
          : undefined
  const canSave = !queue.busy && !issue && !queue.error
  const hintId = React.useId()
  const isMac = isMacPlatform()
  return (
    <div className="min-w-0 flex-1 p-1">
      <Textarea
        aria-label="Edit follow-up"
        aria-invalid={Boolean(issue)}
        aria-describedby={issue ? hintId : undefined}
        ink={false}
        rows={2}
        className="max-h-24 min-h-12 resize-none rounded-lg text-[13px] leading-[1.5] md:text-[13px]"
        ref={focusEditor}
        disabled={queue.busy}
        value={text}
        onChange={(event) => {
          queue.editingDraft?.write(event.target.value)
          setText(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Escape') {
            event.preventDefault()
            queue.edit()
          }
          if (
            event.key === 'Enter' &&
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey
          ) {
            event.preventDefault()
            if (canSave) void queue.save(item.id, text)
          }
        }}
      />
      <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
        {issue ? (
          <span id={hintId} className="mr-auto text-destructive" role="alert">
            {issue}
          </span>
        ) : null}
        <Button
          type="button"
          className="gap-1.5 text-xs"
          size="sm"
          variant="ghost"
          ink={false}
          aria-keyshortcuts="Escape"
          disabled={queue.busy}
          onClick={() => queue.edit()}
        >
          <span>Cancel</span>
          <Kbd aria-hidden="true" className="h-4 min-w-4 px-1 text-[10px] font-normal" ink={false}>
            Esc
          </Kbd>
        </Button>
        <Button
          type="button"
          className="gap-1.5 rounded-lg text-xs"
          size="sm"
          variant="secondary"
          ink={false}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          disabled={!canSave}
          onClick={() => void queue.save(item.id, text)}
        >
          <span>Save</span>
          <Kbd aria-hidden="true" className="h-4 min-w-4 px-1 text-[10px] font-normal" ink={false}>
            {isMac ? '⌘↵' : 'Ctrl↵'}
          </Kbd>
        </Button>
      </div>
    </div>
  )
}

function focusEditor(node: HTMLTextAreaElement | null): void {
  node?.focus()
}

export { FollowUpPanel }
