import { type ToolPermissionData, ToolTraceInputSchema } from '@mico/coding-agent/contracts'
import { Alert, Button, Paper, Stamp } from '@mico/ui'
import type { ChatAPI } from '@shared/ipc/schemas/chat'
import { CircleAlertIcon, FolderIcon, PlugIcon, ShieldAlertIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'

import { editPreview } from './edit-preview'
import { DiffPreview } from './edit-tool-trace'
import { getToolCodeLanguage } from './tool-code-preview'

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
  const pending = isActive && permission.state === 'pending'
  const respond = async (decision: 'allow' | 'deny'): Promise<void> => {
    setSubmitting(true)
    setError(null)
    try {
      await onRespond({ approvalId: permission.approvalId, decision })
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

  if (!pending) {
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
      className="space-y-3 rounded-lg p-3.5 text-foreground"
      role="group"
      seed={permission.approvalId}
      shadow="slip"
      stock="slip"
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5 border-b border-dashed border-border-subtle pb-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-danger-border/35 bg-danger-surface text-destructive"
          >
            <HeaderIcon className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-sm font-medium leading-snug text-foreground" role="status">
              {pendingHeading}
            </p>
            <p className="text-xs text-muted-foreground">{permission.reason}</p>
          </div>
        </div>
        <Stamp
          aria-hidden="true"
          contour="rect"
          seed={permission.approvalId}
          size="sm"
          text={permission.mcp ? 'MCP CALL' : 'APPROVAL REQUIRED'}
          tone="red"
        />
      </div>

      <div
        aria-label="Approval details"
        className="max-h-[min(14rem,26vh)] space-y-2 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {permission.mcp ? (
          <div className="space-y-1 rounded-md border border-border-subtle bg-surface-secondary/70 px-2.5 py-1.5 wrap-anywhere text-xs">
            <p className="text-text-secondary">
              Server <bdi className="font-medium text-foreground">{permission.mcp.serverName}</bdi>
            </p>
            <p className="font-mono text-text-secondary" dir="ltr">
              {permission.mcp.target}
            </p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border-subtle bg-surface-secondary/70 px-2.5 py-1.5 font-mono text-xs text-text-secondary">
            <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
            <p className="break-all">{permission.cwd}</p>
          </div>
        )}
        {input?.file_path !== undefined && (
          <p className="break-all px-0.5 font-mono text-xs text-foreground">{input.file_path}</p>
        )}
        {input?.command !== undefined ? (
          <pre
            aria-label="Command"
            className="whitespace-pre-wrap break-all rounded-md border border-border-subtle bg-surface-secondary/80 p-2.5 font-mono text-xs text-foreground"
          >
            {input.command}
          </pre>
        ) : editPreviews ? (
          <div
            aria-label="Proposed edit"
            className="overflow-x-auto rounded-md border border-border-subtle bg-surface-secondary/60"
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
            className="whitespace-pre-wrap break-all rounded-md border border-border-subtle bg-surface-secondary/80 p-2.5 font-mono text-xs text-foreground"
          >
            {input.content || '(Empty file)'}
          </pre>
        ) : (
          <pre
            aria-label="Tool arguments"
            className="whitespace-pre-wrap break-all rounded-md border border-border-subtle bg-surface-secondary/80 p-2.5 font-mono text-xs text-foreground"
          >
            {JSON.stringify(
              permission.mcp ? permission.input.arguments : permission.input,
              null,
              2
            )}
          </pre>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-dashed border-border-subtle pt-2.5">
        <Button
          disabled={submitting}
          onClick={() => void respond('deny')}
          size="sm"
          type="button"
          variant="outline"
        >
          Deny
        </Button>
        <Button disabled={submitting} onClick={() => void respond('allow')} size="sm" type="button">
          Allow once
        </Button>
      </div>

      {error && (
        <Alert className="px-3 py-2 text-xs" ink={false} variant="destructive">
          <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          <p className="col-start-2">{error}</p>
        </Alert>
      )}
    </Paper>
  )
})

export { ToolPermissionCard }
