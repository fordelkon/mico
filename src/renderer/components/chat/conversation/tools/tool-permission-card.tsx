import type {
  ApprovalGrantRequest,
  ApprovalGrantScope,
  PermissionResponse,
  ToolPermissionData
} from '@mico/protocol'
import { Alert, Badge, Button, Paper, Textarea } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import {
  ACCESS_LABELS,
  approvalModeLabel,
  NETWORK_LABELS,
  sandboxLabel
} from '@renderer/lib/permission-modes'
import type { ChatAPI } from '@shared/ipc/contracts'
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  PlugIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon
} from 'lucide-react'
import * as React from 'react'

import { editPreview } from './edit-preview'
import { decodeJsonObject } from './json-decode'
import { getToolCodeLanguage } from './tool-code-preview'
import { ToolPermissionActions } from './tool-permission-actions'
import { ToolPermissionDetails, ToolPermissionStatus } from './tool-permission-preview'
import { parseToolTraceInput } from './tool-trace-input'

type ToolPermissionOriginContext = {
  workerLabel: string
  role: string
  onJumpToWorker?: () => void
}

const approvalQuestions = new Map([
  ['Bash', 'Run this command?'],
  ['Read', 'Read this file?'],
  ['Write', 'Write this file?'],
  ['Edit', 'Apply these edits?'],
  ['RememberMemory', 'Save this memory?'],
  ['ForgetMemory', 'Delete this memory?'],
  ['SpawnAgent', 'Delegate this task?'],
  ['SendAgent', 'Send this task to the agent?'],
  ['SaveSkill', 'Save this skill?']
])

function persistentGrantActionLabel(scope: ApprovalGrantScope): string {
  switch (scope) {
    case 'workspace':
      return 'Allow in workspace'
    case 'global':
      return 'Always allow'
    case 'turn':
      return 'Allow in turn'
    case 'session':
      return 'Allow in session'
  }
}

function isShortcutBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return true
  }
  return Boolean(
    target.closest(
      '[contenteditable="true"], .xterm, .workspace-terminal-pane, [role="textbox"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
    )
  )
}

function isInteractiveActionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.closest(
      'button, a, summary, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="option"]'
    )
  )
}

const ToolPermissionCard = React.memo(function ToolPermissionCard({
  permission,
  pendingPosition,
  nextPreview,
  isActive,
  originContext,
  enableGlobalShortcuts = true,
  onRespond
}: {
  permission: ToolPermissionData
  pendingPosition?: string
  nextPreview?: string
  isActive: boolean
  originContext?: ToolPermissionOriginContext
  enableGlobalShortcuts?: boolean
  onRespond: ChatAPI['respondToPermission']
}): React.JSX.Element {
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [editingApprovalId, setEditingApprovalId] = React.useState<string | null>(null)
  const [draftText, setDraftText] = React.useState('')
  const [editError, setEditError] = React.useState<string | null>(null)
  const [feedback, setFeedback] = React.useState('')
  const [detailsOverflowing, setDetailsOverflowing] = React.useState(false)
  const card = React.useRef<HTMLElement>(null)
  const detailsRef = React.useRef<HTMLDivElement>(null)

  const pending = isActive && permission.state === 'pending'
  const editing = editingApprovalId === permission.approvalId
  const isDangerous = permission.intent === 'dangerous'
  const suggestedGrant = !isDangerous ? permission.suggestedGrant : undefined
  const suggestedRule =
    !isDangerous && !suggestedGrant ? permission.suggestedSessionRule : undefined
  const workerRule = permission.sourceSubagent && suggestedRule
  const persistentBannerLabel = workerRule
    ? `${workerRule.label} for this worker run only.`
    : (suggestedGrant?.label ?? suggestedRule?.label)
  const persistentAllowLabel = suggestedGrant
    ? persistentGrantActionLabel(suggestedGrant.scope)
    : workerRule
      ? 'Allow for this worker'
      : suggestedRule
        ? 'Allow in session'
        : undefined
  const isBashEdit = permission.toolName === 'Bash'
  const canEditInput = permission.allowEditInput ?? isBashEdit
  const modSymbol = isMacPlatform() ? '⌘' : 'Ctrl+'
  const allowScopeShortcut =
    persistentAllowLabel !== undefined &&
    suggestedGrant?.scope !== 'global' &&
    suggestedGrant?.scope !== 'workspace'
  const containment = isBashEdit ? permission.containment : undefined
  const isolated =
    containment?.active &&
    containment.backend !== 'none' &&
    permission.sandboxMode !== 'full-access'
  const commandScope = containment
    ? [
        permission.sandboxMode && ACCESS_LABELS[permission.sandboxMode],
        isolated && sandboxLabel(containment.backend),
        isolated ? NETWORK_LABELS[containment.networkPolicy] : 'No network isolation'
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined
  const classifierRationale = permission.classifierVerdict?.rationale?.trim() || undefined

  React.useLayoutEffect(() => {
    const node = detailsRef.current
    if (!node || !pending) {
      setDetailsOverflowing(false)
      return
    }
    const measure = (): void => {
      setDetailsOverflowing(
        node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1
      )
    }
    measure()
    const Observer = globalThis.ResizeObserver
    if (!Observer) return
    const observer = new Observer(measure)
    observer.observe(node)
    for (const child of node.children) {
      observer.observe(child)
    }
    return () => observer.disconnect()
  }, [
    classifierRationale,
    commandScope,
    draftText,
    editing,
    pending,
    permission.approvalId,
    permission.reason
  ])

  const submitResponse = React.useCallback(
    async (response: PermissionResponse): Promise<void> => {
      setSubmitting(true)
      setError(null)
      setEditError(null)
      try {
        await onRespond(response)
      } catch (cause) {
        setSubmitting(false)
        setError(
          `Could not answer this tool approval. ${cause instanceof Error ? cause.message : 'Return to the active conversation and try again.'}`
        )
      }
    },
    [onRespond]
  )

  const submitPersistentAllow = React.useCallback((): void => {
    if (suggestedGrant) {
      const grant: ApprovalGrantRequest = {
        scope: suggestedGrant.scope,
        matcherKind: suggestedGrant.matcherKind,
        matcherValue: suggestedGrant.matcherValue
      }
      if (suggestedGrant.schemaDigest !== undefined) {
        grant.schemaDigest = suggestedGrant.schemaDigest
      }
      void submitResponse({
        approvalId: permission.approvalId,
        decision: 'allow_grant',
        grant
      })
      return
    }
    if (suggestedRule) {
      void submitResponse({
        approvalId: permission.approvalId,
        decision: 'allow_session_rule',
        sessionRule: {
          scope: suggestedRule.scope,
          value: suggestedRule.value
        }
      })
    }
  }, [permission.approvalId, submitResponse, suggestedGrant, suggestedRule])

  const input = React.useMemo(() => parseToolTraceInput(permission.input), [permission.input])
  const deny = React.useCallback(() => {
    const reason = feedback.trim()
    const response: PermissionResponse = {
      approvalId: permission.approvalId,
      decision: 'deny'
    }
    if (reason) response.feedback = reason
    void submitResponse(response)
  }, [feedback, permission.approvalId, submitResponse])

  const editPreviews = React.useMemo(
    () =>
      !permission.mcp && permission.toolName === 'Edit' && input?.edits?.length
        ? input.edits.map(editPreview)
        : null,
    [input, permission.mcp, permission.toolName]
  )
  const editLanguage = getToolCodeLanguage(input?.path)

  const beginEdit = React.useCallback((): void => {
    setEditError(null)
    setError(null)
    if (isBashEdit) {
      setDraftText(input?.command ?? '')
    } else {
      setDraftText(JSON.stringify(permission.input, null, 2))
    }
    setEditingApprovalId(permission.approvalId)
  }, [input?.command, isBashEdit, permission.approvalId, permission.input])

  const cancelEdit = React.useCallback((): void => {
    setEditingApprovalId(null)
    setEditError(null)
  }, [])

  const submitModified = React.useCallback((): void => {
    if (isBashEdit) {
      if (!draftText.trim()) {
        setEditError('Command cannot be empty.')
        return
      }
      void submitResponse({
        approvalId: permission.approvalId,
        decision: 'modify_and_allow',
        modifiedInput: { ...permission.input, command: draftText }
      })
      return
    }

    let parsedJson: ReturnType<typeof JSON.parse>
    try {
      parsedJson = JSON.parse(draftText)
    } catch {
      setEditError('Invalid JSON. Enter a valid JSON object for tool arguments.')
      return
    }
    const modifiedInput = decodeJsonObject(parsedJson)
    if (!modifiedInput) {
      setEditError('Modified arguments must be a valid JSON object.')
      return
    }
    void submitResponse({
      approvalId: permission.approvalId,
      decision: 'modify_and_allow',
      modifiedInput
    })
  }, [draftText, isBashEdit, permission.approvalId, permission.input, submitResponse])

  React.useEffect(() => {
    if (!enableGlobalShortcuts || !pending || submitting || editing) return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (isShortcutBlockedTarget(event.target)) return
      if (!['Enter', 'Escape', 'a', 'A', 'e', 'E'].includes(event.key)) return
      // A different approval may be open in the agent inspector. Never let
      // window listener order decide which operation receives the answer.
      if (
        document.querySelectorAll('[data-approval-shortcuts]').length > 1 &&
        !card.current?.contains(document.activeElement)
      )
        return

      const noModifiers = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      const modifiedEnter =
        event.key === 'Enter' &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey

      if (event.key === 'Escape' && noModifiers) {
        event.preventDefault()
        deny()
        return
      }

      if (modifiedEnter) {
        event.preventDefault()
        void submitResponse({ approvalId: permission.approvalId, decision: 'allow' })
        return
      }

      if (
        !isDangerous &&
        event.key === 'Enter' &&
        noModifiers &&
        !isInteractiveActionTarget(event.target)
      ) {
        event.preventDefault()
        void submitResponse({ approvalId: permission.approvalId, decision: 'allow' })
        return
      }

      if (noModifiers && event.key.toLowerCase() === 'a' && allowScopeShortcut) {
        event.preventDefault()
        submitPersistentAllow()
        return
      }

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'e' &&
        canEditInput
      ) {
        event.preventDefault()
        beginEdit()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    beginEdit,
    canEditInput,
    deny,
    editing,
    enableGlobalShortcuts,
    isDangerous,
    pending,
    permission.approvalId,
    submitPersistentAllow,
    submitResponse,
    submitting,
    allowScopeShortcut
  ])

  if (!pending) {
    return <ToolPermissionStatus permission={permission} />
  }

  const pendingHeading = permission.mcp
    ? `Call ${input?.tool ?? permission.toolName}?`
    : (approvalQuestions.get(permission.toolName) ?? `Allow ${permission.toolName}?`)

  const HeaderIcon = permission.mcp
    ? PlugIcon
    : permission.toolName === 'Bash'
      ? TerminalIcon
      : ShieldAlertIcon

  const hasHeaderMeta = Boolean(
    isDangerous || pendingPosition || containment || permission.approvalMode
  )

  return (
    <Paper
      ref={card}
      aria-label={`Approval for ${permission.toolName}`}
      className="relative min-w-0 space-y-2.5 rounded-[14px] p-3.5 text-foreground [--ll-paper:var(--surface-primary)]"
      data-dangerous={isDangerous ? 'true' : undefined}
      data-approval-shortcuts={enableGlobalShortcuts ? 'true' : undefined}
      ink={true}
      radius={14}
      role="group"
      seed={permission.approvalId}
      shadow="slip"
      stock="paper"
    >
      {isDangerous && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-2.5 left-0 w-[3px] rounded-r-full bg-danger-border"
        />
      )}
      {originContext && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex min-w-0 items-center gap-1.5">
            <BotIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
            <span className="truncate font-medium text-text-primary">
              {originContext.workerLabel}
            </span>
            <Badge className="shrink-0" ink={false} size="sm" variant="secondary">
              {originContext.role}
            </Badge>
          </div>
          {originContext.onJumpToWorker && (
            <Button
              className="h-6 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
              ink={false}
              onClick={originContext.onJumpToWorker}
              size="xs"
              type="button"
              variant="ghost"
            >
              <span>View worker</span>
              <ArrowUpRightIcon aria-hidden="true" className="size-3" />
            </Button>
          )}
        </div>
      )}
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <p
            className="flex min-w-0 items-center gap-2 text-sm font-medium leading-snug text-foreground wrap-anywhere"
            role="status"
          >
            <HeaderIcon
              aria-hidden="true"
              className={
                isDangerous
                  ? 'size-4 shrink-0 text-destructive'
                  : 'size-4 shrink-0 text-text-secondary'
              }
            />
            {pendingHeading}
          </p>
          {hasHeaderMeta && (
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-text-secondary">
              {permission.approvalMode && <span>{approvalModeLabel(permission.approvalMode)}</span>}
              {pendingPosition && (
                <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-text-tertiary">
                  <span>{pendingPosition}</span>
                  {nextPreview && (
                    <span className="max-w-28 truncate text-[11px] text-text-tertiary/85">
                      Next: {nextPreview}
                    </span>
                  )}
                </span>
              )}
              {containment &&
                (isolated ? (
                  <span className="shrink-0 text-xs text-text-tertiary">Sandboxed</span>
                ) : (
                  <Badge className="shrink-0 font-medium" ink={false} size="sm" variant="warning">
                    Unsandboxed
                  </Badge>
                ))}
              {isDangerous && (
                <Badge className="shrink-0 font-medium" ink={false} size="sm" variant="destructive">
                  High risk
                </Badge>
              )}
            </div>
          )}
        </div>
      </div>
      <div
        ref={detailsRef}
        aria-label="Approval details"
        className="max-h-[min(18rem,32vh)] space-y-2 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region"
        tabIndex={detailsOverflowing ? 0 : undefined}
      >
        {commandScope && (
          <p className="text-xs font-medium text-text-secondary wrap-anywhere">{commandScope}</p>
        )}
        <p className="text-sm leading-relaxed text-text-secondary wrap-anywhere">
          {permission.reason}
        </p>
        {classifierRationale && classifierRationale !== permission.reason && (
          <p
            className="flex items-start gap-1.5 text-xs leading-relaxed text-text-secondary wrap-anywhere"
            role="note"
          >
            <SparklesIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-brand" />
            <span>
              <strong className="font-medium text-text-primary">
                {permission.classifierVerdict?.decision === 'deny'
                  ? 'Flagged by review'
                  : 'Model review'}
              </strong>
              {' · '}
              {classifierRationale}
            </span>
          </p>
        )}
        <ToolPermissionDetails
          draftText={draftText}
          editLanguage={editLanguage}
          editPreviews={editPreviews}
          editing={editing}
          input={input}
          isBashEdit={isBashEdit}
          onCancelEdit={cancelEdit}
          onDraftChange={(value) => {
            setDraftText(value)
            if (editError) setEditError(null)
          }}
          onSubmitModified={submitModified}
          permission={permission}
          submitting={submitting}
        />
      </div>

      {!editing && (
        <div className="flex flex-wrap items-start gap-x-3 gap-y-1 text-xs text-text-secondary">
          {persistentBannerLabel && (
            <p className="min-w-0 flex-1 wrap-anywhere">{persistentBannerLabel}</p>
          )}
          <details className="group ml-auto open:w-full">
            <summary className="inline-flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring group-open:text-text-primary motion-reduce:transition-none [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3 shrink-0 text-text-tertiary transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
              />
              <span>{feedback ? 'Edit denial note' : 'Add denial note'}</span>
            </summary>
            <Textarea
              aria-label="Reason for denying"
              className="mt-1 min-h-14 text-xs"
              disabled={submitting}
              maxLength={1000}
              onChange={(event) => setFeedback(event.target.value)}
              placeholder="Sent to the agent only if you deny this request."
              rows={2}
              value={feedback}
            />
          </details>
        </div>
      )}

      <ToolPermissionActions
        approvalId={permission.approvalId}
        canEditInput={canEditInput}
        editing={editing}
        isDangerous={isDangerous}
        modSymbol={modSymbol}
        onBeginEdit={beginEdit}
        onCancelEdit={cancelEdit}
        onDeny={deny}
        onSubmitModified={submitModified}
        onSubmitPersistentAllow={persistentAllowLabel ? submitPersistentAllow : undefined}
        onSubmitResponse={submitResponse}
        persistentAllowLabel={persistentAllowLabel}
        showShortcuts={enableGlobalShortcuts}
        showScopeShortcut={allowScopeShortcut && enableGlobalShortcuts}
        submitting={submitting}
      />

      {(editError || error) && (
        <Alert className="border-0 px-3 py-2 text-xs" ink={false} variant="destructive">
          <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          <p className="col-start-2">{editError ?? error}</p>
        </Alert>
      )}
    </Paper>
  )
})

export { ToolPermissionCard, type ToolPermissionOriginContext, ToolPermissionStatus }
