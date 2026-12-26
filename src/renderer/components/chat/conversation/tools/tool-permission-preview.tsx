import type { ToolPermissionData, ToolTraceInput } from '@mico/protocol'
import { Badge } from '@mico/ui'
import { FolderIcon } from 'lucide-react'
import * as React from 'react'
import type { EditPreview } from './edit-preview'
import { DiffPreview } from './edit-tool-trace'
import { isJsonString } from './json-decode'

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
  return isJsonString(value) ? value : JSON.stringify(value)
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

type ToolPermissionDetailsProps = {
  permission: ToolPermissionData
  input: ToolTraceInput | undefined
  editing: boolean
  isBashEdit: boolean
  submitting: boolean
  draftText: string
  editPreviews: readonly EditPreview[] | null
  editLanguage: string
  onDraftChange: (value: string) => void
  onCancelEdit: () => void
  onSubmitModified: () => void
}

function ToolPermissionDetails({
  permission,
  input,
  editing,
  isBashEdit,
  submitting,
  draftText,
  editPreviews,
  editLanguage,
  onDraftChange,
  onCancelEdit,
  onSubmitModified
}: ToolPermissionDetailsProps): React.JSX.Element {
  return (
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
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (submitting || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
                return
              if (event.key === 'Escape') {
                event.preventDefault()
                onCancelEdit()
                return
              }
              if (
                event.key === 'Enter' &&
                (event.metaKey || event.ctrlKey) &&
                !event.altKey &&
                !event.shiftKey
              ) {
                event.preventDefault()
                if (!event.repeat) onSubmitModified()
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
          {JSON.stringify(permission.mcp ? permission.input.arguments : permission.input, null, 2)}
        </pre>
      )}
    </div>
  )
}

export { ToolPermissionDetails, ToolPermissionStatus }
