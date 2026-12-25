import {
  type PermissionResponse,
  PermissionResponseSchema,
  type ToolPermissionData,
  ToolTraceInputSchema
} from '@mico/coding-agent/contracts'
import { Alert, Badge, Button, Kbd, Paper, Textarea } from '@mico/ui'
import type { ChatAPI } from '@shared/ipc/contracts'
import {
  CircleAlertIcon,
  FolderIcon,
  PencilIcon,
  PlugIcon,
  ShieldAlertIcon,
  TerminalIcon
} from 'lucide-react'
import * as React from 'react'
import * as z from 'zod'

import { editPreview } from './edit-preview'
import { DiffPreview } from './edit-tool-trace'
import { getToolCodeLanguage } from './tool-code-preview'

const memoryText = z.string()
const memoryDetailLabels = new Map(
  Object.entries({
    category: 'Category',
    knowledgeClass: 'Memory type',
    enforcement: 'Rule strength',
    conditions: 'Applies when',
    exceptions: 'Except',
    evidencePaths: 'Linked files',
    sourceQuote: 'Proposed source quote',
    verificationState: 'Proposed status',
    pinned: 'Always include'
  })
)

function memoryValue(value: ToolPermissionData['input'][string]): string {
  const text = memoryText.safeParse(value)
  return text.success ? text.data : JSON.stringify(value)
}

function MemoryApproval({ input }: { input: ToolPermissionData['input'] }): React.JSX.Element {
  const { scope, key, summary, content, expectedRevision, ...details } = input
  const destination =
    scope === 'user'
      ? 'All workspaces'
      : scope === 'project'
        ? 'This workspace'
        : memoryValue(scope)
  return (
    <section
      aria-label="Proposed memory"
      className="space-y-1.5 px-0.5 text-xs leading-relaxed text-text-secondary wrap-anywhere"
    >
      <p className="flex flex-wrap items-center gap-1.5">
        <Badge ink={false} size="sm" variant={scope === 'user' ? 'warning' : 'secondary'}>
          {destination}
        </Badge>
        <code className="text-foreground">{memoryValue(key)}</code>
        <span>
          {expectedRevision ? `Update · Version ${memoryValue(expectedRevision)}` : 'New memory'}
        </span>
      </p>
      <p className="font-medium text-foreground">{memoryValue(summary)}</p>
      <p className="whitespace-pre-wrap text-foreground">{memoryValue(content)}</p>
      <dl className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-2 gap-y-1">
        {Object.entries(details).map(([name, value]) => (
          <React.Fragment key={name}>
            <dt>{memoryDetailLabels.get(name) ?? name}</dt>
            <dd className="whitespace-pre-wrap text-foreground">{memoryValue(value)}</dd>
          </React.Fragment>
        ))}
        {input.verificationState === undefined && (
          <>
            <dt>Proposed status</dt>
            <dd>Unspecified</dd>
          </>
        )}
      </dl>
    </section>
  )
}

function ToolPermissionStatus({
  permission
}: {
  permission: ToolPermissionData
}): React.JSX.Element {
  return (
    <div
      aria-label={`Approval for ${permission.toolName}`}
      className="agent-activity__result"
      role="group"
    >
      <p className="text-xs" role="status">
        {permission.state === 'pending' || permission.state === 'cancelled'
          ? 'Approval cancelled'
          : permission.state === 'denied'
            ? 'Permission denied'
            : 'Approved'}
      </p>
    </div>
  )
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
  onRespond
}: {
  permission: ToolPermissionData
  pendingPosition?: string
  nextPreview?: string
  isActive: boolean
  onRespond: ChatAPI['respondToPermission']
}): React.JSX.Element {
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [editingApprovalId, setEditingApprovalId] = React.useState<string | null>(null)
  const [draftText, setDraftText] = React.useState('')
  const [editError, setEditError] = React.useState<string | null>(null)
  const [feedback, setFeedback] = React.useState('')

  const pending = isActive && permission.state === 'pending'
  const editing = editingApprovalId === permission.approvalId
  const isDangerous = permission.intent === 'dangerous'
  const suggestedRule = !isDangerous ? permission.suggestedSessionRule : undefined
  const isBashEdit = permission.toolName === 'Bash'
  const canEditInput = permission.allowEditInput ?? isBashEdit
  const isMac = window.api?.windowControls?.platform === 'darwin'
  const modSymbol = isMac ? '⌘' : 'Ctrl+'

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

  const parsedInput = React.useMemo(
    () => ToolTraceInputSchema.safeParse(permission.input),
    [permission.input]
  )
  const deny = React.useCallback(() => {
    const reason = feedback.trim()
    const response: PermissionResponse = {
      approvalId: permission.approvalId,
      decision: 'deny'
    }
    if (reason) response.feedback = reason
    void submitResponse(response)
  }, [feedback, permission.approvalId, submitResponse])
  const input = parsedInput.success ? parsedInput.data : undefined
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

    let validatedResponse: PermissionResponse
    try {
      const validated = PermissionResponseSchema.safeParse({
        approvalId: permission.approvalId,
        decision: 'modify_and_allow',
        modifiedInput: JSON.parse(draftText)
      })
      if (!validated.success) {
        setEditError('Modified arguments must be a valid JSON object.')
        return
      }
      validatedResponse = validated.data
    } catch {
      setEditError('Invalid JSON. Enter a valid JSON object for tool arguments.')
      return
    }
    void submitResponse(validatedResponse)
  }, [draftText, isBashEdit, permission.approvalId, permission.input, submitResponse])

  React.useEffect(() => {
    if (!pending || submitting || editing) return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (isShortcutBlockedTarget(event.target)) return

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

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'a' &&
        suggestedRule
      ) {
        event.preventDefault()
        void submitResponse({
          approvalId: permission.approvalId,
          decision: 'allow_session_rule',
          sessionRule: {
            scope: suggestedRule.scope,
            value: suggestedRule.value
          }
        })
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
    isDangerous,
    pending,
    permission.approvalId,
    submitResponse,
    submitting,
    suggestedRule
  ])

  if (!pending) {
    return <ToolPermissionStatus permission={permission} />
  }

  const pendingHeading = permission.mcp
    ? `Allow MCP tool ${input?.tool ?? permission.toolName}?`
    : permission.toolName === 'Bash'
      ? 'Allow Mico to run this command?'
      : `Allow Mico to use ${permission.toolName}?`

  const HeaderIcon = permission.mcp
    ? PlugIcon
    : permission.toolName === 'Bash'
      ? TerminalIcon
      : ShieldAlertIcon

  return (
    <Paper
      aria-label={`Approval for ${permission.toolName}`}
      className="relative space-y-3 rounded-[14px] p-4 text-foreground [--ll-paper:var(--surface-primary)]"
      data-dangerous={isDangerous ? 'true' : undefined}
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
      <div className="flex flex-wrap items-start justify-between gap-2.5 border-b border-border-hairline pb-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            aria-hidden="true"
            className={
              isDangerous
                ? 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center text-destructive'
                : 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center text-text-secondary'
            }
          >
            <HeaderIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-sm font-medium leading-snug text-foreground" role="status">
              {pendingHeading}
            </p>
            <p className="text-xs text-text-secondary">{permission.reason}</p>
          </div>
        </div>
        {(isDangerous || pendingPosition) && (
          <div className="flex shrink-0 items-center gap-2">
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
            {isDangerous && (
              <Badge className="shrink-0 font-medium" ink={false} size="sm" variant="destructive">
                High risk
              </Badge>
            )}
          </div>
        )}
      </div>

      <div
        aria-label="Approval details"
        className="max-h-[min(14rem,26vh)] space-y-2 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {permission.mcp ? (
          <div className="space-y-0.5 px-0.5 wrap-anywhere text-xs">
            <p className="text-text-secondary">
              Server <bdi className="font-medium text-foreground">{permission.mcp.serverName}</bdi>
            </p>
            <p className="font-mono text-text-tertiary" dir="ltr">
              {permission.mcp.target}
            </p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-0.5 font-mono text-xs text-text-secondary">
            <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
            <p className="break-all">{permission.cwd}</p>
          </div>
        )}
        {input?.file_path !== undefined && (
          <p className="break-all px-0.5 font-mono text-xs text-foreground">{input.file_path}</p>
        )}
        {!editing && input?.expected_hash && (
          <p className="break-all px-0.5 text-xs text-text-secondary">
            Expected file hash <code>{input.expected_hash}</code>
          </p>
        )}
        {editing ? (
          <div className="space-y-1.5">
            <textarea
              aria-label={isBashEdit ? 'Edit command' : 'Edit tool arguments'}
              className="min-h-24 w-full resize-y rounded-lg border-0 bg-code-body p-2.5 font-mono text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              disabled={submitting}
              onChange={(event) => {
                setDraftText(event.target.value)
                if (editError) setEditError(null)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelEdit()
                  return
                }
                if (
                  event.key === 'Enter' &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.altKey &&
                  !event.shiftKey
                ) {
                  event.preventDefault()
                  submitModified()
                }
              }}
              spellCheck={false}
              value={draftText}
            />
          </div>
        ) : !permission.mcp && permission.toolName === 'RememberMemory' ? (
          <MemoryApproval input={permission.input} />
        ) : input?.command !== undefined ? (
          <pre
            aria-label="Command"
            className="whitespace-pre-wrap break-all rounded-lg bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {input.command}
          </pre>
        ) : editPreviews ? (
          <div aria-label="Proposed edit" className="overflow-x-auto rounded-lg bg-code-body">
            {editPreviews.map((edit, index) => (
              <DiffPreview
                edit={edit}
                index={index}
                isDraft
                isStreaming={false}
                key={index}
                language={editLanguage}
                replaceAll={input?.edits?.[index].replaceAll ?? false}
              />
            ))}
          </div>
        ) : permission.toolName === 'Write' && !permission.mcp && input?.content !== undefined ? (
          <pre
            aria-label="Proposed file content"
            className="whitespace-pre-wrap break-all rounded-lg bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {input.content || '(Empty file)'}
          </pre>
        ) : (
          <pre
            aria-label="Tool arguments"
            className="whitespace-pre-wrap break-all rounded-lg bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {JSON.stringify(
              permission.mcp ? permission.input.arguments : permission.input,
              null,
              2
            )}
          </pre>
        )}
      </div>

      {!editing && suggestedRule && (
        <p className="rounded-lg bg-surface-well/65 px-2.5 py-1.5 text-xs text-text-secondary">
          {suggestedRule.label}
        </p>
      )}

      {!editing && (
        <details className="text-xs text-text-secondary">
          <summary className="cursor-pointer">Add a reason for denying</summary>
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
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline pt-3">
        {editing ? (
          <>
            <Button
              aria-keyshortcuts="Escape"
              className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={submitting}
              ink={false}
              onClick={cancelEdit}
              size="sm"
              type="button"
              variant="ghost"
            >
              <span>Cancel edit</span>
              <Kbd
                aria-hidden="true"
                className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                ink={false}
              >
                Esc
              </Kbd>
            </Button>
            <Button
              aria-keyshortcuts="Control+Enter Meta+Enter"
              className="ml-auto gap-1.5 rounded-lg shadow-xs"
              disabled={submitting}
              ink={false}
              onClick={submitModified}
              size="sm"
              type="button"
              variant={isDangerous ? 'destructive' : 'default'}
            >
              <span>Apply & allow</span>
              <Kbd
                aria-hidden="true"
                className={
                  isDangerous
                    ? 'h-4 min-w-4 bg-danger/15 px-1 text-[10px] font-normal text-danger'
                    : 'h-4 min-w-4 bg-primary-foreground/15 px-1 text-[10px] font-normal text-primary-foreground/85'
                }
                ink={false}
              >
                {modSymbol}↵
              </Kbd>
            </Button>
          </>
        ) : (
          <>
            <Button
              aria-keyshortcuts="Escape"
              className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={submitting}
              ink={false}
              onClick={deny}
              size="sm"
              type="button"
              variant="ghost"
            >
              <span>Deny</span>
              <Kbd
                aria-hidden="true"
                className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                ink={false}
              >
                Esc
              </Kbd>
            </Button>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {canEditInput && (
                <Button
                  aria-keyshortcuts="e"
                  className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  disabled={submitting}
                  ink={false}
                  onClick={beginEdit}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PencilIcon aria-hidden="true" className="size-3" />
                  <span>Edit & allow</span>
                  <Kbd
                    aria-hidden="true"
                    className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                    ink={false}
                  >
                    E
                  </Kbd>
                </Button>
              )}
              {suggestedRule && (
                <Button
                  aria-keyshortcuts="a"
                  className="gap-1.5 rounded-lg"
                  disabled={submitting}
                  ink={false}
                  onClick={() =>
                    void submitResponse({
                      approvalId: permission.approvalId,
                      decision: 'allow_session_rule',
                      sessionRule: {
                        scope: suggestedRule.scope,
                        value: suggestedRule.value
                      }
                    })
                  }
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <span>Allow in session</span>
                  <Kbd
                    aria-hidden="true"
                    className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                    ink={false}
                  >
                    A
                  </Kbd>
                </Button>
              )}
              <Button
                aria-keyshortcuts={isDangerous ? 'Control+Enter Meta+Enter' : 'Enter'}
                className="gap-1.5 rounded-lg shadow-xs"
                disabled={submitting}
                ink={false}
                onClick={() =>
                  void submitResponse({ approvalId: permission.approvalId, decision: 'allow' })
                }
                size="sm"
                type="button"
                variant={isDangerous ? 'destructive' : 'default'}
              >
                <span>Allow once</span>
                <Kbd
                  aria-hidden="true"
                  className={
                    isDangerous
                      ? 'h-4 min-w-4 bg-danger/15 px-1 text-[10px] font-normal text-danger'
                      : 'h-4 min-w-4 bg-primary-foreground/15 px-1 text-[10px] font-normal text-primary-foreground/85'
                  }
                  ink={false}
                >
                  {isDangerous ? `${modSymbol}↵` : '↵'}
                </Kbd>
              </Button>
            </div>
          </>
        )}
      </div>

      {(editError || error) && (
        <Alert className="border-0 px-3 py-2 text-xs" ink={false} variant="destructive">
          <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          <p className="col-start-2">{editError ?? error}</p>
        </Alert>
      )}
    </Paper>
  )
})

export { ToolPermissionCard, ToolPermissionStatus }
