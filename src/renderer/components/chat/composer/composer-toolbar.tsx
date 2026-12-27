import type {
  ApprovalMode,
  ChatDocumentPart,
  ModelReasoningCapabilities,
  SandboxMode,
  SessionExecutionModes,
  ThinkingSelection
} from '@mico/protocol'
import { Alert, Button } from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { CircleAlertIcon, TriangleAlertIcon } from 'lucide-react'
import * as React from 'react'
import type { ProviderCatalog } from '../../providers/provider-library-model'
import { ChatModelSelector } from './chat-model-selector'
import { ComposerActionGroup } from './composer-action-group'
import { ComposerAttachments } from './composer-attachments'
import type { LocalCommandDraft } from './composer-commands'
import { ComposerPermissionSelector } from './composer-permission-selector'
import { ComposerTooltipGroup } from './composer-tooltip-context'
import { ProjectSelector } from './project-selector'
import { ThinkingSelector } from './thinking-selector'

type ComposerProjectBarProps = {
  canAddProject: boolean
  configurationDisabled: boolean
  hasSkills: boolean
  hasDraftText: boolean
  projectId?: string | null
  projectLabel?: string | null
  projectPath?: string | null
  projects: WorkspaceProject[]
  onAddProject?: () => Promise<void>
  onProjectSelected?: (project: WorkspaceProject) => void
  onProjectsRefresh?: () => Promise<void>
  onInsertTrigger: (trigger: '/' | '$') => void
}

const ComposerProjectBar = React.memo(function ComposerProjectBar({
  canAddProject,
  configurationDisabled,
  hasSkills,
  hasDraftText,
  projectId,
  projectLabel,
  projectPath,
  projects,
  onAddProject,
  onProjectSelected,
  onProjectsRefresh,
  onInsertTrigger
}: ComposerProjectBarProps): React.JSX.Element | null {
  if (!canAddProject) return null

  return (
    // The workspace control lives above the input surface on a fixed-height
    // single row so typing the first character never shifts composer geometry.
    <div className="mb-2 flex h-7 min-w-0 flex-nowrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-1 items-center gap-1 text-xs text-text-secondary">
        {projectLabel && <span className="shrink-0">Working in</span>}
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
      </div>
      <div
        aria-hidden={hasDraftText || undefined}
        className={`flex shrink-0 items-center transition-opacity duration-150 ease-ui-out motion-reduce:transition-none ${
          hasDraftText ? 'pointer-events-none opacity-0' : 'opacity-100'
        }`}
      >
        {(['/', '$'] as const).map((trigger) =>
          trigger === '$' && !hasSkills ? null : (
            <Button
              key={trigger}
              className="h-7 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={configurationDisabled}
              ink={false}
              onClick={() => onInsertTrigger(trigger)}
              size="sm"
              tabIndex={hasDraftText ? -1 : undefined}
              type="button"
              variant="ghost"
            >
              <span aria-hidden="true" className="font-mono text-text-tertiary">
                {trigger}
              </span>
              {trigger === '/' ? 'Commands' : 'Skills'}
            </Button>
          )
        )}
      </div>
    </div>
  )
})

const ComposerPasteRepairAlert = React.memo(function ComposerPasteRepairAlert({
  issue,
  onRepair
}: {
  issue?: string | null
  onRepair: () => void
}): React.JSX.Element {
  return (
    <Alert
      className="flex items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-xs"
      ink={false}
      variant="warning"
    >
      <span aria-hidden="true" className="flex shrink-0 items-center text-warning">
        <TriangleAlertIcon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 leading-snug text-card-foreground">{issue}</span>
      <Button
        className="shrink-0"
        ink={false}
        size="xs"
        type="button"
        variant="outline"
        onClick={onRepair}
      >
        Restore pasted text
      </Button>
    </Alert>
  )
})

const ComposerDraftAlerts = React.memo(function ComposerDraftAlerts({
  hasWaitingDraft,
  isSending,
  activeError,
  onSwitchDraft
}: {
  hasWaitingDraft: boolean
  isSending: boolean
  activeError: string | null
  onSwitchDraft: () => void
}): React.JSX.Element | null {
  if (!hasWaitingDraft && !activeError) return null
  return (
    <>
      {hasWaitingDraft ? (
        <div role="status" className="flex items-center gap-2 px-2 text-xs text-text-secondary">
          Another unsent draft is available.
          <Button
            disabled={isSending}
            ink={false}
            size="xs"
            type="button"
            variant="outline"
            onClick={onSwitchDraft}
          >
            Switch drafts
          </Button>
        </div>
      ) : null}
      {activeError ? (
        <Alert
          className="flex items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-xs"
          ink={false}
          variant="destructive"
        >
          <span aria-hidden="true" className="flex shrink-0 items-center">
            <CircleAlertIcon className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1 leading-snug">{activeError}</span>
        </Alert>
      ) : null}
    </>
  )
})

type ComposerFooterToolbarProps = {
  draftKey: string
  mode: 'disabled' | 'send' | 'stop'
  isSelecting: boolean
  isSending: boolean
  isComposing: boolean
  configurationDisabled: boolean
  documents: ChatDocumentPart[]
  library: ProviderCatalog | null
  currentModelId?: string | null
  hasSelectedModel: boolean
  reasoningCapabilities: ModelReasoningCapabilities | null
  thinkingEffort: ThinkingSelection
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
  projectPath?: string | null
  projectUnavailable: boolean
  canSubmitDraft: boolean
  effectiveHasActiveApproval: boolean
  localCommand?: LocalCommandDraft['token']
  showFollowUps: boolean
  canQueue: boolean
  canSteer: boolean
  followUpDisabledReason?: string
  onDismissSkills: () => void
  onDocumentsChange: (documents: ChatDocumentPart[]) => void
  onAttachmentErrorChange: (error: string | null) => void
  onSelectModel: (modelId: string) => Promise<void>
  onConfigureProvider?: () => void
  onThinkingEffortChange: (selection: ThinkingSelection) => void
  onExecutionModesChange?: (patch: Partial<SessionExecutionModes>) => void
  onQueue: () => void
  onSteer: () => void
  onStop: () => void
}

const ComposerFooterToolbar = React.memo(function ComposerFooterToolbar({
  draftKey,
  mode,
  isSelecting,
  isSending,
  isComposing,
  configurationDisabled,
  documents,
  library,
  currentModelId,
  hasSelectedModel,
  reasoningCapabilities,
  thinkingEffort,
  sandboxMode,
  approvalMode,
  projectPath,
  projectUnavailable,
  canSubmitDraft,
  effectiveHasActiveApproval,
  localCommand,
  showFollowUps,
  canQueue,
  canSteer,
  followUpDisabledReason,
  onDismissSkills,
  onDocumentsChange,
  onAttachmentErrorChange,
  onSelectModel,
  onConfigureProvider,
  onThinkingEffortChange,
  onExecutionModesChange,
  onQueue,
  onSteer,
  onStop
}: ComposerFooterToolbarProps): React.JSX.Element {
  return (
    <ComposerTooltipGroup>
      <div
        className="chat-composer-footer flex min-w-0 flex-nowrap items-center gap-1.5"
        onFocusCapture={onDismissSkills}
        onPointerDownCapture={onDismissSkills}
      >
        <ComposerAttachments
          key={draftKey}
          disabled={configurationDisabled}
          documents={documents}
          onDocumentsChange={onDocumentsChange}
          onErrorChange={onAttachmentErrorChange}
        />
        <div className="chat-composer-footer__generation flex min-w-0 items-center gap-1.5">
          <ChatModelSelector
            disabled={configurationDisabled}
            library={library}
            onConfigureProvider={onConfigureProvider}
            onSelect={onSelectModel}
            selectedModelId={currentModelId ?? null}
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
        {onExecutionModesChange && projectPath && (
          <ComposerPermissionSelector
            approvalMode={approvalMode}
            disabled={configurationDisabled}
            onChange={onExecutionModesChange}
            sandboxMode={sandboxMode}
          />
        )}
        <ComposerActionGroup
          canQueue={canQueue}
          canSteer={canSteer}
          canSubmitDraft={canSubmitDraft}
          followUpDisabledReason={followUpDisabledReason}
          hasActiveApproval={effectiveHasActiveApproval}
          hasSelectedModel={hasSelectedModel}
          isComposing={isComposing}
          isSending={isSending}
          localCommand={localCommand}
          mode={isSelecting && mode === 'send' ? 'disabled' : mode}
          projectUnavailable={projectUnavailable}
          showFollowUps={showFollowUps}
          onQueue={onQueue}
          onSteer={onSteer}
          onStop={onStop}
        />
      </div>
    </ComposerTooltipGroup>
  )
})

export { ComposerDraftAlerts, ComposerFooterToolbar, ComposerPasteRepairAlert, ComposerProjectBar }
