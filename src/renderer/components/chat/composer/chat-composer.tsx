import {
  type ApprovalMode,
  type ChatDocumentPart,
  type ChatSkillInvocationPart,
  MAX_STEERING_LENGTH,
  type ModelReasoningCapabilities,
  type SandboxMode,
  type SessionExecutionModes,
  type ThinkingSelection
} from '@mico/protocol'
import { Alert, Button } from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { CircleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import { useSessionResearch } from '../conversation/session-research'
import { ComposerApprovalContext } from './composer-approval-context'
import { ComposerAttachmentList } from './composer-attachments'
import { readLocalCommand } from './composer-commands'
import { ComposerCompletionPopover } from './composer-completion-popover'
import { insertTextareaText } from './composer-edit-commands'
import { ComposerInputField } from './composer-input-field'
import { handleComposerKeyDown } from './composer-keydown'
import { ComposerSurface } from './composer-surface'
import {
  ComposerDraftAlerts,
  ComposerFooterToolbar,
  ComposerPasteRepairAlert,
  ComposerProjectBar
} from './composer-toolbar'
import { projectComposerDraft } from './draft/composer-draft-model'
import { composerDraftKey, useChatComposerDraft } from './draft/composer-drafts'
import { PromptInputs } from './prompt-inputs'
import { promptVariables } from './prompt-template'
import { useComposerModelSelection } from './use-composer-model-selection'
import { type ComposerMenuItem, useComposerSkills } from './use-composer-skills'
import { useComposerTextarea } from './use-composer-textarea'

type ChatComposerMode = 'disabled' | 'send' | 'stop'
type FollowUpAction = (text: string, onRecovered?: () => void) => Promise<boolean>

type ChatComposerProps = {
  approval?: React.ReactNode
  hasActiveApproval?: boolean
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  onExecutionModesChange?: (patch: Partial<SessionExecutionModes>) => void
  canAddProject?: boolean
  focusKey: number
  mode: ChatComposerMode
  stopState?: 'stopping' | 'failed'
  onConfigureProvider?: () => void
  onModelSelected: () => Promise<void>
  onAddProject?: () => Promise<void>
  onProjectSelected?: (project: WorkspaceProject) => void
  onProjectsRefresh?: () => Promise<void>
  projectId?: string | null
  projectLabel?: string | null
  projectPath?: string | null
  projectUnavailable?: boolean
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

/**
 * True only when the draft can match a leading `/` command or `$` skill trigger
 * in `useComposerSkills`, so caret movements in ordinary text do not commit
 * React state or re-render the composer.
 */
function canMatchCompletionTrigger(text: string): boolean {
  if (!text) return false
  if (text.charCodeAt(0) === 36) return true
  const trimmed = text.trimStart()
  return trimmed.startsWith('/') && !trimmed.startsWith('/skill:')
}

const ChatComposer = React.memo(function ChatComposer({
  approval,
  hasActiveApproval: externalHasActiveApproval,
  sandboxMode = 'workspace-write',
  approvalMode = 'ask',
  onExecutionModesChange,
  canAddProject = false,
  focusKey,
  mode: responseMode,
  stopState,
  onConfigureProvider,
  onModelSelected,
  onAddProject,
  onProjectSelected,
  onProjectsRefresh,
  projectId,
  projectLabel,
  projectPath,
  projectUnavailable = false,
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
  const research = useSessionResearch(draftConversationId)
  const mode = research ? 'disabled' : responseMode
  const { currentModelId, hasSelectedModel, isSelecting, library, selectionError, selectModel } =
    useComposerModelSelection({
      draftKey,
      onModelSelected,
      selectedModelEntryId,
      selectSessionModel
    })
  const [draft, draftActions] = useChatComposerDraft(draftKey)
  // The caret position at the latest edit; the menu opens only while the user
  // is still editing the leading token. Keep the latest caret in a ref and only
  // commit to React state when the text can match a completion trigger.
  const [selection, setSelection] = React.useState({ key: draftKey, caret: draft.text.length })
  const caretRef = React.useRef({ key: draftKey, caret: draft.text.length })
  const caret = selection.key === draftKey ? selection.caret : draft.text.length
  const handleSelectionCaretChange = React.useCallback(
    (nextCaret: number, text?: string): void => {
      caretRef.current = { key: draftKey, caret: nextCaret }
      if (text !== undefined && !canMatchCompletionTrigger(text)) return
      setSelection((prev) =>
        prev.key === draftKey && prev.caret === nextCaret
          ? prev
          : { key: draftKey, caret: nextCaret }
      )
    },
    [draftKey]
  )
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
    Boolean(projection.localCommand) ||
    (!projectUnavailable && hasSelectedModel && projection.hasContent)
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
  const followUpFocus = React.useRef<string | null>(null)
  const { textareaRef, textarea, attachTextarea } = useComposerTextarea({
    draftKey,
    draftText: draft.text,
    isSending: draft.isSending,
    mode,
    focusKey,
    followUpFocusRef: followUpFocus
  })
  const followUp = useReadingPreference('followUp')
  const sendKey = useReadingPreference('sendKey')
  const compositionRef = React.useRef(false)
  // IME composition hides the highlight mirror so the native glyphs and
  // underline stay visible; the keydown guard keeps awaiting confirmation.
  const [isComposing, setIsComposing] = React.useState(false)

  const isDisabled = (mode === 'disabled' && !stopState && !research) || draft.isSending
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
      : canAddProject
        ? 'Ask a question or describe a task.'
        : hasSkills
          ? 'Use / for commands, $ for skills.'
          : 'Use / for commands.'

  const submit = (): void => {
    void draftActions.submit({
      canSend:
        mode === 'send' &&
        !isSelecting &&
        (!projectUnavailable || Boolean(projection.localCommand)),
      hasSelectedModel,
      onSend,
      onCompact,
      onContext: mode === 'disabled' ? undefined : onContext,
      resolveInvocation: skills.resolveInvocation
    })
  }

  const submitFollowUp = (intent: 'queue' | 'steer'): void => {
    const deliver = intent === 'queue' ? onQueue : onSteer
    if (!showFollowUps || !deliver || isComposing || followUpDisabledReason || draft.isSending)
      return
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

  const submitFollowUpRef = React.useRef(submitFollowUp)
  React.useLayoutEffect(() => {
    submitFollowUpRef.current = submitFollowUp
  })

  const handleQueue = React.useCallback((): void => {
    submitFollowUpRef.current('queue')
  }, [])

  const handleSteer = React.useCallback((): void => {
    submitFollowUpRef.current('steer')
  }, [])

  const [pendingPrompt, setPendingPrompt] = React.useState<{
    item: ComposerMenuItem & {
      kind: 'command'
      prompt: NonNullable<Extract<ComposerMenuItem, { kind: 'command' }>['prompt']>
    }
  } | null>(null)

  const applyCompletionToTextarea = (item: ComposerMenuItem, expanded?: string): void => {
    const node = textareaRef.current
    if (!node) return
    // A single browser edit transaction — not a setState write — keeps the
    // input event flow and native undo/redo identical to typing.
    const completion = skills.applyCompletion(item, expanded)
    node.focus()
    node.setSelectionRange(completion.replacedStart, completion.replacedEnd)
    insertTextareaText(completion.text)
    node.setSelectionRange(completion.caret, completion.caret)
  }

  const selectCompletion = (item: ComposerMenuItem): void => {
    if (item.kind === 'command' && item.prompt && promptVariables(item.prompt.content).length > 0) {
      setPendingPrompt({ item: { ...item, prompt: item.prompt } })
      return
    }
    applyCompletionToTextarea(item)
  }

  const selectCompletionRef = React.useRef(selectCompletion)
  React.useLayoutEffect(() => {
    selectCompletionRef.current = selectCompletion
  })

  const handleSelectCompletion = React.useCallback((item: ComposerMenuItem): void => {
    selectCompletionRef.current(item)
  }, [])

  const handleInsertTrigger = React.useCallback(
    (trigger: '/' | '$'): void => {
      textareaRef.current?.focus()
      insertTextareaText(trigger)
    },
    [textareaRef]
  )

  const handleRepairPaste = React.useCallback((): void => {
    draftActions.repair(textareaRef.current)
  }, [draftActions, textareaRef])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const liveCaret =
      textareaRef.current?.selectionStart ??
      (caretRef.current.key === draftKey ? caretRef.current.caret : caret)
    handleComposerKeyDown(event, {
      isComposing: compositionRef.current,
      textarea: textareaRef.current,
      draftText: draft.text,
      isSending: draft.isSending,
      caret: liveCaret,
      mode,
      sendKey,
      followUp,
      canSubmitDraft,
      contextDuringReply,
      showFollowUps,
      canQueue: Boolean(onQueue),
      canSteer: Boolean(onSteer),
      showCompletions,
      matches: skills.matches,
      selectedIndex: skills.selectedIndex,
      tokens: projection.tokens,
      onDismissCompletions: skills.dismiss,
      onMoveSelection: skills.moveSelection,
      onSelectIndex: skills.selectIndex,
      onSelectCompletion: selectCompletion,
      onSubmit: submit,
      onSubmitFollowUp: submitFollowUp
    })
  }

  return (
    <form
      className="chat-composer shrink-0 px-4 pb-5 pt-3 sm:px-6"
      onKeyDownCapture={(event) => {
        // Native buttons also activate on Enter. Apply the same plain-Enter
        // contract to footer controls and their portalled menus.
        if (
          event.key === 'Enter' &&
          !(event.target instanceof HTMLTextAreaElement) &&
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
      <div className="mx-auto w-full max-w-[min(var(--chat-column-max-width,48rem),64rem)]">
        <ComposerApprovalContext.Provider value={setHasActiveApproval}>
          {approval}
        </ComposerApprovalContext.Provider>
        <ComposerProjectBar
          canAddProject={canAddProject}
          configurationDisabled={configurationDisabled}
          hasDraftText={Boolean(draft.text)}
          hasSkills={hasSkills}
          onAddProject={onAddProject}
          onInsertTrigger={handleInsertTrigger}
          onProjectSelected={onProjectSelected}
          onProjectsRefresh={onProjectsRefresh}
          projectId={projectId}
          projectLabel={projectLabel}
          projectPath={projectPath}
          projects={projects}
        />
        {projectUnavailable && (
          <Alert className="mb-2 block border-0 px-3 py-2 text-xs" ink={false} variant="warning">
            This workspace is unavailable. Choose another workspace or restore the folder and reopen
            the menu.
          </Alert>
        )}
        <ComposerSurface ref={surfaceRef} focused={isFocused} textareaRef={textareaRef}>
          <ComposerCompletionPopover
            open={showCompletions}
            anchorRef={surfaceRef}
            menuRef={skillsMenuRef}
            textareaRef={textareaRef}
            menuId={skillMenuId}
            side={canAddProject ? 'bottom' : 'top'}
            projectId={projectId}
            draftText={showCompletions ? draft.text : ''}
            status={skills.status}
            queryMode={skills.queryMode}
            error={skills.error}
            diagnostics={skills.diagnostics}
            matches={skills.matches}
            selectedIndex={skills.selectedIndex}
            onDismiss={skills.dismiss}
            onRetry={skills.retry}
            onSelectIndex={skills.selectIndex}
            onSelectItem={handleSelectCompletion}
          />
          <ComposerAttachmentList
            disabled={configurationDisabled}
            documents={draft.documents}
            onDocumentsChange={draftActions.setDocuments}
          />
          {projection.canRepairPaste ? (
            <ComposerPasteRepairAlert issue={projection.pasteIssue} onRepair={handleRepairPaste} />
          ) : null}
          <ComposerInputField
            attachTextarea={attachTextarea}
            capabilityHint={capabilityHint}
            capabilityHintId={capabilityHintId}
            compositionRef={compositionRef}
            draftKey={draftKey}
            draftText={draft.text}
            isComposing={isComposing}
            isDisabled={isDisabled}
            matchesLength={skills.matches.length}
            selectedIndex={skills.selectedIndex}
            showCompletions={showCompletions}
            skillMenuId={skillMenuId}
            skillsMenuRef={skillsMenuRef}
            textarea={textarea}
            tokens={projection.tokens}
            onComposingChange={setIsComposing}
            onCopy={draftActions.copy}
            onCut={draftActions.cut}
            onDismissSkills={skills.dismiss}
            onFocusedChange={setIsFocused}
            onKeyDown={handleKeyDown}
            onObserveDraft={draftActions.observe}
            onPaste={draftActions.paste}
            onResetSkillDismissal={skills.resetDismissal}
            onSelectionCaretChange={handleSelectionCaretChange}
          />
          <ComposerDraftAlerts
            activeError={activeError}
            hasWaitingDraft={Boolean(draft.waiting?.length)}
            isSending={draft.isSending}
            onSwitchDraft={draftActions.switchDraft}
          />
          {research && (
            <p role="status" className="px-2 text-xs text-text-secondary">
              Research in progress. Open Session controls to stop it.
            </p>
          )}
          {stopState === 'stopping' && (
            <p role="status" className="px-2 text-xs text-text-secondary">
              Stopping response… You can keep typing.
            </p>
          )}
          {stopState === 'failed' && (
            <Alert
              className="flex items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-xs"
              ink={false}
              variant="destructive"
            >
              <span aria-hidden="true" className="flex shrink-0 items-center">
                <CircleAlertIcon className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 leading-snug">
                Could not confirm that the response stopped.
              </span>
              <Button
                className="shrink-0"
                type="button"
                size="xs"
                variant="outline"
                ink={false}
                onClick={onStop}
              >
                Retry stop
              </Button>
            </Alert>
          )}
          <ComposerFooterToolbar
            canQueue={Boolean(onQueue)}
            canSteer={Boolean(onSteer)}
            canSubmitDraft={canSubmitDraft}
            configurationDisabled={configurationDisabled}
            currentModelId={currentModelId}
            documents={draft.documents}
            draftKey={draftKey}
            effectiveHasActiveApproval={effectiveHasActiveApproval}
            followUpDisabledReason={followUpDisabledReason}
            hasSelectedModel={hasSelectedModel}
            isComposing={isComposing}
            isSelecting={isSelecting}
            isSending={draft.isSending}
            library={library}
            localCommand={projection.localCommand}
            mode={mode}
            onConfigureProvider={onConfigureProvider}
            onAttachmentErrorChange={handleAttachmentError}
            onDismissSkills={skills.dismiss}
            onDocumentsChange={draftActions.setDocuments}
            onExecutionModesChange={onExecutionModesChange}
            onQueue={handleQueue}
            onSelectModel={selectModel}
            onSteer={handleSteer}
            onStop={onStop}
            onThinkingEffortChange={onThinkingEffortChange}
            approvalMode={approvalMode}
            sandboxMode={sandboxMode}
            projectPath={projectPath}
            projectUnavailable={projectUnavailable}
            reasoningCapabilities={reasoningCapabilities}
            showFollowUps={showFollowUps}
            thinkingEffort={thinkingEffort}
          />
          {draft.isSending ? (
            <span role="status" className="sr-only">
              Sending message
            </span>
          ) : null}
        </ComposerSurface>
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
})

export { ChatComposer, type ChatComposerMode }
