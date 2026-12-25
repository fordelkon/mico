import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
  IconMenuButton,
  Input,
  Kbd,
  SidebarMenuButton,
  SidebarMenuItem,
  Spinner
} from '@mico/ui'
import type { GlidingHighlightItemProps } from '@renderer/hooks/use-gliding-highlight'
import type { Conversation } from '@renderer/types/chat'
import { MoreHorizontalIcon, PencilIcon, ShieldQuestionMarkIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import './conversation-row.css'

const SPINNER_PHASE_LOCK_DELAY_MS = 500
const SPINNER_ANIMATION_DURATION_MS = 1000
const DELETE_ANIMATION_FALLBACK_MS = 400
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS
const MONTH_MS = 30 * DAY_MS
const YEAR_MS = 365 * DAY_MS
const MAX_DATE_MS = 8.64e15

function formatCompactRelativeTime(timestamp: number | undefined, now: number): string | null {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return null
  const elapsedMs = Math.max(0, now - timestamp)
  if (elapsedMs < MINUTE_MS) return 'now'
  if (elapsedMs < HOUR_MS) return `${Math.floor(elapsedMs / MINUTE_MS)}m`
  if (elapsedMs < DAY_MS) return `${Math.floor(elapsedMs / HOUR_MS)}h`
  if (elapsedMs < WEEK_MS) return `${Math.floor(elapsedMs / DAY_MS)}d`
  if (elapsedMs < MONTH_MS) return `${Math.floor(elapsedMs / WEEK_MS)}w`
  if (elapsedMs < YEAR_MS) return `${Math.floor(elapsedMs / MONTH_MS)}mo`
  return `${Math.floor(elapsedMs / YEAR_MS)}y`
}

type ConversationRowProps = {
  conversation: Conversation
  // Compaction feedback lives in the chat area; the row only protects deletion
  // while a summary is pending, without presenting any compaction state.
  isCompacting?: boolean
  awaitingApproval?: boolean
  isResponding: boolean
  now?: number
  selected: boolean
  onDeleteConversation: (conversationId: string) => Promise<void>
  onRenameConversation: (conversationId: string, title: string) => Promise<void>
  onRequestDelete?: (conversation: Conversation, confirm: () => void) => void
  onSelectConversation: (conversationId: string, options?: { focusComposer?: boolean }) => void
  shortcutNumber?: number
  glidingHighlightItemProps?: GlidingHighlightItemProps<HTMLLIElement>
}

type DeleteChatDialogProps = {
  open: boolean
  chatTitle?: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

function DeleteChatDialog({
  open,
  chatTitle,
  onOpenChange,
  onConfirm
}: DeleteChatDialogProps): React.JSX.Element {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete chat?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes &ldquo;{chatTitle}&rdquo; and its messages.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            Delete chat
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ApprovalIndicator({ name }: { name: string }): React.JSX.Element {
  return (
    <Badge
      aria-label={`Approval needed in ${name}`}
      className="conversation-row__approval px-1.5"
      role="status"
      seed="approval"
      size="sm"
      variant="destructive"
    >
      <ShieldQuestionMarkIcon aria-hidden="true" className="size-3" />
    </Badge>
  )
}

function ConversationRowStatus({
  label = 'Generating response'
}: {
  label?: string
}): React.JSX.Element {
  const [animationDelay, setAnimationDelay] = React.useState<number | null>(null)

  React.useEffect(() => {
    const timeout = window.setTimeout(
      () => setAnimationDelay(-(Date.now() % SPINNER_ANIMATION_DURATION_MS)),
      SPINNER_PHASE_LOCK_DELAY_MS
    )
    return () => window.clearTimeout(timeout)
  }, [])

  return (
    <Spinner
      aria-label={label}
      role="status"
      className="size-3.5 text-text-tertiary"
      style={animationDelay === null ? undefined : { animationDelay: `${animationDelay}ms` }}
    />
  )
}

function ConversationRowComponent({
  conversation,
  isCompacting = false,
  awaitingApproval = false,
  isResponding,
  now,
  selected,
  onDeleteConversation,
  onRenameConversation,
  onRequestDelete,
  onSelectConversation,
  shortcutNumber,
  glidingHighlightItemProps
}: ConversationRowProps): React.JSX.Element {
  const [fallbackNow] = React.useState(() => Date.now())
  const [editing, setEditing] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [deleteConfirmationOpen, setDeleteConfirmationOpen] = React.useState(false)
  const [draft, setDraft] = React.useState(conversation.title)
  const [savingTitle, setSavingTitle] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const errorId = React.useId()
  const compactingHintId = React.useId()
  const renamePendingRef = React.useRef(false)
  const deletePendingRef = React.useRef(false)
  const deleteFallbackTimeoutRef = React.useRef<number | null>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const buttonRef = React.useRef<HTMLButtonElement>(null)
  const titleRef = React.useRef<HTMLSpanElement>(null)
  const cancelledRef = React.useRef(false)
  const restoreFocusToButtonRef = React.useRef(false)
  const selectedAtFirstMouseDownRef = React.useRef<boolean | null>(null)
  const [titleTruncated, setTitleTruncated] = React.useState(false)

  React.useLayoutEffect(() => {
    const titleElement = titleRef.current
    if (!titleElement) return

    const measureTitleTruncation = (): void => {
      const truncated = titleElement.scrollWidth > titleElement.clientWidth
      setTitleTruncated((current) => (current === truncated ? current : truncated))
    }

    measureTitleTruncation()

    const ResizeObserverClass = window.ResizeObserver
    if (!ResizeObserverClass) return

    const resizeObserver = new ResizeObserverClass(measureTitleTruncation)
    resizeObserver.observe(titleElement)
    return () => resizeObserver.disconnect()
  }, [conversation.title, editing])

  // Focus after edit mode renders its input; restore focus to the row when exiting via keyboard.
  React.useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
      return
    }
    if (restoreFocusToButtonRef.current) {
      restoreFocusToButtonRef.current = false
      buttonRef.current?.focus()
    }
  }, [editing])

  const beginRename = (): void => {
    cancelledRef.current = false
    setActionError(null)
    setDraft(conversation.title)
    setEditing(true)
  }

  const beginRenameFromContextMenu = (): void => {
    // Let the menu release focus before the editing input claims it.
    window.requestAnimationFrame(beginRename)
  }

  const handleMouseDown = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (event.button === 0 && event.detail <= 1) {
      selectedAtFirstMouseDownRef.current = selected
    }
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
    // Avoid re-selecting on the second click of a double-click gesture.
    if (event.detail > 1) return
    onSelectConversation(conversation.id)
  }

  const handleDoubleClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    const wasSelected = selectedAtFirstMouseDownRef.current ?? selected
    selectedAtFirstMouseDownRef.current = null
    if (!selected || !wasSelected) return
    beginRename()
  }

  const handleButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (
      event.key === 'F2' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      !deleting
    ) {
      event.preventDefault()
      event.stopPropagation()
      beginRename()
    }
  }

  const commitRename = async (restoreFocus = false): Promise<void> => {
    if (cancelledRef.current || renamePendingRef.current) return
    const title = draft.trim()
    if (!title || title === conversation.title) {
      setActionError(null)
      restoreFocusToButtonRef.current = restoreFocus
      setEditing(false)
      return
    }
    renamePendingRef.current = true
    setSavingTitle(true)
    setActionError(null)
    try {
      await onRenameConversation(conversation.id, title)
      restoreFocusToButtonRef.current = restoreFocus
      setEditing(false)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not rename chat. Try again.')
      inputRef.current?.focus()
    } finally {
      renamePendingRef.current = false
      setSavingTitle(false)
    }
  }

  const clearDeleteFallbackTimeout = React.useCallback((): void => {
    if (deleteFallbackTimeoutRef.current !== null) {
      window.clearTimeout(deleteFallbackTimeoutRef.current)
      deleteFallbackTimeoutRef.current = null
    }
  }, [])

  React.useEffect(() => () => clearDeleteFallbackTimeout(), [clearDeleteFallbackTimeout])

  const deleteConversation = async (): Promise<void> => {
    clearDeleteFallbackTimeout()
    if (deletePendingRef.current) return
    deletePendingRef.current = true
    try {
      await onDeleteConversation(conversation.id)
    } catch (error) {
      setDeleting(false)
      setActionError(error instanceof Error ? error.message : 'Could not delete chat. Try again.')
    } finally {
      deletePendingRef.current = false
    }
  }

  const confirmDelete = (): void => {
    if (deleting || deletePendingRef.current || isCompacting) return

    setDeleteConfirmationOpen(false)
    setActionError(null)
    setDeleting(true)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Do not delay deletion behind an animation the user asked to suppress.
      void deleteConversation()
      return
    }

    // Complete deletion even if CSS animationend is suppressed (e.g. offscreen or hidden tab).
    clearDeleteFallbackTimeout()
    deleteFallbackTimeoutRef.current = window.setTimeout(() => {
      deleteFallbackTimeoutRef.current = null
      void deleteConversation()
    }, DELETE_ANIMATION_FALLBACK_MS)
  }

  const confirmDeleteRef = React.useRef(confirmDelete)
  React.useLayoutEffect(() => {
    confirmDeleteRef.current = confirmDelete
  })

  const requestDelete = (): void => {
    if (deleting || deletePendingRef.current || isCompacting) return

    if (onRequestDelete) {
      onRequestDelete(conversation, () => confirmDeleteRef.current())
    } else {
      setDeleteConfirmationOpen(true)
    }
  }

  const handleDeleteAnimationEnd = (event: React.AnimationEvent<HTMLLIElement>): void => {
    if (
      !deleting ||
      event.currentTarget !== event.target ||
      (event.animationName && event.animationName !== 'conversation-row-delete')
    ) {
      return
    }

    void deleteConversation()
  }

  const shortcutLabel =
    shortcutNumber !== undefined && window.api.windowControls.platform !== 'darwin' ? 'Alt' : '⌘'
  const relativeTime = formatCompactRelativeTime(conversation.lastActivityAt, now ?? fallbackNow)
  const timestampIso =
    conversation.lastActivityAt !== undefined &&
    Number.isFinite(conversation.lastActivityAt) &&
    conversation.lastActivityAt > 0 &&
    Math.abs(conversation.lastActivityAt) <= MAX_DATE_MS
      ? new Date(conversation.lastActivityAt).toISOString()
      : undefined
  const showTrailingMeta =
    !editing &&
    !deleting &&
    shortcutNumber === undefined &&
    !awaitingApproval &&
    (isResponding || relativeTime !== null)
  const dropdownCompactingHintId = `${compactingHintId}-dropdown`
  const contextCompactingHintId = `${compactingHintId}-context`

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={editing || deleting}>
        <SidebarMenuItem
          aria-busy={deleting || savingTitle || undefined}
          className="conversation-row relative z-10 mx-1.5 my-px"
          data-deleting={deleting || undefined}
          data-responding={isResponding || undefined}
          {...glidingHighlightItemProps}
          onAnimationEnd={handleDeleteAnimationEnd}
        >
          {editing ? (
            <Input
              className="h-8.5 rounded-lg border-border-subtle bg-sidebar-row-hover px-2.25 text-[13px] md:text-[13px] dark:bg-sidebar-row-hover"
              ink={false}
              ref={inputRef}
              aria-label="Conversation title"
              aria-describedby={actionError ? errorId : undefined}
              aria-invalid={actionError ? true : undefined}
              readOnly={savingTitle}
              value={draft}
              onBlur={() => void commitRename(false)}
              onChange={(event) => setDraft(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation()

                if (event.key === 'Enter') {
                  event.preventDefault()
                  void commitRename(true)
                }

                if (event.key === 'Escape' && !renamePendingRef.current) {
                  event.preventDefault()
                  cancelledRef.current = true
                  restoreFocusToButtonRef.current = true
                  setDraft(conversation.title)
                  setActionError(null)
                  setEditing(false)
                }
              }}
              onPointerDown={(event) => event.stopPropagation()}
            />
          ) : (
            <SidebarMenuButton
              aria-current={selected ? 'page' : undefined}
              aria-label={awaitingApproval ? conversation.title : undefined}
              title={awaitingApproval ? 'Approval needed' : undefined}
              className="relative h-8.5 rounded-lg pr-10.5 pl-2.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 data-active:font-normal data-[active=true]:bg-sidebar-row-active data-[active=true]:font-normal data-[active=true]:text-text-primary data-[active=true]:shadow-(--sidebar-row-active-shadow) motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={deleting}
              isActive={selected}
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleButtonKeyDown}
              onMouseDown={handleMouseDown}
              ref={buttonRef}
            >
              {awaitingApproval && <ApprovalIndicator name={conversation.title} />}
              <span
                className="conversation-row__title min-w-0 flex-1 truncate"
                ref={titleRef}
                title={titleTruncated ? conversation.title : undefined}
              >
                {conversation.title}
              </span>
              {shortcutNumber !== undefined && (
                <Kbd className="conversation-row__shortcut" ink={false}>
                  {shortcutLabel} {shortcutNumber}
                </Kbd>
              )}
            </SidebarMenuButton>
          )}
          {!editing && !deleting && shortcutNumber === undefined && (
            <div
              className="conversation-row__actions"
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <IconMenuButton
                className="text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-action hover:text-text-primary active:scale-[0.95] aria-expanded:bg-sidebar-row-action aria-expanded:text-text-primary motion-reduce:transition-none motion-reduce:active:scale-100"
                icon={<MoreHorizontalIcon aria-hidden="true" />}
                ink={false}
                label="More actions"
                size="icon-xs"
              >
                <DropdownMenuItem onSelect={beginRename}>
                  <PencilIcon aria-hidden="true" />
                  Rename
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  aria-describedby={isCompacting ? dropdownCompactingHintId : undefined}
                  disabled={isCompacting}
                  variant="destructive"
                  onSelect={requestDelete}
                >
                  <Trash2Icon aria-hidden="true" />
                  Delete
                </DropdownMenuItem>
                {isCompacting && (
                  <p
                    className="px-1.5 pt-0.5 pb-1 text-[11px] leading-[1.36] text-text-tertiary"
                    id={dropdownCompactingHintId}
                  >
                    Unavailable while compacting
                  </p>
                )}
              </IconMenuButton>
            </div>
          )}
          {showTrailingMeta && (
            <div className="conversation-row__meta">
              {isResponding ? (
                <ConversationRowStatus />
              ) : (
                <time className="conversation-row__time" dateTime={timestampIso}>
                  {relativeTime}
                </time>
              )}
            </div>
          )}
          {actionError && (
            <p className="px-2.5 py-1 text-xs text-destructive" id={errorId} role="alert">
              {actionError}
            </p>
          )}
          {!onRequestDelete ? (
            <DeleteChatDialog
              chatTitle={conversation.title}
              onConfirm={confirmDelete}
              onOpenChange={setDeleteConfirmationOpen}
              open={deleteConfirmationOpen}
            />
          ) : null}
        </SidebarMenuItem>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={beginRenameFromContextMenu}>
          <PencilIcon aria-hidden="true" />
          Rename
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          aria-describedby={isCompacting ? contextCompactingHintId : undefined}
          disabled={isCompacting}
          variant="destructive"
          onSelect={requestDelete}
        >
          <Trash2Icon aria-hidden="true" />
          Delete
        </ContextMenuItem>
        {isCompacting && (
          <p
            className="px-1.5 pt-0.5 pb-1 text-[11px] leading-[1.36] text-text-tertiary"
            id={contextCompactingHintId}
          >
            Unavailable while compacting
          </p>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

const ConversationRow = React.memo(ConversationRowComponent)

export { ApprovalIndicator, ConversationRow, DeleteChatDialog }
