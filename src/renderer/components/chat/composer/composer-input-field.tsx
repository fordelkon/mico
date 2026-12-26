import { Textarea } from '@mico/ui'
import type * as React from 'react'
import { ComposerTokenHighlight } from './composer-token-highlight'
import type { ComposerToken } from './draft/composer-draft-types'

type ComposerInputFieldProps = {
  draftKey: string
  draftText: string
  tokens: readonly ComposerToken[]
  textarea: HTMLTextAreaElement | null
  attachTextarea: (node: HTMLTextAreaElement | null) => void
  capabilityHint: string
  capabilityHintId: string
  skillMenuId: string
  showCompletions: boolean
  matchesLength: number
  selectedIndex: number
  isDisabled: boolean
  isComposing: boolean
  skillsMenuRef: React.RefObject<HTMLDivElement | null>
  compositionRef: React.RefObject<boolean>
  onFocusedChange: (focused: boolean) => void
  onComposingChange: (composing: boolean) => void
  onSelectionCaretChange: (caret: number) => void
  onResetSkillDismissal: () => void
  onDismissSkills: () => void
  onObserveDraft: (text: string) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onCopy: React.ClipboardEventHandler<HTMLTextAreaElement>
  onCut: React.ClipboardEventHandler<HTMLTextAreaElement>
  onPaste: React.ClipboardEventHandler<HTMLTextAreaElement>
}

function ComposerInputField({
  draftText,
  tokens,
  textarea,
  attachTextarea,
  capabilityHint,
  capabilityHintId,
  skillMenuId,
  showCompletions,
  matchesLength,
  selectedIndex,
  isDisabled,
  isComposing,
  skillsMenuRef,
  compositionRef,
  onFocusedChange,
  onComposingChange,
  onSelectionCaretChange,
  onResetSkillDismissal,
  onDismissSkills,
  onObserveDraft,
  onKeyDown,
  onCopy,
  onCut,
  onPaste
}: ComposerInputFieldProps): React.JSX.Element {
  return (
    <div className="relative">
      <ComposerTokenHighlight
        draft={draftText}
        hidden={isComposing}
        textarea={textarea}
        tokens={tokens}
      />
      {/* The hint is a static overlay instead of the native placeholder:
      Chromium lets a double-click on an empty textarea select the
      placeholder text. It sits inert and unselectable, mirroring the
      native placeholder's visibility (empty draft only). */}
      {capabilityHint && !draftText ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 left-0 z-0 truncate px-2 py-2 text-[length:var(--chat-reply-size,0.9375rem)] leading-6 text-text-tertiary/85 select-none"
          id={capabilityHintId}
        >
          {capabilityHint}
        </span>
      ) : null}
      <Textarea
        ref={attachTextarea}
        aria-activedescendant={
          showCompletions && matchesLength ? `${skillMenuId}-${selectedIndex}` : undefined
        }
        aria-autocomplete="list"
        aria-controls={showCompletions ? skillMenuId : undefined}
        // The visual hint is aria-hidden, so screen readers reach the
        // same text through description instead (the native placeholder
        // it replaces was announced).
        aria-describedby={capabilityHint && !draftText ? capabilityHintId : undefined}
        aria-label="Message"
        className="chat-composer__input field-sizing-fixed relative min-h-10 max-h-[min(30vh,20rem)] resize-none border-0 px-2 py-2 text-[length:var(--chat-reply-size,0.9375rem)] leading-6 shadow-none focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent"
        data-composing={isComposing ? 'true' : undefined}
        disabled={isDisabled}
        ink={false}
        value={draftText}
        onBlur={(event) => {
          onFocusedChange(false)
          // Leaving the composer dismisses the menu, including focus
          // moving to footer controls whose own popovers must not stack
          // on top of it. Focus staying inside this menu (for example
          // Retry skills) keeps it interactive.
          const nextTarget = event.relatedTarget
          if (!(nextTarget instanceof Node && skillsMenuRef.current?.contains(nextTarget))) {
            onDismissSkills()
          }
        }}
        onChange={(event) => {
          onResetSkillDismissal()
          const text = event.target.value
          onSelectionCaretChange(event.target.selectionStart ?? text.length)
          // Observation keeps native undo/redo with the browser; the
          // editor re-locates, retires, or flags tokens from this event.
          onObserveDraft(text)
        }}
        onCompositionEnd={() => {
          compositionRef.current = false
          onComposingChange(false)
        }}
        onCompositionStart={() => {
          compositionRef.current = true
          onComposingChange(true)
        }}
        onCopy={onCopy}
        onCut={onCut}
        onFocus={() => onFocusedChange(true)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onSelect={(event) => {
          onSelectionCaretChange(
            event.currentTarget.selectionStart ?? event.currentTarget.value.length
          )
        }}
      />
    </div>
  )
}

export { ComposerInputField }
