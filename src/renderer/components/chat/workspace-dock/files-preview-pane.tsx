import { Button, IconSwap, IconTooltipButton, Skeleton } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  SearchIcon,
  WrapTextIcon
} from 'lucide-react'
import type * as React from 'react'
import { getToolCodeLanguage } from '../conversation/tools/tool-code-preview'
import { formatByteSize, splitDisplayPath } from './chat-file-activity'
import { FileTypeIcon } from './file-type-icon'
import type { CopyFeedback, PreviewState } from './use-files-tab'
import { WorkspaceCodeViewer } from './workspace-code-viewer'

function PreviewLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-2 p-3" role="status">
      <span className="sr-only">Loading file preview…</span>
      <Skeleton className="h-3.5 w-2/3 motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-full motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-5/6 motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-4/5 motion-reduce:animate-none" />
    </div>
  )
}

type FilesPreviewPaneProps = {
  showBackButton: boolean
  normalizedSelectedPath: string | null
  activePreviewKey: string | null
  activePreviewState: PreviewState
  findOpen: boolean
  wrapLines: boolean
  pathCopyFeedback: CopyFeedback
  contentCopyFeedback: CopyFeedback
  externalEditorLabel?: string
  onClosePreview: () => void
  onCopyPath: () => void
  onCopyContent: () => void
  onFindOpenChange: (open: boolean) => void
  onToggleWrapLines: () => void
  onRetryPreview: () => void
  onOpenExternalFile?: (relativePath: string) => void
}

function FilesPreviewPane({
  showBackButton,
  normalizedSelectedPath,
  activePreviewKey,
  activePreviewState,
  findOpen,
  wrapLines,
  pathCopyFeedback,
  contentCopyFeedback,
  externalEditorLabel,
  onClosePreview,
  onCopyPath,
  onCopyContent,
  onFindOpenChange,
  onToggleWrapLines,
  onRetryPreview,
  onOpenExternalFile
}: FilesPreviewPaneProps): React.JSX.Element {
  const findShortcutHint = isMacPlatform() ? '⌘F' : 'Ctrl+F'

  if (normalizedSelectedPath === null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-code-body px-6 py-10 text-center">
        <FileCode2Icon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">Select a file to inspect</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Choose a file from the tree or press Enter to view its contents.
        </p>
      </div>
    )
  }

  const selectedSplit = splitDisplayPath(normalizedSelectedPath)
  const isPathCopied = pathCopyFeedback.active && pathCopyFeedback.key === normalizedSelectedPath
  const isContentCopied = contentCopyFeedback.active && contentCopyFeedback.key === activePreviewKey
  const isBinaryPreview = activePreviewState.status === 'ready' && activePreviewState.data.isBinary
  const canCopyContent = activePreviewState.status === 'ready' && !isBinaryPreview
  const openExternalLabel = externalEditorLabel
    ? `Open in ${externalEditorLabel}`
    : 'Open in editor'
  const readyPreview = activePreviewState.status === 'ready' ? activePreviewState.data : null
  const hasStatusNotice =
    readyPreview !== null && (readyPreview.redactedSecretsCount > 0 || readyPreview.truncated)

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border-hairline px-2">
        {showBackButton ? (
          <IconTooltipButton
            className="size-6 shrink-0 rounded-md text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
            icon={<ChevronLeftIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Back to files"
            onClick={onClosePreview}
            size="icon-xs"
            tooltip="Back to files"
            type="button"
          />
        ) : null}

        <button
          aria-label={
            isPathCopied
              ? `Copied path: ${normalizedSelectedPath}`
              : `Copy path: ${normalizedSelectedPath}`
          }
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden rounded-md px-1 py-0.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
          onClick={onCopyPath}
          title={isPathCopied ? 'Copied path' : normalizedSelectedPath}
          type="button"
        >
          <FileTypeIcon fileName={selectedSplit.fileName} />
          <span className="max-w-full shrink-0 truncate text-xs font-medium text-text-primary">
            {selectedSplit.fileName}
          </span>
          {isPathCopied ? (
            <span className="shrink-0 text-[11px] font-medium text-success">Copied</span>
          ) : selectedSplit.directory ? (
            <span className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary">
              {selectedSplit.directory}
            </span>
          ) : null}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {readyPreview ? (
            <span className="mr-1 text-[11px] text-text-tertiary tabular-nums">
              {formatByteSize(readyPreview.rawBytes)}
            </span>
          ) : null}

          <IconTooltipButton
            aria-pressed={findOpen}
            className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
            disabled={!canCopyContent}
            icon={<SearchIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label={findOpen ? 'Close find in file' : 'Find in file'}
            onClick={() => onFindOpenChange(!findOpen)}
            size="icon-xs"
            tooltip={`Find in file (${findShortcutHint})`}
            type="button"
          />

          <IconTooltipButton
            aria-pressed={wrapLines}
            className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
            disabled={isBinaryPreview}
            icon={<WrapTextIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label={wrapLines ? 'Disable word wrap' : 'Toggle word wrap'}
            onClick={onToggleWrapLines}
            size="icon-xs"
            tooltip={wrapLines ? 'Disable word wrap' : 'Toggle word wrap'}
            type="button"
          />

          <IconTooltipButton
            className="size-6 rounded-md text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
            disabled={!canCopyContent}
            icon={
              <IconSwap
                className="size-3"
                from={<CopyIcon aria-hidden="true" className="size-3" />}
                state={isContentCopied ? 'to' : 'from'}
                to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
              />
            }
            ink={false}
            label={isContentCopied ? 'Copied file content' : 'Copy file content'}
            onClick={onCopyContent}
            size="icon-xs"
            tooltip={isContentCopied ? 'Copied' : 'Copy file content'}
            type="button"
          />

          {onOpenExternalFile ? (
            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              icon={<ExternalLinkIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label={openExternalLabel}
              onClick={() => onOpenExternalFile(normalizedSelectedPath)}
              size="icon-xs"
              tooltip={openExternalLabel}
              type="button"
            />
          ) : null}
        </div>
      </div>

      {hasStatusNotice && readyPreview ? (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
          {readyPreview.redactedSecretsCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-warning">
              <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>
                Redacted {readyPreview.redactedSecretsCount} potential{' '}
                {readyPreview.redactedSecretsCount === 1 ? 'secret' : 'secrets'}.
              </span>
            </span>
          ) : null}
          {readyPreview.truncated ? (
            <span className="inline-flex items-center gap-1.5">
              {readyPreview.redactedSecretsCount === 0 ? (
                <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
              ) : null}
              <span>Preview truncated to 64 KiB.</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {activePreviewState.status === 'idle' || activePreviewState.status === 'loading' ? (
        <div className="min-h-0 flex-1 overflow-auto bg-code-body">
          <PreviewLoadingSkeleton />
        </div>
      ) : activePreviewState.status === 'error' ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
          <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
          <p className="text-[13px] font-medium text-text-primary">Could not open file</p>
          <p className="max-w-xs text-xs text-text-tertiary">{activePreviewState.message}</p>
          <Button ink={false} onClick={onRetryPreview} size="xs" type="button" variant="outline">
            Retry
          </Button>
        </div>
      ) : activePreviewState.data.isBinary ? (
        <div
          aria-label={`File preview for ${activePreviewState.data.path}`}
          className="flex min-h-0 flex-1 flex-col items-center justify-center bg-code-body px-6 py-10 text-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
        >
          <FileTypeIcon
            className="mb-2.5 size-5 text-text-tertiary/55"
            fileName={selectedSplit.fileName}
          />
          <p className="text-[13px] font-medium text-text-primary">
            Binary file preview is not available.
          </p>
          <p className="mt-1 text-xs text-text-tertiary tabular-nums">
            {formatByteSize(activePreviewState.data.rawBytes)}
          </p>
        </div>
      ) : (
        <WorkspaceCodeViewer
          ariaLabel={`File preview for ${activePreviewState.data.path}`}
          code={activePreviewState.data.text}
          findOpen={findOpen}
          language={
            activePreviewState.data.language ?? getToolCodeLanguage(activePreviewState.data.path)
          }
          onFindOpenChange={onFindOpenChange}
          wrapLines={wrapLines}
        />
      )}
    </div>
  )
}

export { FilesPreviewPane }
