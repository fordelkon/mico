import { type ToolPermissionData, ToolTraceInputSchema } from '@mico/coding-agent/contracts'
import { Button } from '@mico/ui'
import type { ChatAPI } from '@shared/ipc/schemas/chat'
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

  return (
    <div
      aria-label={`Approval for ${permission.toolName}`}
      className={
        pending
          ? 'space-y-3 rounded-lg border border-border-subtle bg-background p-3 text-foreground shadow-hairline'
          : 'agent-activity__result'
      }
      role="group"
    >
      <p className={pending ? 'text-sm font-medium' : 'text-xs'} role="status">
        {pending
          ? permission.mcp
            ? `Allow MCP tool ${input?.tool ?? permission.toolName}?`
            : permission.toolName === 'Bash'
              ? 'Allow Mico to run this command?'
              : `Allow Mico to use ${permission.toolName}?`
          : permission.state === 'pending' || permission.state === 'cancelled'
            ? 'Approval cancelled. The operation was not executed.'
            : permission.state === 'denied'
              ? 'Permission denied. The operation was not executed.'
              : 'Approved for this call.'}
      </p>
      {pending && (
        <>
          <div
            className="max-h-[min(13rem,24vh)] space-y-2 overflow-y-auto overscroll-contain"
            tabIndex={0}
            aria-label="Approval details"
            role="region"
          >
            <p className="text-xs text-muted-foreground">{permission.reason}</p>
            {permission.mcp ? (
              <div className="space-y-1 wrap-anywhere text-xs">
                <p>
                  Server <bdi className="font-medium">{permission.mcp.serverName}</bdi>
                </p>
                <p className="font-mono" dir="ltr">
                  {permission.mcp.target}
                </p>
              </div>
            ) : (
              <p className="break-all font-mono text-xs">{permission.cwd}</p>
            )}
            {input?.file_path !== undefined && (
              <p className="break-all font-mono text-xs">{input.file_path}</p>
            )}
            {input?.command !== undefined ? (
              <pre
                aria-label="Command"
                className="whitespace-pre-wrap break-all rounded-md bg-muted p-2 font-mono text-xs"
              >
                {input.command}
              </pre>
            ) : editPreviews ? (
              <div
                aria-label="Proposed edit"
                className="overflow-x-auto rounded-md border border-border-subtle bg-muted/50"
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
                className="whitespace-pre-wrap break-all rounded-md bg-muted p-2 font-mono text-xs"
              >
                {input.content || '(Empty file)'}
              </pre>
            ) : (
              <pre
                aria-label="Tool arguments"
                className="whitespace-pre-wrap break-all rounded-md bg-muted p-2 font-mono text-xs"
              >
                {JSON.stringify(
                  permission.mcp ? permission.input.arguments : permission.input,
                  null,
                  2
                )}
              </pre>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button
              disabled={submitting}
              onClick={() => void respond('deny')}
              size="sm"
              type="button"
              variant="outline"
            >
              Deny
            </Button>
            <Button
              disabled={submitting}
              onClick={() => void respond('allow')}
              size="sm"
              type="button"
            >
              Allow once
            </Button>
          </div>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </div>
  )
})

export { ToolPermissionCard }
