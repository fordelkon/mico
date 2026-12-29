import { Button, IconTooltipButton, Input, Skeleton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { WorkspaceFileEntry } from '@shared/ipc/schemas/workspace-inspector'
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { type ChatFileTouchKind, splitDisplayPath } from './chat-file-activity'
import { FileTypeIcon } from './file-type-icon'
import type { FilesFilterMode, TreeState } from './use-files-tab'

type TouchKindGlyphMeta = {
  readonly glyph: 'A' | 'M' | 'R'
  readonly label: string
  readonly colorClass: string
}

const TOUCH_KIND_META = {
  created: { glyph: 'A', label: 'Created in chat', colorClass: 'text-success' },
  edited: { glyph: 'M', label: 'Edited in chat', colorClass: 'text-warning' },
  read: { glyph: 'R', label: 'Read in chat', colorClass: 'text-text-tertiary' }
} as const satisfies Record<ChatFileTouchKind, TouchKindGlyphMeta>

function renderIndentGuides(depth: number): React.JSX.Element[] | null {
  if (depth <= 0) return null
  const guides: React.JSX.Element[] = []
  for (let level = 0; level < depth; level += 1) {
    guides.push(
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 w-px bg-border-hairline"
        key={level}
        style={{ left: `${level * 12 + 12}px` }}
      />
    )
  }
  return guides
}

function TreeLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-1.5 p-2" role="status">
      <span className="sr-only">Loading workspace files…</span>
      <Skeleton className="h-6 w-3/4 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-5/6 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-2/3 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-4/5 rounded-md motion-reduce:animate-none" />
    </div>
  )
}

const LARGE_TREE_ROW_THRESHOLD = 200

const FileTreeDirectoryRow = React.memo(function FileTreeDirectoryRow({
  entry,
  expanded,
  isFlatListMode,
  useContentVisibility,
  onToggleDirectory,
  onFocusTreePath
}: {
  readonly entry: WorkspaceFileEntry
  readonly expanded: boolean
  readonly isFlatListMode: boolean
  readonly useContentVisibility: boolean
  readonly onToggleDirectory: (entry: WorkspaceFileEntry) => void
  readonly onFocusTreePath: (path: string) => void
}): React.JSX.Element {
  return (
    <li
      aria-expanded={expanded}
      aria-level={isFlatListMode ? 1 : entry.depth + 1}
      className={
        useContentVisibility
          ? '[content-visibility:auto] [contain-intrinsic-size:auto_28px]'
          : undefined
      }
      role="treeitem"
    >
      <button
        aria-expanded={expanded}
        className="relative flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
        data-tree-path={entry.path}
        onClick={() => onToggleDirectory(entry)}
        onFocus={() => onFocusTreePath(entry.path)}
        style={{ paddingLeft: `${entry.depth * 12 + 6}px` }}
        type="button"
      >
        {renderIndentGuides(entry.depth)}
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            'size-3 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
            expanded && 'rotate-90'
          )}
        />
        {expanded ? (
          <FolderOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
        ) : (
          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
      </button>
    </li>
  )
})

const FileTreeFileRow = React.memo(function FileTreeFileRow({
  entry,
  isSelectedFile,
  isFlatListMode,
  touchKind,
  useContentVisibility,
  onSelectFilePath,
  onFocusTreePath
}: {
  readonly entry: WorkspaceFileEntry
  readonly isSelectedFile: boolean
  readonly isFlatListMode: boolean
  readonly touchKind: ChatFileTouchKind | undefined
  readonly useContentVisibility: boolean
  readonly onSelectFilePath: (path: string) => void
  readonly onFocusTreePath: (path: string) => void
}): React.JSX.Element {
  const touchMeta = touchKind ? TOUCH_KIND_META[touchKind] : null
  const split = isFlatListMode ? splitDisplayPath(entry.path) : null

  return (
    <li
      aria-level={isFlatListMode ? 1 : entry.depth + 1}
      aria-selected={isSelectedFile}
      className={
        useContentVisibility
          ? '[content-visibility:auto] [contain-intrinsic-size:auto_28px]'
          : undefined
      }
      role="treeitem"
    >
      <button
        aria-current={isSelectedFile ? 'true' : undefined}
        className={cn(
          'relative flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
          isSelectedFile
            ? 'bg-surface-active text-text-primary'
            : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
        )}
        data-tree-path={entry.path}
        onClick={() => onSelectFilePath(entry.path)}
        onFocus={() => onFocusTreePath(entry.path)}
        style={{
          paddingLeft: isFlatListMode ? '8px' : `${entry.depth * 12 + 24}px`
        }}
        type="button"
      >
        {isFlatListMode ? null : renderIndentGuides(entry.depth)}
        <FileTypeIcon fileName={split ? split.fileName : entry.name} />
        {split && split.directory ? (
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              className="max-w-[65%] shrink-0 truncate font-medium text-text-primary"
              title={entry.path}
            >
              {split.fileName}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary"
              title={split.directory}
            >
              {split.directory}
            </span>
          </span>
        ) : (
          <span
            className="min-w-0 flex-1 truncate font-medium text-text-primary"
            title={entry.path}
          >
            {split ? split.fileName : entry.name}
          </span>
        )}
        {touchMeta ? (
          <span
            aria-label={touchMeta.label}
            className={cn(
              'shrink-0 px-1 font-mono text-[11px] font-medium tabular-nums',
              touchMeta.colorClass
            )}
            title={touchMeta.label}
          >
            {touchMeta.glyph}
          </span>
        ) : null}
      </button>
    </li>
  )
})

type FilesTreePaneProps = {
  className?: string
  treeListRef: React.RefObject<HTMLUListElement | null>
  searchQuery: string
  trimmedQuery: string
  filterMode: FilesFilterMode
  touchedMatchCount: number
  isTreeBusy: boolean
  isFlatListMode: boolean
  activeTreeState: TreeState
  entriesCount: number
  visibleEntries: readonly WorkspaceFileEntry[]
  focusedTreePath?: string | null
  normalizedSelectedPath: string | null
  normalizedTouchedMap: ReadonlyMap<string, ChatFileTouchKind>
  isDirectoryExpanded: (entry: WorkspaceFileEntry) => boolean
  onSearchQueryChange: (value: string) => void
  onToggleTouchedFilter: () => void
  onRefresh: () => void
  onTreeKeyDown: (event: React.KeyboardEvent<HTMLUListElement>) => void
  onToggleDirectory: (entry: WorkspaceFileEntry) => void
  onSelectFilePath: (path: string) => void
  onFocusTreePath: (path: string) => void
}

const FilesTreePane = React.memo(function FilesTreePane({
  className,
  treeListRef,
  searchQuery,
  trimmedQuery,
  filterMode,
  touchedMatchCount,
  isTreeBusy,
  isFlatListMode,
  activeTreeState,
  entriesCount,
  visibleEntries,
  focusedTreePath,
  normalizedSelectedPath,
  normalizedTouchedMap,
  isDirectoryExpanded,
  onSearchQueryChange,
  onToggleTouchedFilter,
  onRefresh,
  onTreeKeyDown,
  onToggleDirectory,
  onSelectFilePath,
  onFocusTreePath
}: FilesTreePaneProps): React.JSX.Element {
  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border-hairline px-2.5">
        <div className="relative min-w-0 flex-1">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-text-tertiary"
          />
          <Input
            aria-label="Search workspace files"
            maxLength={1024}
            className="h-7 border-transparent bg-surface-well/70 pr-6 pl-7 text-xs shadow-none placeholder:text-text-tertiary hover:bg-surface-well focus-visible:border-border-default focus-visible:bg-surface-primary"
            ink={false}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder="Filter files..."
            type="text"
            value={searchQuery}
          />
          {searchQuery.length > 0 ? (
            <button
              aria-label="Clear file search"
              className="absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
              onClick={() => onSearchQueryChange('')}
              type="button"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          ) : null}
        </div>

        <button
          aria-pressed={filterMode === 'touched'}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
          onClick={onToggleTouchedFilter}
          type="button"
        >
          <span>Touched</span>
          {touchedMatchCount > 0 ? (
            <span className="text-[11px] tabular-nums text-text-tertiary">{touchedMatchCount}</span>
          ) : null}
        </button>

        <IconTooltipButton
          className="size-6 shrink-0 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
          disabled={isTreeBusy}
          icon={
            <RefreshCwIcon
              aria-hidden="true"
              className={cn('size-3', isTreeBusy && 'animate-spin motion-reduce:animate-none')}
            />
          }
          ink={false}
          label="Refresh files"
          onClick={onRefresh}
          size="icon-xs"
          tooltip="Refresh files"
          type="button"
        />
      </div>

      {activeTreeState.status === 'ready' && activeTreeState.data.truncated ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
          <span>
            {isFlatListMode
              ? `Showing the first ${entriesCount} matches. Refine your search.`
              : 'Partial tree. Search to include deeper folders and files outside this list.'}
          </span>
        </div>
      ) : null}

      <div
        aria-label="Workspace file tree"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {activeTreeState.status === 'idle' || activeTreeState.status === 'loading' ? (
          <TreeLoadingSkeleton />
        ) : activeTreeState.status === 'error' ? (
          <div className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
            <p className="text-[13px] font-medium text-text-primary">Could not load files</p>
            <p className="max-w-xs text-xs text-text-tertiary">{activeTreeState.message}</p>
            <Button ink={false} onClick={onRefresh} size="xs" type="button" variant="outline">
              Retry
            </Button>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            {trimmedQuery ? (
              <SearchIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            ) : (
              <FolderTreeIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            )}
            <p className="text-[13px] font-medium text-text-primary">
              {trimmedQuery
                ? 'No matching files'
                : filterMode === 'touched'
                  ? 'No touched files yet'
                  : 'Empty workspace'}
            </p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              {trimmedQuery
                ? 'Try a different filename or clear the search filter.'
                : filterMode === 'touched'
                  ? 'Files created, edited, or read in this chat appear here.'
                  : 'This workspace has no files to display.'}
            </p>
          </div>
        ) : (
          <ul ref={treeListRef} aria-label="Workspace files" role="tree" onKeyDown={onTreeKeyDown}>
            {visibleEntries.map((entry) => {
              const isLargeTree = visibleEntries.length > LARGE_TREE_ROW_THRESHOLD
              const isPinnedRow =
                entry.path === normalizedSelectedPath || entry.path === focusedTreePath
              const useContentVisibility = isLargeTree && !isPinnedRow

              if (entry.kind === 'directory') {
                return (
                  <FileTreeDirectoryRow
                    entry={entry}
                    expanded={isDirectoryExpanded(entry)}
                    isFlatListMode={isFlatListMode}
                    key={entry.path}
                    useContentVisibility={useContentVisibility}
                    onFocusTreePath={onFocusTreePath}
                    onToggleDirectory={onToggleDirectory}
                  />
                )
              }

              return (
                <FileTreeFileRow
                  entry={entry}
                  isFlatListMode={isFlatListMode}
                  isSelectedFile={entry.path === normalizedSelectedPath}
                  key={entry.path}
                  touchKind={normalizedTouchedMap.get(entry.path)}
                  useContentVisibility={useContentVisibility}
                  onFocusTreePath={onFocusTreePath}
                  onSelectFilePath={onSelectFilePath}
                />
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
})

export { FilesTreePane }
