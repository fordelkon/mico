import { type ToolPermissionData, ToolTraceInputSchema } from '@mico/coding-agent/contracts'
import { Alert, Badge, Button, Paper } from '@mico/ui'
import type { ChatAPI } from '@shared/ipc/contracts'
import { CircleAlertIcon, FolderIcon, PlugIcon, ShieldAlertIcon, TerminalIcon } from 'lucide-react'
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
        <Badge className="shrink-0 font-medium" ink={false} size="sm" variant="warning">
          {permission.mcp ? 'MCP Call' : 'Approval required'}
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
        {input?.command !== undefined ? (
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

      <div className="flex items-center justify-end gap-2 border-t border-border-hairline pt-3">
        <Button
          className="rounded-lg text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-surface-hover hover:text-text-primary active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
          disabled={submitting}
          ink={false}
          onClick={() => void respond('deny')}
          size="sm"
          type="button"
          variant="ghost"
        >
          Deny
        </Button>
        <Button
          className="rounded-lg shadow-xs transition-[background-color,color,transform] duration-150 ease-out active:translate-y-0 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
          disabled={submitting}
          ink={false}
          onClick={() => void respond('allow')}
          size="sm"
          type="button"
          variant="default"
        >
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

export { ToolPermissionCard, ToolPermissionStatus }
