import {
  type ChatDocumentPart,
  type ChatSkillInvocationPart,
  MAX_STEERING_LENGTH,
  type ModelReasoningCapabilities,
  type PermissionMode,
  type ThinkingSelection
} from '@mico/coding-agent/contracts'
import { Alert, Button, Paper, Textarea } from '@mico/ui'

import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { CircleAlertIcon, TriangleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { useReadingPreferences } from '../../settings/appearances/reading-preferences'
import { ChatModelSelector } from './chat-model-selector'
import { ComposerActionGroup } from './composer-action-group'
import { ComposerApprovalContext } from './composer-approval-context'
import { ComposerAttachmentList, ComposerAttachments } from './composer-attachments'
import { readLocalCommand } from './composer-commands'
import { ComposerCompletionPopover } from './composer-completion-popover'
import { deleteTextareaRange, insertTextareaText } from './composer-edit-commands'
import { arrowTokenJump, backspaceDeletion, wordBackspaceDeletion } from './composer-editing'
import { ComposerPermissionSelector } from './composer-permission-selector'
import { ComposerTokenHighlight } from './composer-token-highlight'
import { ComposerTooltipGroup } from './composer-tooltip-context'
import { projectComposerDraft } from './draft/composer-draft-model'
import { composerDraftKey, useChatComposerDraft } from './draft/composer-drafts'
import { ProjectSelector } from './project-selector'
import { PromptInputs } from './prompt-inputs'
import { promptVariables } from './prompt-template'
import { ThinkingSelector } from './thinking-selector'
import { useComposerModelSelection } from './use-composer-model-selection'
import { useComposerSkills } from './use-composer-skills'
import './chat-composer.css'

type ChatComposerMode = 'disabled' | 'send' | 'stop'
type FollowUpAction = (text: string, onRecovered?: () => void) => Promise<boolean>

type ChatComposerProps = {
  approval?: React.ReactNode
  hasActiveApproval?: boolean
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  canAddProject?: boolean
  focusKey: number
  mode: ChatComposerMode
  onModelSelected: () => Promise<void>
  onAddProject?: () => Promise<void>
  onProjectSelected?: (project: WorkspaceProject) => void
  onProjectsRefresh?: () => Promise<void>
  projectId?: string | null
  projectLabel?: string | null
  projectPath?: string | null
  projects?: WorkspaceProject[]
  selectedModelEntryId?: string | null
  selectSessionModel?: (modelEntryId: string) => Promise<void>
  /**
   * Conversation identity of the active draft. `null` means a chat that does
   * not exist yet; its draft survives project changes and is cleared by the
   * submitted identity when the first message goes out.
   */
  draftConversationId?: string | null
  draftBranchId?: string
  onSend: (content: {
    text: string
    documents: ChatDocumentPart[]
    skillInvocation?: ChatSkillInvocationPart['data']
  }) => Promise<boolean>
  // Dispatches the built-in /compact command for the active conversation.
  // Its absence hides the command; availability is gated by the composer mode.
  onCompact?: () => void
  onContext: () => void
  onStop: () => void
  onQueue?: FollowUpAction
  onSteer?: FollowUpAction
  reasoningCapabilities: ModelReasoningCapabilities | null
  thinkingEffort: ThinkingSelection
  onThinkingEffortChange: (selection: ThinkingSelection) => void
}

// Typing shortcuts apply only on non-interactive background targets. The same
// boundary lets blank surface clicks focus the input without stealing controls.
// Interactive roles are enumerated instead of matching every [role]/[tabindex]:
// focusable trace/log containers must keep the type-to-focus behavior.
const interactiveTargetSelector = [
  'input',
  'textarea',
  'select',
  'button',
  'a',
  'summary',
  'details',
  'label',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="slider"]',
  '[role^="menu"]'
].join(', ')

type TextareaMetrics = {
  textarea: HTMLTextAreaElement | null
  height: number | null
  textLength: number
  newlineCount: number
  draftKey: string
  clientWidth: number
}

function countNewlines(text: string): number {
  let count = 0
  let index = text.indexOf('\n')
  while (index !== -1) {
    count += 1
    index = text.indexOf('\n', index + 1)
  }
  return count
}

function ChatComposer({
  approval,
  hasActiveApproval: externalHasActiveApproval,
  permissionMode = 'default',
  onPermissionModeChange,
  canAddProject = false,
  focusKey,
  mode,
  onModelSelected,
  onAddProject,
  onProjectSelected,
  onProjectsRefresh,
  projectId,
  projectLabel,
  projectPath,
  projects = [],
  selectedModelEntryId,
  selectSessionModel,
  draftConversationId = null,
  draftBranchId,
  onSend,
  onCompact,
  onContext,
  onStop,
  onQueue,
  onSteer,
  reasoningCapabilities,
  thinkingEffort,
  onThinkingEffortChange
}: ChatComposerProps): React.JSX.Element {
  // Drafts live in the renderer-owned store, so switching conversations keeps
  // each draft separate and leaving for Settings keeps the draft alive.
  const draftKey = composerDraftKey(draftConversationId, draftBranchId)
  const { currentModelId, hasSelectedModel, isSelecting, library, selectionError, selectModel } =
    useComposerModelSelection({
      draftKey,
      onModelSelected,
      selectedModelEntryId,
      selectSessionModel
    })
  const [draft, draftActions] = useChatComposerDraft(draftKey)
  // The caret position at the latest edit; the menu opens only while the user
  // is still editing the leading token.
  const [selection, setSelection] = React.useState({ key: draftKey, caret: draft.text.length })
  const caret = selection.key === draftKey ? selection.caret : draft.text.length
  const skills = useComposerSkills(projectId, draft.text, {
    offerCompactCommand: onCompact !== undefined,
    contextOnly: mode === 'stop',
    caret
  })
  const projection = React.useMemo(
    () => projectComposerDraft(draft, skills.knownSkillNames),
    [draft, skills.knownSkillNames]
  )
  const canSubmitDraft =
    Boolean(projection.localCommand) || (hasSelectedModel && projection.hasContent)
  const contextDuringReply = mode === 'stop' && projection.localCommand === '/context'
  const showFollowUps =
    mode === 'stop' &&
    Boolean(onQueue || onSteer) &&
    !projection.localCommand &&
    projection.hasContent
  const hasFollowUpSkill = projection.tokens.some((token) => token.kind === 'skill')
  const followUpDisabledReason =
    draft.documents.length > 0 && hasFollowUpSkill
      ? 'Only plain text is supported during a reply. Remove skills and attachments.'
      : draft.documents.length > 0
        ? 'Attachments cannot be queued or steered during a reply.'
        : hasFollowUpSkill
          ? 'Skills cannot be queued or steered during a reply.'
          : undefined
  const skillMenuId = React.useId()
  const capabilityHintId = React.useId()
  const [isFocused, setIsFocused] = React.useState(false)
  const [hasActiveApproval, setHasActiveApproval] = React.useState(false)
  const [attachmentError, setAttachmentError] = React.useState<{
    key: string
    message: string
  } | null>(null)
  const visibleAttachmentError = attachmentError?.key === draftKey ? attachmentError.message : null
  const activeError = draft.sendError ?? visibleAttachmentError ?? selectionError
  const handleAttachmentError = React.useCallback(
    (message: string | null): void => {
      setAttachmentError(message ? { key: draftKey, message } : null)
    },
    [draftKey]
  )
  const surfaceRef = React.useRef<HTMLElement>(null)
  const skillsMenuRef = React.useRef<HTMLDivElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  // The mounted textarea element, so effects that render before the textarea
  // sibling (the highlight mirror) can depend on the element itself instead of
  // reading a ref that is still null during their first layout effect run.
  const [textarea, setTextarea] = React.useState<HTMLTextAreaElement | null>(null)
  const attachTextarea = React.useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node
    setTextarea(node)
  }, [])
  const { followUp, sendKey } = useReadingPreferences()
  const compositionRef = React.useRef(false)
  // IME composition hides the highlight mirror so the native glyphs and
  // underline stay visible; the keydown guard keeps awaiting confirmation.
  const [isComposing, setIsComposing] = React.useState(false)
  const mountedRef = React.useRef(false)
  const previousFocusKeyRef = React.useRef(focusKey)
  const previousModeRef = React.useRef(mode)
  const followUpFocus = React.useRef<string | null>(null)
  const textareaMetricsRef = React.useRef<TextareaMetrics>({
    textarea: null,
    height: null,
    textLength: 0,
    newlineCount: 0,
    draftKey,
    clientWidth: 0
  })
  const isDisabled = mode === 'disabled' || draft.isSending
  const configurationDisabled = mode !== 'send' || draft.isSending || isSelecting
  const showCompletions =
    skills.isOpen &&
    !isDisabled &&
    (mode === 'send' || (skills.queryMode === 'slash' && skills.matches.length > 0))
  const hasSkills = skills.knownSkillNames.size > 0
  const effectiveHasActiveApproval =
    externalHasActiveApproval ?? (Boolean(approval) && hasActiveApproval)
  const capabilityHint = effectiveHasActiveApproval
    ? mode === 'stop' && (onQueue || onSteer)
      ? 'Review the pending approval above, or type a follow-up.'
      : 'Review the pending approval above.'
    : mode === 'stop' && onQueue
      ? onSteer
        ? 'Queue a follow-up or steer this reply.'
        : 'Queue a follow-up for the next turn.'
      : hasSkills
        ? 'Use / for commands, $ for skills.'
        : 'Use / for commands.'

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : document.activeElement
      const isInteractiveTarget =
        target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest(interactiveTargetSelector)))

      if (
        mode !== 'send' ||
        draft.isSending ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.key.length !== 1 ||
        isInteractiveTarget
      )
        return

      textareaRef.current?.focus()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [draft.isSending, mode])

  // Restore typing readiness after a conversation becomes available for input.
  React.useEffect(() => {
    const isInitialMount = !mountedRef.current
    const focusKeyChanged = previousFocusKeyRef.current !== focusKey
    const becameSendable = previousModeRef.current !== 'send' && mode === 'send'
    const shouldFocusOnMount = isInitialMount && focusKey > 0
    mountedRef.current = true
    previousFocusKeyRef.current = focusKey
    previousModeRef.current = mode

    const focusAvailable = !document.activeElement || document.activeElement === document.body
    if (
      (focusKeyChanged || (becameSendable && focusAvailable) || shouldFocusOnMount) &&
      mode === 'send'
    ) {
      textareaRef.current?.focus()
    }
  }, [focusKey, mode])

  React.useEffect(() => {
    if (!followUpFocus.current) return
    if (followUpFocus.current !== draftKey) followUpFocus.current = null
    else if (!draft.isSending) {
      followUpFocus.current = null
      if (document.activeElement === document.body) textareaRef.current?.focus()
    }
  }, [draftKey, draft.isSending])

  React.useLayoutEffect(() => {
    const node = textareaRef.current
    if (!node) return

    const metrics = textareaMetricsRef.current
    const textLength = draft.text.length
    const newlineCount = countNewlines(draft.text)
    const clientWidth = node.clientWidth
    const previousHeight = metrics.height

    if (
      metrics.textarea === node &&
      previousHeight !== null &&
      textLength === 0 &&
      metrics.textLength === 0 &&
      clientWidth === metrics.clientWidth
    ) {
      metrics.draftKey = draftKey
      return
    }

    if (
      metrics.textarea !== node ||
      previousHeight === null ||
      textLength === 0 ||
      draftKey !== metrics.draftKey ||
      textLength <= metrics.textLength ||
      newlineCount < metrics.newlineCount ||
      clientWidth !== metrics.clientWidth
    ) {
      node.style.height = 'auto'
      const nextHeight = node.scrollHeight
      node.style.height = `${nextHeight}px`
      metrics.textarea = node
      metrics.height = nextHeight
      metrics.textLength = textLength
      metrics.newlineCount = newlineCount
      metrics.draftKey = draftKey
      metrics.clientWidth = clientWidth
      return
    }

    const nextScrollHeight = node.scrollHeight
    if (nextScrollHeight > previousHeight) {
      node.style.height = `${nextScrollHeight}px`
      metrics.height = nextScrollHeight
    }
    metrics.textLength = textLength
    metrics.newlineCount = newlineCount
  }, [draft.text, draftKey])

  React.useLayoutEffect(() => {
    const node = textareaRef.current
    if (!node) return

    const observer = new ResizeObserver(() => {
      const currentWidth = node.clientWidth
      const metrics = textareaMetricsRef.current
      if (metrics.textarea !== node || currentWidth === metrics.clientWidth) return

      metrics.clientWidth = currentWidth
      node.style.height = 'auto'
      const nextHeight = node.scrollHeight
      node.style.height = `${nextHeight}px`
      metrics.height = nextHeight
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const submit = (): void => {
    void draftActions.submit({
      canSend: mode === 'send' && !isSelecting,
      hasSelectedModel,
      onSend,
      onCompact,
      onContext: mode === 'disabled' ? undefined : onContext,
      resolveInvocation: skills.resolveInvocation
    })
  }

  const submitFollowUp = (intent: 'queue' | 'steer'): void => {
    const deliver = intent === 'queue' ? onQueue : onSteer
    if (!showFollowUps || !deliver || isComposing) return
    followUpFocus.current = draftKey
    const acknowledge = draftActions.captureAcknowledge()
    void draftActions.submit({
      canSend: true,
      hasSelectedModel: true,
      resolveInvocation: skills.resolveInvocation,
      onSend: async ({ text, documents, skillInvocation }) => {
        if (documents.length || skillInvocation || readLocalCommand(text))
          throw new Error(
            'Only plain text is supported during a reply. Send commands, skills, and attachments after it finishes.'
          )
        if (intent === 'steer' && text.trim().length > MAX_STEERING_LENGTH)
          throw new Error(
            `Shorten the steering message to ${MAX_STEERING_LENGTH.toLocaleString()} characters or queue it as a follow-up.`
          )
        return deliver(text, acknowledge)
      }
    })
  }

  const [pendingPrompt, setPendingPrompt] = React.useState<{
    item: (typeof skills.matches)[number] & {
      kind: 'command'
      prompt: NonNullable<Extract<(typeof skills.matches)[number], { kind: 'command' }>['prompt']>
    }
  } | null>(null)

  const applyCompletionToTextarea = (
    item: (typeof skills.matches)[number],
    expanded?: string
  ): void => {
    const textarea = textareaRef.current
    if (!textarea) return
    // A single browser edit transaction — not a setState write — keeps the
    // input event flow and native undo/redo identical to typing.
    const completion = skills.applyCompletion(item, expanded)
    textarea.focus()
    textarea.setSelectionRange(completion.replacedStart, completion.replacedEnd)
    insertTextareaText(completion.text)
    textarea.setSelectionRange(completion.caret, completion.caret)
  }

  const selectCompletion = (item: (typeof skills.matches)[number]): void => {
    if (item.kind === 'command' && item.prompt && promptVariables(item.prompt.content).length > 0) {
      setPendingPrompt({ item: { ...item, prompt: item.prompt } })
      return
    }
    applyCompletionToTextarea(item)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const nativeEvent = event.nativeEvent
    // IME confirmation arrives as a composition event (isComposing, keyCode
    // 229, or key "Process"); selection and sending must wait for the composed
    // text instead of treating the confirming keystroke as a command.
    if (
      compositionRef.current ||
      nativeEvent.isComposing ||
      nativeEvent.keyCode === 229 ||
      nativeEvent.key === 'Process'
    )
      return
    // Modified keys retain native editing even while completions are open.
    const isPlainKey = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
    const selected = skills.matches[skills.selectedIndex]
    const exactCommand =
      selected?.kind === 'command' &&
      !selected.prompt &&
      selected.token === draft.text.trim() &&
      caret === draft.text.length
    if (showCompletions && isPlainKey) {
      if (event.key === 'Escape') {
        event.preventDefault()
        skills.dismiss()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        skills.moveSelection(event.key === 'ArrowDown' ? 1 : -1)
        return
      }
      if (event.key === 'Home' && skills.matches.length) {
        event.preventDefault()
        skills.selectIndex(0)
        return
      }
      if (event.key === 'End' && skills.matches.length) {
        event.preventDefault()
        skills.selectIndex(skills.matches.length - 1)
        return
      }
      if (event.key === 'Enter') {
        // An unmatched leading token is still being edited; Enter must not
        // accidentally submit it as a half-written command.
        event.preventDefault()
        if (exactCommand && sendKey === 'enter') submit()
        else if (selected) selectCompletion(selected)
        return
      }
      if (event.key === 'Tab' && skills.matches.length) {
        event.preventDefault()
        selectCompletion(skills.matches[skills.selectedIndex])
        return
      }
    }
    // Atomic editing of the leading invocation token. Collapsed carets move or
    // delete the whole token through one native edit transaction (native
    // undo/redo included); selections, Shift, IME, and carets outside the
    // token keep the browser's own behavior.
    const textarea = textareaRef.current
    const caretCollapsed = Boolean(textarea && textarea.selectionStart === textarea.selectionEnd)
    const keyCaret = textarea?.selectionStart ?? 0
    if (event.key === 'Backspace' && caretCollapsed && !event.altKey && !event.shiftKey) {
      const deletion =
        event.ctrlKey || event.metaKey
          ? wordBackspaceDeletion(draft.text, projection.tokens, keyCaret)
          : isPlainKey
            ? backspaceDeletion(projection.tokens, keyCaret)
            : null
      if (deletion && textarea) {
        event.preventDefault()
        deleteTextareaRange(textarea, deletion.start, deletion.end)
        return
      }
    }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && isPlainKey && caretCollapsed) {
      const jump = arrowTokenJump(
        projection.tokens,
        keyCaret,
        event.key === 'ArrowLeft' ? 'left' : 'right'
      )
      if (jump !== null && textarea) {
        event.preventDefault()
        textarea.setSelectionRange(jump, jump)
        return
      }
    }
    const modifiedEnter =
      event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
    if (showFollowUps && modifiedEnter && (followUp === 'queue' ? onQueue : onSteer)) {
      event.preventDefault()
      submitFollowUp(followUp)
      return
    }
    // Never send an incomplete command or skill from the completion menu.
    if (
      (sendKey === 'enter'
        ? event.key === 'Enter' && isPlainKey
        : modifiedEnter && (!showCompletions || exactCommand)) &&
      (mode === 'send' || contextDuringReply) &&
      !draft.isSending &&
      canSubmitDraft
    ) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <form
      className="chat-composer shrink-0 px-4 pb-5 pt-3 sm:px-6"
      onKeyDownCapture={(event) => {
        // Native buttons also activate on Enter. Apply the same plain-Enter
        // contract to footer controls and their portalled menus.
        if (
          event.key === 'Enter' &&
          event.target !== textareaRef.current &&
          (event.shiftKey ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.nativeEvent.isComposing)
        ) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <div className="mx-auto w-full max-w-(--chat-column-max-width,48rem)">
        <ComposerApprovalContext.Provider value={setHasActiveApproval}>
          {approval}
        </ComposerApprovalContext.Provider>
        {canAddProject ? (
          // The workspace control lives above the input surface as its own
          // row; existing conversations keep theirs in the conversation header.
          <div className="mb-2 flex min-w-0 items-center gap-2">
            <ProjectSelector
              appearance="pill"
              canAddProject={canAddProject}
              disabled={configurationDisabled}
              onAddProject={onAddProject}
              onProjectSelected={onProjectSelected}
              onProjectsRefresh={onProjectsRefresh}
              projectId={projectId}
              projectLabel={projectLabel}
              projectPath={projectPath}
              projects={projects}
            />
            {hasSkills && !draft.text && (
              <Button
                className="h-7 gap-1.5 rounded-full px-2.5 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={configurationDisabled}
                ink={false}
                onClick={() => {
                  textareaRef.current?.focus()
                  insertTextareaText('$')
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                <span aria-hidden="true">$</span>
                Skills
              </Button>
            )}
          </div>
        ) : null}
        <Paper
          ref={surfaceRef}
          stock="paper"
          shadow="paper"
          ink={true}
          radius={20}
          seed="chat-composer"
          data-input-focused={isFocused ? 'true' : undefined}
          className="chat-composer__surface relative flex w-full flex-col gap-2 rounded-(--radius-composer) bg-chat-composer p-3 before:hidden sm:p-3.5"
          onClick={(event) => {
            const target = event.target
            if (
              target instanceof Element &&
              !target.closest(interactiveTargetSelector) &&
              !window.getSelection()?.toString()
            )
              textareaRef.current?.focus()
          }}
        >
          <ComposerCompletionPopover
            open={showCompletions}
            anchorRef={surfaceRef}
            menuRef={skillsMenuRef}
            textareaRef={textareaRef}
            menuId={skillMenuId}
            side={canAddProject ? 'bottom' : 'top'}
            projectId={projectId}
            draftText={draft.text}
            status={skills.status}
            queryMode={skills.queryMode}
            error={skills.error}
            diagnostics={skills.diagnostics}
            matches={skills.matches}
            selectedIndex={skills.selectedIndex}
            onDismiss={skills.dismiss}
            onRetry={skills.retry}
            onSelectIndex={skills.selectIndex}
            onSelectItem={selectCompletion}
          />
          <ComposerAttachmentList
            disabled={configurationDisabled}
            documents={draft.documents}
            onDocumentsChange={draftActions.setDocuments}
          />
          {projection.canRepairPaste ? (
            <Alert
              variant="warning"
              ink={false}
              className="flex items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-xs"
            >
              <span aria-hidden="true" className="flex shrink-0 items-center text-warning">
                <TriangleAlertIcon className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 leading-snug text-card-foreground">
                {projection.pasteIssue}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                ink={false}
                className="shrink-0"
                onClick={() => draftActions.repair(textareaRef.current)}
              >
                Restore pasted text
              </Button>
            </Alert>
          ) : null}
          <div className="relative">
            <ComposerTokenHighlight
              draft={draft.text}
              hidden={isComposing}
              tokens={projection.tokens}
              textarea={textarea}
            />
            {/* The hint is a static overlay instead of the native placeholder:
            Chromium lets a double-click on an empty textarea select the
            placeholder text. It sits inert and unselectable, mirroring the
            native placeholder's visibility (empty draft only). */}
            {capabilityHint && !draft.text ? (
              <span
                aria-hidden="true"
                id={capabilityHintId}
                className="pointer-events-none absolute top-0 right-0 left-0 z-0 truncate px-2 py-2 text-[length:var(--chat-reply-size,0.9375rem)] leading-6 text-text-tertiary/85 select-none"
              >
                {capabilityHint}
              </span>
            ) : null}
            <Textarea
              ink={false}
              className="chat-composer__input field-sizing-fixed relative min-h-10 max-h-[min(30vh,20rem)] resize-none border-0 px-2 py-2 text-[length:var(--chat-reply-size,0.9375rem)] leading-6 shadow-none focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent"
              ref={attachTextarea}
              aria-label="Message"
              // The visual hint is aria-hidden, so screen readers reach the
              // same text through description instead (the native placeholder
              // it replaces was announced).
              aria-describedby={capabilityHint && !draft.text ? capabilityHintId : undefined}
              data-composing={isComposing ? 'true' : undefined}
              aria-controls={showCompletions ? skillMenuId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={
                showCompletions && skills.matches.length
                  ? `${skillMenuId}-${skills.selectedIndex}`
                  : undefined
              }
              disabled={isDisabled}
              onBlur={(event) => {
                setIsFocused(false)
                // Leaving the composer dismisses the menu, including focus
                // moving to footer controls whose own popovers must not stack
                // on top of it. Focus staying inside this menu (for example
                // Retry skills) keeps it interactive.
                const nextTarget = event.relatedTarget
                if (!(nextTarget instanceof Node && skillsMenuRef.current?.contains(nextTarget)))
                  skills.dismiss()
              }}
              onChange={(event) => {
                skills.resetDismissal()
                const text = event.target.value
                setSelection({
                  key: draftKey,
                  caret: event.target.selectionStart ?? text.length
                })
                // Observation keeps native undo/redo with the browser; the
                // editor re-locates, retires, or flags tokens from this event.
                draftActions.observe(text)
              }}
              onCompositionStart={() => {
                compositionRef.current = true
                setIsComposing(true)
              }}
              onCompositionEnd={() => {
                compositionRef.current = false
                setIsComposing(false)
              }}
              onSelect={(event) => {
                setSelection({
                  key: draftKey,
                  caret: event.currentTarget.selectionStart ?? event.currentTarget.value.length
                })
              }}
              onFocus={() => setIsFocused(true)}
              onKeyDown={handleKeyDown}
              onCopy={draftActions.copy}
              onCut={draftActions.cut}
              onPaste={draftActions.paste}
              value={draft.text}
            />
          </div>
          {draft.waiting?.length ? (
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              Another unsent draft is available.
              <Button
                disabled={draft.isSending}
                type="button"
                size="xs"
                variant="outline"
                onClick={draftActions.switchDraft}
              >
                Switch drafts
              </Button>
            </div>
          ) : null}
          {activeError ? (
            <Alert
              variant="destructive"
              ink={false}
              className="flex items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-xs"
            >
              <span aria-hidden="true" className="flex shrink-0 items-center">
                <CircleAlertIcon className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 leading-snug">{activeError}</span>
            </Alert>
          ) : null}
          <ComposerTooltipGroup>
            <div
              className="chat-composer-footer flex min-w-0 flex-nowrap items-center gap-1.5"
              onFocusCapture={skills.dismiss}
              onPointerDownCapture={skills.dismiss}
            >
              <ComposerAttachments
                key={draftKey}
                disabled={configurationDisabled}
                documents={draft.documents}
                onDocumentsChange={draftActions.setDocuments}
                onErrorChange={handleAttachmentError}
              />
              <div className="chat-composer-footer__generation flex min-w-0 items-center gap-1.5">
                <ChatModelSelector
                  disabled={configurationDisabled}
                  library={library}
                  onSelect={selectModel}
                  selectedModelId={currentModelId}
                />
                {reasoningCapabilities ? (
                  <ThinkingSelector
                    disabled={configurationDisabled}
                    onValueChange={onThinkingEffortChange}
                    reasoningCapabilities={reasoningCapabilities}
                    value={thinkingEffort}
                  />
                ) : null}
              </div>
              {onPermissionModeChange && projectPath && (
                <ComposerPermissionSelector
                  disabled={configurationDisabled}
                  mode={permissionMode}
                  onChange={onPermissionModeChange}
                />
              )}
              <ComposerActionGroup
                mode={isSelecting && mode === 'send' ? 'disabled' : mode}
                isSending={draft.isSending}
                isComposing={isComposing}
                canSubmitDraft={canSubmitDraft}
                hasActiveApproval={effectiveHasActiveApproval}
                hasSelectedModel={hasSelectedModel}
                localCommand={projection.localCommand}
                showFollowUps={showFollowUps}
                canQueue={Boolean(onQueue)}
                canSteer={Boolean(onSteer)}
                followUpDisabledReason={followUpDisabledReason}
                onQueue={() => submitFollowUp('queue')}
                onSteer={() => submitFollowUp('steer')}
                onStop={onStop}
              />
            </div>
          </ComposerTooltipGroup>
          {draft.isSending ? (
            <span role="status" className="sr-only">
              Sending message
            </span>
          ) : null}
        </Paper>
      </div>
      {pendingPrompt ? (
        <PromptInputs
          prompt={pendingPrompt.item.prompt}
          workspace={projectLabel}
          file={draft.documents[0]?.name}
          onClose={() => setPendingPrompt(null)}
          insert={(expanded) => applyCompletionToTextarea(pendingPrompt.item, expanded)}
        />
      ) : null}
    </form>
  )
}

export { ChatComposer, type ChatComposerMode }
