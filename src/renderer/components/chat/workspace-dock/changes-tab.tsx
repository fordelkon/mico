import {
  Button,
  IconTooltipButton,
  Skeleton,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type {
  WorkspaceGitChange,
  WorkspaceGitChanges,
  WorkspaceGitFileDiff,
  WorkspaceGitFileStatus
} from '@shared/ipc/schemas/workspace-inspector'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  FileCode2Icon,
  FileDiffIcon,
  FileJson2Icon,
  FileTextIcon,
  GitBranchIcon,
  ImageIcon,
  RefreshCwIcon,
  TerminalIcon,
  WrapTextIcon
} from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import type { MicoUIMessage } from '../../../types/chat'
import { useStreamingCodeHighlight } from '../../markdown/use-streaming-code-highlight'
import { editPreview } from '../conversation/tools/edit-preview'
import { DiffPreview } from '../conversation/tools/edit-tool-trace'
import { getToolCodeLanguage } from '../conversation/tools/tool-code-preview'
import {
  type ChatEditedFile,
  type ChatFileActivity,
  extractChatFileActivity,
  normalizeWorkspaceRelativePath,
  splitDisplayPath
} from './chat-file-activity'
import { WorkspaceCodeViewer } from './workspace-code-viewer'

type ChangesScope = 'chat' | 'git'

type ChangesTabProps = {
  projectId: string | null
  projectRootPath?: string | null
  messages: readonly MicoUIMessage[]
  activity?: ChatFileActivity
  isResponding?: boolean
  onSelectFile?: (relativePath: string) => void
}

type GitStatusGlyphMeta = {
  readonly glyph: 'M' | 'A' | 'D' | 'R' | '?' | '!'
  readonly label: string
  readonly colorClass: string
}

type GitChangesState =
  | { readonly projectId: string | null; readonly status: 'idle' }
  | { readonly projectId: string; readonly status: 'loading' }
  | {
      readonly projectId: string
      readonly status: 'ready'
      readonly data: WorkspaceGitChanges
      readonly isRefreshing: boolean
    }
  | { readonly projectId: string; readonly status: 'error'; readonly message: string }

type GitDiffEntryState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: WorkspaceGitFileDiff }
  | { readonly status: 'error'; readonly message: string }

type InFlightGitChanges = {
  readonly key: string
  readonly promise: Promise<WorkspaceGitChanges>
}

type ScopedPathSet = {
  readonly projectId: string | null
  readonly paths: ReadonlySet<string>
}

type UnifiedDiffLineKind = 'hunk' | 'added' | 'removed' | 'context' | 'note'

type UnifiedDiffLine = {
  readonly kind: UnifiedDiffLineKind
  readonly marker: string
  readonly content: string
  readonly oldLineNumber: number | null
  readonly newLineNumber: number | null
}

type DiffLineCounts = {
  readonly added: number
  readonly removed: number
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const IDLE_GIT_STATE: GitChangesState = { projectId: null, status: 'idle' }

const GIT_STATUS_META = {
  modified: { glyph: 'M', label: 'Modified', colorClass: 'text-warning' },
  added: { glyph: 'A', label: 'Added', colorClass: 'text-success' },
  deleted: { glyph: 'D', label: 'Deleted', colorClass: 'text-destructive' },
  renamed: { glyph: 'R', label: 'Renamed', colorClass: 'text-brand' },
  untracked: { glyph: '?', label: 'Untracked', colorClass: 'text-text-tertiary' },
  conflicted: { glyph: '!', label: 'Conflicted', colorClass: 'text-destructive' }
} as const satisfies Record<WorkspaceGitFileStatus, GitStatusGlyphMeta>

const PLUMBING_DIFF_PREFIXES: readonly string[] = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'old file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'rename from ',
  'rename to ',
  'similarity index ',
  'dissimilarity index ',
  'copy from ',
  'copy to ',
  'Binary files '
]

const CODE_EXTENSIONS = new Set([
  'c',
  'cc',
  'cfg',
  'cjs',
  'cpp',
  'cs',
  'css',
  'cts',
  'cxx',
  'ex',
  'exs',
  'go',
  'gql',
  'graphql',
  'h',
  'hpp',
  'htm',
  'html',
  'java',
  'js',
  'jsx',
  'kt',
  'kts',
  'less',
  'lua',
  'mjs',
  'mts',
  'php',
  'prisma',
  'py',
  'rb',
  'rs',
  'sass',
  'scss',
  'sql',
  'svelte',
  'swift',
  'tla',
  'ts',
  'tsx',
  'vue',
  'zig'
])

const DATA_EXTENSIONS = new Set([
  'env',
  'ini',
  'json',
  'json5',
  'jsonc',
  'lock',
  'toml',
  'xml',
  'yaml',
  'yml'
])

const SHELL_EXTENSIONS = new Set(['bash', 'bat', 'cmd', 'fish', 'ps1', 'sh', 'zsh'])

const IMAGE_EXTENSIONS = new Set([
  'avif',
  'bmp',
  'gif',
  'heic',
  'ico',
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp'
])

function FileTypeIcon({
  fileName,
  className = 'size-3.5 shrink-0 text-text-tertiary'
}: {
  readonly fileName: string
  readonly className?: string
}): React.JSX.Element {
  const lower = fileName.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (lower === 'makefile' || lower === 'dockerfile' || lower === '.bashrc' || lower === '.zshrc') {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  const dotIndex = lower.lastIndexOf('.')
  const extension = dotIndex > 0 ? lower.slice(dotIndex + 1) : ''

  if (CODE_EXTENSIONS.has(extension)) {
    return <FileCode2Icon aria-hidden="true" className={className} />
  }
  if (DATA_EXTENSIONS.has(extension)) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (SHELL_EXTENSIONS.has(extension)) {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return <ImageIcon aria-hidden="true" className={className} />
  }
  return <FileTextIcon aria-hidden="true" className={className} />
}

function tokensMatchLine(tokens: ThemedToken[] | undefined, code: string): boolean {
  if (!tokens) return false
  let offset = 0
  for (const token of tokens) {
    if (!code.startsWith(token.content, offset)) return false
    offset += token.content.length
  }
  return offset === code.length
}

function parseUnifiedDiffLines(diffText: string): readonly UnifiedDiffLine[] {
  if (!diffText) return []
  const normalized = diffText.replaceAll('\r\n', '\n')
  const rawLines = normalized.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }

  const parsed: UnifiedDiffLine[] = []
  let inHunk = false
  let oldLine: number | null = null
  let newLine: number | null = null

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      oldLine = null
      newLine = null
      continue
    }
    if (line.startsWith('@@')) {
      inHunk = true
      const match = HUNK_HEADER_RE.exec(line)
      oldLine = match ? Number.parseInt(match[1], 10) : null
      newLine = match ? Number.parseInt(match[2], 10) : null
      parsed.push({
        kind: 'hunk',
        marker: '',
        content: line,
        oldLineNumber: null,
        newLineNumber: null
      })
      continue
    }
    if (!inHunk && PLUMBING_DIFF_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      continue
    }
    if (line.startsWith('\\ No newline at end of file')) {
      parsed.push({
        kind: 'note',
        marker: '',
        content: line,
        oldLineNumber: null,
        newLineNumber: null
      })
      continue
    }
    if (line.startsWith('+')) {
      const assignedNew = newLine
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'added',
        marker: '+',
        content: line.slice(1),
        oldLineNumber: null,
        newLineNumber: assignedNew
      })
      continue
    }
    if (line.startsWith('-')) {
      const assignedOld = oldLine
      if (oldLine !== null) oldLine += 1
      parsed.push({
        kind: 'removed',
        marker: '-',
        content: line.slice(1),
        oldLineNumber: assignedOld,
        newLineNumber: null
      })
      continue
    }
    if (line.startsWith(' ')) {
      const assignedOld = oldLine
      const assignedNew = newLine
      if (oldLine !== null) oldLine += 1
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'context',
        marker: ' ',
        content: line.slice(1),
        oldLineNumber: assignedOld,
        newLineNumber: assignedNew
      })
      continue
    }
    if (inHunk) {
      const assignedOld = oldLine
      const assignedNew = newLine
      if (oldLine !== null) oldLine += 1
      if (newLine !== null) newLine += 1
      parsed.push({
        kind: 'context',
        marker: ' ',
        content: line,
        oldLineNumber: assignedOld,
        newLineNumber: assignedNew
      })
    }
  }

  return parsed
}

function countUnifiedDiffLines(lines: readonly UnifiedDiffLine[]): DiffLineCounts {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === 'added') added += 1
    else if (line.kind === 'removed') removed += 1
  }
  return { added, removed }
}

function countDiffTextStats(diffText: string): DiffLineCounts {
  return countUnifiedDiffLines(parseUnifiedDiffLines(diffText))
}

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
        'size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none',
        copied && 'opacity-100'
      )}
      icon={
        copied ? (
          <CheckIcon aria-hidden="true" className="size-3 text-success" />
        ) : (
          <CopyIcon aria-hidden="true" className="size-3" />
        )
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

function ChatEditedFileRow({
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
  const editPreviews = React.useMemo(() => file.edits.map(editPreview), [file.edits])
  const hasDiffContent = editPreviews.length > 0 || file.latestWriteContent !== null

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

        <div className="flex shrink-0 items-center gap-1.5 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 motion-reduce:transition-none">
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
          className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5 pl-3 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-reduce:transition-none"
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
        <div className="border-t border-border-hairline bg-code-body" id={panelId}>
          {editPreviews.length > 0 ? (
            <div
              aria-label={`File diff for ${displayPath}`}
              aria-live="off"
              className={cn(
                'max-h-80 overflow-auto overscroll-x-contain focus-visible:outline-2 focus-visible:outline-ring',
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
      ) : null}
    </li>
  )
}

function UnifiedGitDiffView({
  diff,
  filePath,
  wrapLines
}: {
  readonly diff: WorkspaceGitFileDiff
  readonly filePath: string
  readonly wrapLines: boolean
}): React.JSX.Element {
  const lines = React.useMemo(() => parseUnifiedDiffLines(diff.diff), [diff.diff])
  const stats = React.useMemo(() => countUnifiedDiffLines(lines), [lines])
  const language = React.useMemo(() => getToolCodeLanguage(filePath), [filePath])
  const highlightCode = React.useMemo(
    () =>
      lines
        .map((line) => (line.kind === 'hunk' || line.kind === 'note' ? '' : line.content))
        .join('\n'),
    [lines]
  )
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code: highlightCode,
    isStreaming: false,
    language
  })
  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.code === highlightCode && source.language === language
        ? tokenLines
        : undefined,
    [highlightCode, isFallback, language, source.code, source.language, tokenLines]
  )
  const hasNotice = diff.redactedSecretsCount > 0 || diff.truncated

  return (
    <div className="bg-code-body">
      {hasNotice ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
          {diff.redactedSecretsCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-warning">
              <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>
                Redacted {diff.redactedSecretsCount} potential{' '}
                {diff.redactedSecretsCount === 1 ? 'secret' : 'secrets'}.
              </span>
            </span>
          ) : null}
          {diff.truncated ? (
            <span className="inline-flex items-center gap-1.5">
              {diff.redactedSecretsCount === 0 ? (
                <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
              ) : null}
              <span>Diff truncated to 128 KiB.</span>
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        aria-label={`Git diff for ${filePath}`}
        className="max-h-80 overflow-auto overscroll-x-contain bg-code-body focus-visible:outline-2 focus-visible:outline-ring"
        data-diff-added={stats.added}
        data-diff-removed={stats.removed}
        data-wrap={wrapLines ? 'true' : 'false'}
        role="region"
        tabIndex={0}
      >
        {diff.isBinary ? (
          <p className="px-3 py-2.5 text-xs text-text-tertiary">
            Binary file diff is not available.
          </p>
        ) : lines.length === 0 ? (
          <p className="px-3 py-2.5 text-xs text-text-tertiary">No textual diff available.</p>
        ) : (
          <pre
            className={cn(
              'm-0 py-1.5 font-mono text-xs leading-[19px]',
              wrapLines ? 'w-full min-w-0' : 'w-max min-w-full'
            )}
          >
            {lines.map((line, index) => {
              if (line.kind === 'hunk') {
                return (
                  <span
                    className="block min-h-[19px] bg-code-header/80 px-3 text-[11px] leading-[19px] font-medium text-text-tertiary"
                    data-diff-kind="hunk"
                    key={index}
                  >
                    {line.content}
                  </span>
                )
              }
              if (line.kind === 'note') {
                return (
                  <span
                    className="block min-h-[19px] px-3 text-[11px] leading-[19px] text-text-tertiary"
                    data-diff-kind="note"
                    key={index}
                  >
                    {line.content}
                  </span>
                )
              }
              const rowTokens = activeTokenLines?.[index]
              const completeTokens = tokensMatchLine(rowTokens, line.content)
                ? rowTokens
                : undefined

              return (
                <span
                  className={cn(
                    'grid grid-cols-[2.5rem_2.5rem_1.25rem_minmax(0,1fr)] pr-4',
                    line.kind === 'added' && 'bg-(--chat-diff-added-surface) text-foreground',
                    line.kind === 'removed' && 'bg-(--chat-diff-removed-surface) text-foreground',
                    line.kind === 'context' && 'text-foreground/90'
                  )}
                  data-diff-kind={line.kind}
                  key={index}
                >
                  <span
                    aria-hidden="true"
                    className="min-h-[19px] select-none pr-2 pl-2 text-right font-mono text-[11px] leading-[19px] text-text-tertiary/65 tabular-nums"
                    data-old-line={line.oldLineNumber ?? undefined}
                  >
                    {line.oldLineNumber ?? ''}
                  </span>
                  <span
                    aria-hidden="true"
                    className="min-h-[19px] select-none border-r border-border-hairline/70 pr-2 text-right font-mono text-[11px] leading-[19px] text-text-tertiary/65 tabular-nums"
                    data-new-line={line.newLineNumber ?? undefined}
                  >
                    {line.newLineNumber ?? ''}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'min-h-[19px] select-none text-center leading-[19px]',
                      line.kind === 'added' && 'text-(--chat-diff-added)',
                      line.kind === 'removed' && 'text-(--chat-diff-removed)',
                      line.kind === 'context' && 'text-text-tertiary'
                    )}
                  >
                    {line.marker}
                  </span>
                  <span
                    className={cn(
                      'min-h-[19px] leading-[19px]',
                      wrapLines ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'
                    )}
                  >
                    {completeTokens
                      ? completeTokens.map((token, tokenIndex) => (
                          <span
                            className="text-(--shiki-light) dark:text-(--shiki-dark)"
                            data-code-token
                            key={`${tokenIndex}-${token.content}`}
                            style={token.htmlStyle}
                          >
                            {token.content}
                          </span>
                        ))
                      : line.content || ' '}
                  </span>
                </span>
              )
            })}
          </pre>
        )}
      </div>
    </div>
  )
}

function GitChangedFileRow({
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

        <div className="flex shrink-0 items-center gap-1.5 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 motion-reduce:transition-none">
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
          className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-0.5 pl-3 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-reduce:transition-none"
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
}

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

function ChangesTab({
  projectId,
  projectRootPath,
  messages,
  activity,
  isResponding = false,
  onSelectFile
}: ChangesTabProps): React.JSX.Element {
  const [scope, setScope] = React.useState<ChangesScope>('chat')
  const [wrapLines, setWrapLines] = React.useState(false)
  const [toggledChatPaths, setToggledChatPaths] = React.useState<ReadonlyMap<string, boolean>>(
    () => new Map()
  )
  const [gitState, setGitState] = React.useState<GitChangesState>(IDLE_GIT_STATE)
  const [gitRefreshNonce, setGitRefreshNonce] = React.useState(0)
  const [scopedExpandedGit, setScopedExpandedGit] = React.useState<ScopedPathSet>({
    projectId: null,
    paths: new Set()
  })
  const [gitDiffCache, setGitDiffCache] = React.useState<ReadonlyMap<string, GitDiffEntryState>>(
    () => new Map()
  )
  const [diffRetryNonce, setDiffRetryNonce] = React.useState(0)

  const gitRequestIdRef = React.useRef(0)
  const inFlightGitRef = React.useRef<InFlightGitChanges | null>(null)
  const prevRespondingRef = React.useRef(isResponding)
  const startedDiffKeysRef = React.useRef<Set<string>>(new Set())
  const activeDiffEpochRef = React.useRef('')
  const isMountedRef = React.useRef(true)

  const resolvedActivity = React.useMemo(
    () => activity ?? extractChatFileActivity(messages, projectRootPath),
    [activity, messages, projectRootPath]
  )

  const activeGitState: GitChangesState =
    projectId && gitState.projectId === projectId ? gitState : IDLE_GIT_STATE

  const expandedGitPaths = React.useMemo(
    (): ReadonlySet<string> =>
      projectId && scopedExpandedGit.projectId === projectId
        ? scopedExpandedGit.paths
        : EMPTY_STRING_SET,
    [projectId, scopedExpandedGit]
  )

  const diffEpoch = `${projectId ?? ''}:${gitRefreshNonce}`

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    activeDiffEpochRef.current = diffEpoch
    startedDiffKeysRef.current.clear()
  }, [diffEpoch])

  React.useEffect(() => {
    const wasResponding = prevRespondingRef.current
    prevRespondingRef.current = isResponding
    if (wasResponding && !isResponding && scope === 'git' && projectId) {
      queueMicrotask(() => {
        setGitRefreshNonce((prev) => prev + 1)
      })
    }
  }, [isResponding, projectId, scope])

  React.useEffect(() => {
    if (scope !== 'git' || !projectId) return

    const gitChangesApi = window.api?.workspaces?.gitChanges
    if (!gitChangesApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setGitState({
          projectId,
          status: 'error',
          message: 'Workspace git inspector is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++gitRequestIdRef.current
    const dedupKey = `${projectId}:${gitRefreshNonce}`

    let requestPromise: Promise<WorkspaceGitChanges>
    if (inFlightGitRef.current?.key === dedupKey) {
      requestPromise = inFlightGitRef.current.promise
    } else {
      requestPromise = gitChangesApi(projectId)
      inFlightGitRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightGitRef.current?.promise === requestPromise) {
          inFlightGitRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== gitRequestIdRef.current) return
      setGitState((prev) => {
        if (prev.status === 'ready' && prev.projectId === projectId) {
          return { ...prev, isRefreshing: true }
        }
        return { projectId, status: 'loading' }
      })
    })

    const run = async (): Promise<void> => {
      try {
        const result = await requestPromise
        if (cancelled || requestId !== gitRequestIdRef.current) return
        setGitState({
          projectId,
          status: 'ready',
          data: result,
          isRefreshing: false
        })
      } catch (error) {
        if (cancelled || requestId !== gitRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not inspect Git working tree changes.'
        setGitState({ projectId, status: 'error', message })
      }
    }

    void run()

    return () => {
      cancelled = true
    }
  }, [gitRefreshNonce, projectId, scope])

  React.useEffect(() => {
    if (scope !== 'git' || !projectId || expandedGitPaths.size === 0) return

    const gitFileDiffApi = window.api?.workspaces?.gitFileDiff
    const epochAtStart = diffEpoch

    for (const filePath of expandedGitPaths) {
      const cacheKey = `${epochAtStart}:${filePath}`
      if (startedDiffKeysRef.current.has(cacheKey)) continue
      startedDiffKeysRef.current.add(cacheKey)

      if (!gitFileDiffApi) {
        queueMicrotask(() => {
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'error', message: 'Git diff preview is unavailable.' })
            return next
          })
        })
        continue
      }

      queueMicrotask(() => {
        if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
        setGitDiffCache((prev) => {
          const next = new Map(prev)
          next.set(cacheKey, { status: 'loading' })
          return next
        })
      })

      const runDiff = async (): Promise<void> => {
        try {
          const diff = await gitFileDiffApi({ projectId, relativePath: filePath })
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'ready', data: diff })
            return next
          })
        } catch (error) {
          if (!isMountedRef.current || activeDiffEpochRef.current !== epochAtStart) return
          const message =
            error instanceof Error && error.message.trim()
              ? error.message
              : 'Could not load file diff.'
          setGitDiffCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, { status: 'error', message })
            return next
          })
        }
      }

      void runDiff()
    }
  }, [diffEpoch, diffRetryNonce, expandedGitPaths, projectId, scope])

  const handleScopeChange = React.useCallback((nextValue: string): void => {
    if (nextValue === 'chat' || nextValue === 'git') {
      setScope(nextValue)
    }
  }, [])

  const handleToggleChatFile = React.useCallback(
    (path: string): void => {
      setToggledChatPaths((prev) => {
        const next = new Map(prev)
        const currentIndex = resolvedActivity.editedFiles.findIndex((item) => item.path === path)
        const currentOpen = prev.get(path) ?? currentIndex === 0
        next.set(path, !currentOpen)
        return next
      })
    },
    [resolvedActivity.editedFiles]
  )

  const handleToggleGitFile = React.useCallback(
    (path: string): void => {
      if (!projectId) return
      setScopedExpandedGit((prev) => {
        const base = prev.projectId === projectId ? prev.paths : new Set<string>()
        const next = new Set(base)
        if (next.has(path)) {
          next.delete(path)
        } else {
          next.add(path)
        }
        return { projectId, paths: next }
      })
    },
    [projectId]
  )

  const handleRefreshGit = React.useCallback((): void => {
    if (!projectId) return
    inFlightGitRef.current = null
    setGitRefreshNonce((prev) => prev + 1)
  }, [projectId])

  const handleRetryGitDiff = React.useCallback(
    (filePath: string): void => {
      const cacheKey = `${diffEpoch}:${filePath}`
      startedDiffKeysRef.current.delete(cacheKey)
      setDiffRetryNonce((prev) => prev + 1)
    },
    [diffEpoch]
  )

  const gitFiles = React.useMemo(
    () =>
      activeGitState.status === 'ready' && activeGitState.data.isGitRepo
        ? activeGitState.data.files
        : [],
    [activeGitState]
  )

  const gitStatsByPath = React.useMemo((): ReadonlyMap<string, DiffLineCounts> => {
    const map = new Map<string, DiffLineCounts>()
    for (const file of gitFiles) {
      const entry = gitDiffCache.get(`${diffEpoch}:${file.path}`)
      if (entry?.status === 'ready' && !entry.data.isBinary) {
        map.set(file.path, countDiffTextStats(entry.data.diff))
      }
    }
    return map
  }, [diffEpoch, gitDiffCache, gitFiles])

  const gitTotals = React.useMemo((): DiffLineCounts => {
    let added = 0
    let removed = 0
    for (const stats of gitStatsByPath.values()) {
      added += stats.added
      removed += stats.removed
    }
    return { added, removed }
  }, [gitStatsByPath])

  const gitDirtyCount =
    activeGitState.status === 'ready' && activeGitState.data.isGitRepo
      ? activeGitState.data.files.length
      : null
  const isGitBusy =
    activeGitState.status === 'loading' ||
    (activeGitState.status === 'ready' && activeGitState.isRefreshing)
  const chatEditedCount = resolvedActivity.editedFiles.length

  const allChatExpanded =
    chatEditedCount > 0 &&
    resolvedActivity.editedFiles.every(
      (file, index) => toggledChatPaths.get(file.path) ?? index === 0
    )
  const allGitExpanded =
    gitFiles.length > 0 && gitFiles.every((file) => expandedGitPaths.has(file.path))
  const hasVisibleFiles = scope === 'chat' ? chatEditedCount > 0 : gitFiles.length > 0
  const allCurrentExpanded = scope === 'chat' ? allChatExpanded : allGitExpanded

  const handleToggleAllExpanded = React.useCallback((): void => {
    if (scope === 'chat') {
      const nextExpanded = !allChatExpanded
      setToggledChatPaths(() => {
        const next = new Map<string, boolean>()
        for (const file of resolvedActivity.editedFiles) {
          next.set(file.path, nextExpanded)
        }
        return next
      })
      return
    }
    if (!projectId) return
    setScopedExpandedGit({
      projectId,
      paths: allGitExpanded ? new Set() : new Set(gitFiles.map((file) => file.path))
    })
  }, [allChatExpanded, allGitExpanded, gitFiles, projectId, resolvedActivity.editedFiles, scope])

  return (
    <Tabs
      className="flex min-h-0 flex-1 flex-col gap-0 bg-surface-primary"
      ink={false}
      onValueChange={handleScopeChange}
      value={scope}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-2.5">
        <TabsList className="h-7 min-w-0 shrink-0 p-0.5" ink={false} variant="segmented">
          <TabsTrigger className="h-6 px-2 text-xs" ink={false} value="chat">
            <span>This chat</span>
            {chatEditedCount > 0 ? (
              <span className="text-[11px] tabular-nums text-text-tertiary">{chatEditedCount}</span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger className="h-6 px-2 text-xs" ink={false} value="git">
            <span>Git</span>
            {gitDirtyCount !== null && gitDirtyCount > 0 ? (
              <span className="text-[11px] tabular-nums text-text-tertiary">{gitDirtyCount}</span>
            ) : null}
          </TabsTrigger>
        </TabsList>

        <div className="flex min-w-0 items-center gap-1">
          {scope === 'chat' ? (
            chatEditedCount > 0 ? (
              <span
                aria-label={`${chatEditedCount} ${chatEditedCount === 1 ? 'file' : 'files'} changed, ${resolvedActivity.totalAdded} additions, ${resolvedActivity.totalRemoved} deletions`}
                className="mr-0.5 flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums"
              >
                <span className="text-(--chat-diff-added)">+{resolvedActivity.totalAdded}</span>
                <span className="text-(--chat-diff-removed)">-{resolvedActivity.totalRemoved}</span>
              </span>
            ) : null
          ) : (
            <>
              {activeGitState.status === 'ready' && activeGitState.data.isGitRepo ? (
                <span
                  className="flex min-w-0 items-center gap-1 text-[11px] text-text-tertiary"
                  title={activeGitState.data.branch ?? 'Detached HEAD'}
                >
                  <GitBranchIcon aria-hidden="true" className="size-3 shrink-0" />
                  <span className="truncate font-mono">
                    {activeGitState.data.branch ?? 'Detached HEAD'}
                  </span>
                </span>
              ) : null}
              {gitTotals.added > 0 || gitTotals.removed > 0 ? (
                <span
                  aria-label={`Loaded git diffs: ${gitTotals.added} additions, ${gitTotals.removed} deletions`}
                  className="ml-0.5 flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums"
                >
                  <span className="text-(--chat-diff-added)">+{gitTotals.added}</span>
                  <span className="text-(--chat-diff-removed)">-{gitTotals.removed}</span>
                </span>
              ) : null}
            </>
          )}

          {hasVisibleFiles ? (
            <>
              <IconTooltipButton
                className="size-6 shrink-0 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
                icon={
                  allCurrentExpanded ? (
                    <ChevronsDownUpIcon aria-hidden="true" className="size-3" />
                  ) : (
                    <ChevronsUpDownIcon aria-hidden="true" className="size-3" />
                  )
                }
                ink={false}
                label={allCurrentExpanded ? 'Collapse all diffs' : 'Expand all diffs'}
                onClick={handleToggleAllExpanded}
                size="icon-xs"
                tooltip={allCurrentExpanded ? 'Collapse all' : 'Expand all'}
                type="button"
              />
              <IconTooltipButton
                aria-pressed={wrapLines}
                className="size-6 shrink-0 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
                icon={<WrapTextIcon aria-hidden="true" className="size-3" />}
                ink={false}
                label={wrapLines ? 'Disable word wrap' : 'Toggle word wrap'}
                onClick={() => setWrapLines((prev) => !prev)}
                size="icon-xs"
                tooltip={wrapLines ? 'Disable word wrap' : 'Wrap lines'}
                type="button"
              />
            </>
          ) : null}

          {scope === 'git' && projectId ? (
            <IconTooltipButton
              className="size-6 shrink-0 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              disabled={isGitBusy}
              icon={
                <RefreshCwIcon
                  aria-hidden="true"
                  className={cn('size-3', isGitBusy && 'animate-spin motion-reduce:animate-none')}
                />
              }
              ink={false}
              label="Refresh git changes"
              onClick={handleRefreshGit}
              size="icon-xs"
              tooltip="Refresh git changes"
              type="button"
            />
          ) : null}
        </div>
      </div>

      <TabsContent className="min-h-0 flex-1 overflow-y-auto" value="chat">
        {chatEditedCount === 0 ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            <FileDiffIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            <p className="text-[13px] font-medium text-text-primary">
              No file changes in this chat yet
            </p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              Files created or edited in this conversation appear here with inline diffs.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border-hairline border-b border-border-hairline">
            {resolvedActivity.editedFiles.map((file, index) => {
              const isExpanded = toggledChatPaths.get(file.path) ?? index === 0
              return (
                <ChatEditedFileRow
                  file={file}
                  isExpanded={isExpanded}
                  key={file.path}
                  onSelectFile={onSelectFile}
                  onToggle={handleToggleChatFile}
                  projectId={projectId}
                  projectRootPath={projectRootPath}
                  wrapLines={wrapLines}
                />
              )
            })}
          </ul>
        )}
      </TabsContent>

      <TabsContent className="min-h-0 flex-1 overflow-y-auto" value="git">
        {!projectId ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            <GitBranchIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            <p className="text-[13px] font-medium text-text-primary">No workspace bound</p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              Bind a workspace to inspect Git working tree changes.
            </p>
          </div>
        ) : activeGitState.status === 'idle' || activeGitState.status === 'loading' ? (
          <GitLoadingSkeleton />
        ) : activeGitState.status === 'error' ? (
          <div className="flex min-h-full flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
            <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
            <p className="text-[13px] font-medium text-text-primary">
              Could not inspect Git changes
            </p>
            <p className="max-w-xs text-xs text-text-tertiary">{activeGitState.message}</p>
            <Button
              ink={false}
              onClick={handleRefreshGit}
              size="xs"
              type="button"
              variant="outline"
            >
              Retry
            </Button>
          </div>
        ) : !activeGitState.data.isGitRepo ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            <GitBranchIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            <p className="text-[13px] font-medium text-text-primary">Not a Git repository</p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              This workspace is not a Git repository.
            </p>
          </div>
        ) : activeGitState.data.files.length === 0 ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            <CheckIcon aria-hidden="true" className="mb-2.5 size-5 text-success/80" />
            <p className="text-[13px] font-medium text-text-primary">Working tree clean.</p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              No modified or untracked files in this workspace.
            </p>
          </div>
        ) : (
          <div>
            {activeGitState.data.truncated ? (
              <div className="flex items-center gap-1.5 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
                <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
                <span>
                  Showing first {activeGitState.data.files.length} changed files; additional working
                  tree entries were omitted.
                </span>
              </div>
            ) : null}

            <ul className="divide-y divide-border-hairline border-b border-border-hairline">
              {activeGitState.data.files.map((file) => {
                const isExpanded = expandedGitPaths.has(file.path)
                const diffKey = `${diffEpoch}:${file.path}`
                return (
                  <GitChangedFileRow
                    diffState={gitDiffCache.get(diffKey)}
                    diffStats={gitStatsByPath.get(file.path) ?? null}
                    file={file}
                    isExpanded={isExpanded}
                    key={file.path}
                    onRetryDiff={handleRetryGitDiff}
                    onSelectFile={onSelectFile}
                    onToggle={handleToggleGitFile}
                    wrapLines={wrapLines}
                  />
                )
              })}
            </ul>
          </div>
        )}
      </TabsContent>
    </Tabs>
  )
}

export { ChangesTab, type ChangesTabProps }
