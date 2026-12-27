import { Button, IconSwap, IconTooltipButton, Skeleton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type {
  WorkspaceGitChange,
  WorkspaceGitFileDiff,
  WorkspaceGitFileStatus
} from '@shared/ipc/schemas/workspace-inspector'
import { CheckIcon, ChevronRightIcon, CopyIcon, FileCode2Icon } from 'lucide-react'
import * as React from 'react'
import { editPreview } from '../conversation/tools/edit-preview'
import { DiffPreview } from '../conversation/tools/edit-tool-trace'
import {
  type ChatEditedFile,
  normalizeWorkspaceRelativePath,
  splitDisplayPath
} from './chat-file-activity'
import { FileTypeIcon } from './file-type-icon'
import type { DiffLineCounts } from './git-diff-parser'
import { UnifiedGitDiffView } from './unified-git-diff-view'
import { WorkspaceCodeViewer } from './workspace-code-viewer'

type GitDiffEntryState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: WorkspaceGitFileDiff }
  | { readonly status: 'error'; readonly message: string }

type GitStatusGlyphMeta = {
  readonly glyph: 'M' | 'A' | 'D' | 'R' | '?' | '!'
  readonly label: string
  readonly colorClass: string
}

const GIT_STATUS_META = {
  modified: { glyph: 'M', label: 'Modified', colorClass: 'text-warning' },
  added: { glyph: 'A', label: 'Added', colorClass: 'text-success' },
  deleted: { glyph: 'D', label: 'Deleted', colorClass: 'text-destructive' },
  renamed: { glyph: 'R', label: 'Renamed', colorClass: 'text-brand' },
  untracked: { glyph: '?', label: 'Untracked', colorClass: 'text-text-tertiary' },
  conflicted: { glyph: '!', label: 'Conflicted', colorClass: 'text-destructive' }
} as const satisfies Record<WorkspaceGitFileStatus, GitStatusGlyphMeta>

function CopyPathButton({ path }: { readonly path: string }): React.JSX.Element {
  const [copied, setCopied] = React.useState(false)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = React.useCallback((): void => {
    const clipboard = navigator.clipboard
    if (!clipboard?.writeText) return
    void clipboard.writeText(path).then(
      () => {
        setCopied(true)
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => setCopied(false), 1_600)
      },
      () => {
        setCopied(false)
      }
    )
  }, [path])

  return (
    <IconTooltipButton
      className={cn(
        'size-6 rounded-md text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100',
        copied && 'opacity-100'
      )}
      data-copied={copied ? 'true' : undefined}
      icon={
        <IconSwap
          className="size-3"
          from={<CopyIcon aria-hidden="true" className="size-3" />}
          state={copied ? 'to' : 'from'}
          to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
        />
      }
      ink={false}
      label={copied ? `Copied path: ${path}` : `Copy path: ${path}`}
      onClick={handleCopy}
      size="icon-xs"
      tooltip={copied ? 'Copied path' : 'Copy path'}
      type="button"
    />
  )
}

const ChatEditedFileDiffBody = React.memo(function ChatEditedFileDiffBody({
  displayPath,
  file,
  panelId,
  wrapLines
}: {
  readonly displayPath: string
  readonly file: ChatEditedFile
  readonly panelId: string
  readonly wrapLines: boolean
}): React.JSX.Element {
  const editPreviews = React.useMemo(() => file.edits.map(editPreview), [file.edits])
  const hasDiffContent = editPreviews.length > 0 || file.latestWriteContent !== null

  return (
    <div className="border-t border-border-hairline bg-code-body" id={panelId}>
      {editPreviews.length > 0 ? (
        <div
          aria-label={`File diff for ${displayPath}`}
          aria-live="off"
          className={cn(
            'max-h-80 overflow-auto overscroll-x-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            wrapLines &&
              '[&_pre]:w-full [&_pre]:min-w-0 [&_[data-kind]]:whitespace-pre-wrap [&_[data-kind]]:break-words'
          )}
          data-wrap={wrapLines ? 'true' : 'false'}
          role="region"
          tabIndex={0}
        >
          {editPreviews.map((preview, index) => (
            <DiffPreview
              edit={preview}
              index={index}
              isDraft={false}
              isStreaming={false}
              key={index}
              language={file.language}
              showCounts={editPreviews.length > 1}
              showIndex={editPreviews.length > 1}
            />
          ))}
        </div>
      ) : null}
      {file.latestWriteContent !== null ? (
        <WorkspaceCodeViewer
          ariaLabel={`File preview for ${displayPath}`}
          className={cn(
            'max-h-80 flex-none',
            editPreviews.length > 0 && 'border-t border-border-hairline'
          )}
          code={file.latestWriteContent}
          language={file.language}
          wrapLines={wrapLines}
        />
      ) : null}
      {file.isTruncated ? (
        <p className="border-t border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-tertiary">
          Preview truncated
        </p>
      ) : null}
      {!hasDiffContent ? (
        <p className="px-3 py-2.5 text-xs text-text-tertiary">Diff preview unavailable.</p>
      ) : null}
    </div>
  )
})

const ChatEditedFileRow = React.memo(function ChatEditedFileRow({
  file,
  isExpanded,
  wrapLines,
  projectId,
  projectRootPath,
  onToggle,
  onSelectFile
}: {
  readonly file: ChatEditedFile
  readonly isExpanded: boolean
  readonly wrapLines: boolean
  readonly projectId: string | null
  readonly projectRootPath?: string | null
  readonly onToggle: (path: string) => void
  readonly onSelectFile?: (relativePath: string) => void
}): React.JSX.Element {
  const panelId = React.useId()
  const displayPath = normalizeWorkspaceRelativePath(file.path, projectRootPath) || file.path
  const { fileName, directory } = splitDisplayPath(displayPath)

  return (
    <li className="min-w-0">
      <div className="group relative flex min-w-0 items-center gap-2 px-3 py-2 transition-colors hover:bg-surface-hover/60 motion-reduce:transition-none">
        <button
          aria-controls={panelId}
          aria-expanded={isExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => onToggle(file.path)}
          type="button"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
              isExpanded && 'rotate-90'
            )}
          />
          <FileTypeIcon fileName={fileName} />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              className={cn(
                'truncate text-xs font-medium text-text-primary',
                directory ? 'max-w-[65%] shrink-0' : 'min-w-0 flex-1'
              )}
              title={displayPath}
            >
              {fileName}
            </span>
            {directory ? (
              <span
                className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary"
                title={directory}
              >
                {directory}
              </span>
            ) : null}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {file.editCount > 1 ? (
            <span
              className="font-mono text-[11px] text-text-tertiary tabular-nums"
              title={`${file.editCount} edits in this chat`}
            >
              ×{file.editCount}
            </span>
          ) : null}

          {file.hasFailure ? (
            <span
              className="inline-flex items-center gap-1 text-[11px] font-medium text-destructive"
              title="One or more edits failed"
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
              <span>Failed</span>
            </span>
          ) : null}

          <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums">
            <span className="text-(--chat-diff-added)">+{file.addedLines}</span>
            <span className="text-(--chat-diff-removed)">-{file.removedLines}</span>
          </span>
        </div>

        <div
          className="flex shrink-0 items-center gap-0.5 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[data-copied=true]]:opacity-100 motion-reduce:transition-none"
          data-row-actions="overlay"
        >
          {projectId && onSelectFile ? (
            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              icon={<FileCode2Icon aria-hidden="true" className="size-3" />}
              ink={false}
              label={`Open in Files: ${displayPath}`}
              onClick={() => onSelectFile(displayPath)}
              size="icon-xs"
              tooltip="Open in Files"
              type="button"
            />
          ) : null}
          <CopyPathButton path={displayPath} />
        </div>
      </div>

      {isExpanded ? (
        <ChatEditedFileDiffBody
          displayPath={displayPath}
          file={file}
          panelId={panelId}
          wrapLines={wrapLines}
        />
      ) : null}
    </li>
  )
})

const GitChangedFileRow = React.memo(function GitChangedFileRow({
  file,
  isExpanded,
  wrapLines,
  diffState,
  diffStats,
  onToggle,
  onRetryDiff,
  onSelectFile
}: {
  readonly file: WorkspaceGitChange
  readonly isExpanded: boolean
  readonly wrapLines: boolean
  readonly diffState: GitDiffEntryState | undefined
  readonly diffStats: DiffLineCounts | null
  readonly onToggle: (path: string) => void
  readonly onRetryDiff: (path: string) => void
  readonly onSelectFile?: (relativePath: string) => void
}): React.JSX.Element {
  const panelId = React.useId()
  const { fileName, directory } = splitDisplayPath(file.path)
  const statusMeta = GIT_STATUS_META[file.status]
  const canOpenInFiles = file.status !== 'deleted' && Boolean(onSelectFile)
  const statusTitle = file.staged
    ? file.unstaged
      ? `${statusMeta.label} (staged and unstaged)`
      : `${statusMeta.label} (staged)`
    : statusMeta.label

  return (
    <li className="min-w-0">
      <div className="group relative flex min-w-0 items-center gap-2 px-3 py-2 transition-colors hover:bg-surface-hover/60 motion-reduce:transition-none">
        <button
          aria-controls={panelId}
          aria-expanded={isExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => onToggle(file.path)}
          type="button"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
              isExpanded && 'rotate-90'
            )}
          />
          <FileTypeIcon fileName={fileName} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span
                className={cn(
                  'truncate text-xs font-medium text-text-primary',
                  directory ? 'max-w-[65%] shrink-0' : 'min-w-0 flex-1'
                )}
                title={file.path}
              >
                {fileName}
              </span>
              {directory ? (
                <span
                  className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary"
                  title={directory}
                >
                  {directory}
                </span>
              ) : null}
            </span>
            {file.originalPath ? (
              <span
                className="block truncate text-[11px] text-text-tertiary"
                title={`Renamed from ${file.originalPath}`}
              >
                from {file.originalPath}
              </span>
            ) : null}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
            <span
              aria-label={`${diffStats.added} additions, ${diffStats.removed} deletions`}
              className="flex items-center gap-1 font-mono text-[11px] tabular-nums"
            >
              <span className="text-(--chat-diff-added)">+{diffStats.added}</span>
              <span className="text-(--chat-diff-removed)">-{diffStats.removed}</span>
            </span>
          ) : null}

          {file.staged ? (
            <span
              aria-label="Staged"
              className="size-1.5 shrink-0 rounded-full bg-success"
              title={file.unstaged ? 'Staged and unstaged changes' : 'Staged'}
            />
          ) : null}

          <span
            aria-label={statusMeta.label}
            className={cn(
              'w-3.5 shrink-0 text-center font-mono text-[11px] font-medium',
              statusMeta.colorClass
            )}
            title={statusTitle}
          >
            {statusMeta.glyph}
          </span>
        </div>

        <div
          className="flex shrink-0 items-center gap-0.5 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[data-copied=true]]:opacity-100 motion-reduce:transition-none"
          data-row-actions="overlay"
        >
          {canOpenInFiles && onSelectFile ? (
            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              icon={<FileCode2Icon aria-hidden="true" className="size-3" />}
              ink={false}
              label={`Open in Files: ${file.path}`}
              onClick={() => onSelectFile(file.path)}
              size="icon-xs"
              tooltip="Open in Files"
              type="button"
            />
          ) : null}
          <CopyPathButton path={file.path} />
        </div>
      </div>

      {isExpanded ? (
        <div className="border-t border-border-hairline bg-code-body" id={panelId}>
          {!diffState || diffState.status === 'loading' ? (
            <div
              className="flex items-center gap-2 px-3 py-2.5 text-xs text-text-tertiary"
              role="status"
            >
              <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
              <span>Loading diff…</span>
            </div>
          ) : diffState.status === 'error' ? (
            <div className="flex items-center justify-between gap-2 bg-surface-well/50 px-3 py-2 text-xs text-text-secondary">
              <span className="min-w-0 truncate">{diffState.message}</span>
              <Button
                ink={false}
                onClick={() => onRetryDiff(file.path)}
                size="xs"
                type="button"
                variant="outline"
              >
                Retry
              </Button>
            </div>
          ) : (
            <UnifiedGitDiffView diff={diffState.data} filePath={file.path} wrapLines={wrapLines} />
          )}
        </div>
      ) : null}
    </li>
  )
})

function GitLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="divide-y divide-border-hairline" role="status">
      <span className="sr-only">Loading Git working tree changes…</span>
      <div className="px-3 py-2.5">
        <Skeleton className="h-4 w-3/4 rounded-md motion-reduce:animate-none" />
      </div>
      <div className="px-3 py-2.5">
        <Skeleton className="h-4 w-5/6 rounded-md motion-reduce:animate-none" />
      </div>
      <div className="px-3 py-2.5">
        <Skeleton className="h-4 w-2/3 rounded-md motion-reduce:animate-none" />
      </div>
    </div>
  )
}

export { ChatEditedFileRow, GitChangedFileRow, type GitDiffEntryState, GitLoadingSkeleton }
