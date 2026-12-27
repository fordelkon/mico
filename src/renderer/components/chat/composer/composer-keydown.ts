import type * as React from 'react'
import { deleteTextareaRange } from './composer-edit-commands'
import { arrowTokenJump, backspaceDeletion, wordBackspaceDeletion } from './composer-editing'
import type { ComposerToken } from './draft/composer-draft-types'
import type { ComposerMenuItem } from './use-composer-skills'

type ComposerKeyDownContext = {
  isComposing: boolean
  textarea: HTMLTextAreaElement | null
  draftText: string
  isSending: boolean
  caret: number
  mode: 'disabled' | 'send' | 'stop'
  sendKey: 'enter' | 'modified'
  followUp: 'queue' | 'steer'
  canSubmitDraft: boolean
  contextDuringReply: boolean
  showFollowUps: boolean
  canQueue: boolean
  canSteer: boolean
  showCompletions: boolean
  matches: readonly ComposerMenuItem[]
  selectedIndex: number
  tokens: readonly ComposerToken[]
  onDismissCompletions: () => void
  onMoveSelection: (direction: number) => void
  onSelectIndex: (index: number) => void
  onSelectCompletion: (item: ComposerMenuItem) => void
  onSubmit: () => void
  onSubmitFollowUp: (intent: 'queue' | 'steer') => void
}

function isComposerImeKey(nativeEvent: KeyboardEvent): boolean {
  return nativeEvent.isComposing || nativeEvent.keyCode === 229 || nativeEvent.key === 'Process'
}

function isComposerSendKey(
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  sendKey: ComposerKeyDownContext['sendKey']
): boolean {
  return (
    event.key === 'Enter' &&
    !event.altKey &&
    !event.shiftKey &&
    (sendKey === 'enter' ? !event.metaKey && !event.ctrlKey : event.metaKey || event.ctrlKey)
  )
}

function handleComposerKeyDown(
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  context: ComposerKeyDownContext
): void {
  const nativeEvent = event.nativeEvent
  // IME confirmation arrives as a composition event (isComposing, keyCode
  // 229, or key "Process"); selection and sending must wait for the composed
  // text instead of treating the confirming keystroke as a command.
  if (context.isComposing || isComposerImeKey(nativeEvent)) {
    return
  }

  // Modified keys retain native editing even while completions are open.
  const isPlainKey = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
  const selected = context.matches[context.selectedIndex]
  const exactCommand =
    selected?.kind === 'command' &&
    !selected.prompt &&
    selected.token === context.draftText.trim() &&
    context.caret === context.draftText.length

  if (context.showCompletions && isPlainKey) {
    if (event.key === 'Escape') {
      event.preventDefault()
      context.onDismissCompletions()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      context.onMoveSelection(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Home' && context.matches.length) {
      event.preventDefault()
      context.onSelectIndex(0)
      return
    }
    if (event.key === 'End' && context.matches.length) {
      event.preventDefault()
      context.onSelectIndex(context.matches.length - 1)
      return
    }
    if (event.key === 'Enter') {
      // An unmatched leading token is still being edited; Enter must not
      // accidentally submit it as a half-written command.
      event.preventDefault()
      if (exactCommand && context.sendKey === 'enter') context.onSubmit()
      else if (selected) context.onSelectCompletion(selected)
      return
    }
    if (event.key === 'Tab' && context.matches.length) {
      event.preventDefault()
      context.onSelectCompletion(context.matches[context.selectedIndex])
      return
    }
  }

  // Atomic editing of the leading invocation token. Collapsed carets move or
  // delete the whole token through one native edit transaction (native
  // undo/redo included); selections, Shift, IME, and carets outside the
  // token keep the browser's own behavior.
  const { textarea } = context
  const caretCollapsed = Boolean(textarea && textarea.selectionStart === textarea.selectionEnd)
  const keyCaret = textarea?.selectionStart ?? 0
  if (event.key === 'Backspace' && caretCollapsed && !event.altKey && !event.shiftKey) {
    const deletion =
      event.ctrlKey || event.metaKey
        ? wordBackspaceDeletion(context.draftText, context.tokens, keyCaret)
        : isPlainKey
          ? backspaceDeletion(context.tokens, keyCaret)
          : null
    if (deletion && textarea) {
      event.preventDefault()
      deleteTextareaRange(textarea, deletion.start, deletion.end)
      return
    }
  }
  if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && isPlainKey && caretCollapsed) {
    const jump = arrowTokenJump(
      context.tokens,
      keyCaret,
      event.key === 'ArrowLeft' ? 'left' : 'right'
    )
    if (jump !== null && textarea) {
      event.preventDefault()
      textarea.setSelectionRange(jump, jump)
      return
    }
  }

  const modifiedEnter = isComposerSendKey(event, 'modified')
  if (
    context.showFollowUps &&
    modifiedEnter &&
    (context.followUp === 'queue' ? context.canQueue : context.canSteer)
  ) {
    event.preventDefault()
    if (!event.repeat) context.onSubmitFollowUp(context.followUp)
    return
  }

  // Never send an incomplete command or skill from the completion menu.
  if (
    isComposerSendKey(event, context.sendKey) &&
    (!context.showCompletions || exactCommand) &&
    (context.mode === 'send' || context.contextDuringReply) &&
    !context.isSending &&
    context.canSubmitDraft
  ) {
    event.preventDefault()
    if (!event.repeat) context.onSubmit()
  }
}

export { type ComposerKeyDownContext, handleComposerKeyDown, isComposerImeKey, isComposerSendKey }
