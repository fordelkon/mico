import {
  PermissionResponseSchema,
  type PermissionResponse,
  type ToolPermissionData,
  ToolTraceInputSchema
} from '@mico/coding-agent/contracts'
import { Alert, Badge, Button, Paper } from '@mico/ui'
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

import { editPreview } from './edit-preview'
import { DiffPreview } from './edit-tool-trace'
import { getToolCodeLanguage } from './tool-code-preview'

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
          ? 'Approval cancelled. The operation was not executed.'
          : permission.state === 'denied'
            ? 'Permission denied. The operation was not executed.'
            : 'Approved for this call.'}
      </p>
    </div>
  )
}

const ToolPermissionCard = React.memo(function ToolPermissionCard({
  permission,
  isActive,
  onRespond
}: {
  permission: ToolPermissionData
  isActive: boolean
  onRespond: ChatAPI['respondToPermission']
}): React.JSX.Element {
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [editingApprovalId, setEditingApprovalId] = React.useState<string | null>(null)
  const [draftText, setDraftText] = React.useState('')
  const [editError, setEditError] = React.useState<string | null>(null)

  const pending = isActive && permission.state === 'pending'
  const editing = editingApprovalId === permission.approvalId
  const isDangerous = permission.intent === 'dangerous'
  const suggestedRule = !isDangerous ? permission.suggestedSessionRule : undefined
  const isBashEdit = permission.toolName === 'Bash'
  const canEditInput = isBashEdit || permission.allowEditInput === true

  const submitResponse = async (response: PermissionResponse): Promise<void> => {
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
  }

  const parsedInput = React.useMemo(
    () => ToolTraceInputSchema.safeParse(permission.input),
    [permission.input]
  )
  const input = parsedInput.success ? parsedInput.data : undefined
  const editPreviews = React.useMemo(
    () =>
      !permission.mcp && permission.toolName === 'Edit' && input?.edits?.length
        ? input.edits.map(editPreview)
        : null,
    [input, permission.mcp, permission.toolName]
  )
  const editLanguage = getToolCodeLanguage(input?.path)

  const beginEdit = (): void => {
    setEditError(null)
    setError(null)
    if (isBashEdit) {
      setDraftText(input?.command ?? '')
    } else {
      setDraftText(JSON.stringify(permission.input, null, 2))
    }
    setEditingApprovalId(permission.approvalId)
  }

  const cancelEdit = (): void => {
    setEditingApprovalId(null)
    setEditError(null)
  }

  const submitModified = (): void => {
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
  }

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
      className="space-y-3 rounded-[14px] p-4 text-foreground [--ll-paper:var(--surface-primary)]"
      ink={true}
      radius={14}
      role="group"
      seed={permission.approvalId}
      shadow="slip"
      stock="paper"
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5 border-b border-border-hairline pb-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-warning-surface text-warning"
          >
            <HeaderIcon className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-sm font-medium leading-snug text-foreground" role="status">
              {pendingHeading}
            </p>
            <p className="text-xs text-text-secondary">{permission.reason}</p>
          </div>
        </div>
        <Badge
          className="shrink-0 font-medium"
          ink={false}
          size="sm"
          variant={isDangerous ? 'destructive' : 'warning'}
        >
          {isDangerous ? 'High risk' : permission.mcp ? 'MCP Call' : 'Approval required'}
        </Badge>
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
        {editing ? (
          <div className="space-y-1.5">
            <textarea
              aria-label={isBashEdit ? 'Edit command' : 'Edit tool arguments'}
              className="min-h-24 w-full resize-y rounded-lg border border-border-hairline bg-code-body p-2.5 font-mono text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              disabled={submitting}
              onChange={(event) => {
                setDraftText(event.target.value)
                if (editError) setEditError(null)
              }}
              spellCheck={false}
              value={draftText}
            />
          </div>
        ) : input?.command !== undefined ? (
          <pre
            aria-label="Command"
            className="whitespace-pre-wrap break-all rounded-lg border border-border-hairline bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {input.command}
          </pre>
        ) : editPreviews ? (
          <div
            aria-label="Proposed edit"
            className="overflow-x-auto rounded-lg border border-border-hairline bg-code-body"
          >
            {editPreviews.map((edit, index) => (
              <DiffPreview
                edit={edit}
                index={index}
                isDraft
                isStreaming={false}
                key={index}
                language={editLanguage}
              />
            ))}
          </div>
        ) : input?.content !== undefined ? (
          <pre
            aria-label="Proposed file content"
            className="whitespace-pre-wrap break-all rounded-lg border border-border-hairline bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {input.content || '(Empty file)'}
          </pre>
        ) : (
          <pre
            aria-label="Tool arguments"
            className="whitespace-pre-wrap break-all rounded-lg border border-border-hairline bg-code-body p-2.5 font-mono text-xs text-foreground"
          >
            {JSON.stringify(
              permission.mcp ? permission.input.arguments : permission.input,
              null,
              2
            )}
          </pre>
        )}
      </div>

      {suggestedRule && !editing && (
        <p className="px-0.5 text-xs text-text-secondary">{suggestedRule.label}</p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-hairline pt-3">
        {editing ? (
          <>
            <Button
              className="rounded-lg text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={submitting}
              ink={false}
              onClick={cancelEdit}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel edit
            </Button>
            <Button
              className="rounded-lg shadow-xs transition-[background-color,color,transform] duration-150 ease-out active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={submitting}
              ink={false}
              onClick={submitModified}
              size="sm"
              type="button"
              variant="default"
            >
              Apply & allow
            </Button>
          </>
        ) : (
          <>
            <Button
              className="rounded-lg text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={submitting}
              ink={false}
              onClick={() =>
                void submitResponse({ approvalId: permission.approvalId, decision: 'deny' })
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              Deny
            </Button>
            {canEditInput && (
              <Button
                className="rounded-lg text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                disabled={submitting}
                ink={false}
                onClick={beginEdit}
                size="sm"
                type="button"
                variant="outline"
              >
                <PencilIcon aria-hidden="true" className="mr-1 size-3" />
                Edit & allow
              </Button>
            )}
            {suggestedRule && (
              <Button
                className="rounded-lg transition-[background-color,color,transform] duration-150 ease-out active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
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
                title={suggestedRule.label}
                type="button"
                variant="outline"
              >
                Allow in session
              </Button>
            )}
            <Button
              className="rounded-lg shadow-xs transition-[background-color,color,transform] duration-150 ease-out active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              disabled={submitting}
              ink={false}
              onClick={() =>
                void submitResponse({ approvalId: permission.approvalId, decision: 'allow' })
              }
              size="sm"
              type="button"
              variant="default"
            >
              Allow once
            </Button>
          </>
        )}
      </div>

      {(editError || error) && (
        <Alert className="px-3 py-2 text-xs" ink={false} variant="destructive">
          <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          <p className="col-start-2">{editError ?? error}</p>
        </Alert>
      )}
    </Paper>
  )
})

export { ToolPermissionCard, ToolPermissionStatus }
