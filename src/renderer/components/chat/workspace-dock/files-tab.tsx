import { FolderTreeIcon } from 'lucide-react'
import * as React from 'react'
import type { ChatFileTouchKind } from './chat-file-activity'
import { FilesPreviewPane } from './files-preview-pane'
import { FilesTreePane } from './files-tree-pane'
import { SPLIT_VIEW_WIDTH_THRESHOLD, useFilesTab } from './use-files-tab'

type FilesTabProps = {
  projectId: string | null
  projectRootPath?: string | null
  touchedPaths: ReadonlyMap<string, ChatFileTouchKind>
  selectedFilePath: string | null
  onSelectFilePath: (path: string | null) => void
  isResponding?: boolean
  onOpenExternalFile?: (relativePath: string) => void
  externalEditorLabel?: string
  dockWidth?: number
}

const FilesTab = React.memo(function FilesTab({
  projectId,
  projectRootPath,
  touchedPaths,
  selectedFilePath,
  onSelectFilePath,
  isResponding = false,
  onOpenExternalFile,
  externalEditorLabel,
  dockWidth
}: FilesTabProps): React.JSX.Element {
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const treeListRef = React.useRef<HTMLUListElement | null>(null)

  const controller = useFilesTab({
    projectId,
    projectRootPath,
    touchedPaths,
    selectedFilePath,
    onSelectFilePath,
    isResponding,
    dockWidth,
    rootRef,
    treeListRef
  })

  const { setFilterMode, setWrapLines } = controller
  const handleToggleTouchedFilter = React.useCallback((): void => {
    setFilterMode((prev) => (prev === 'touched' ? 'all' : 'touched'))
  }, [setFilterMode])
  const handleToggleWrapLines = React.useCallback((): void => {
    setWrapLines((prev) => !prev)
  }, [setWrapLines])

  if (!projectId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <FolderTreeIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">No workspace bound</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Bind a workspace to browse project files.
        </p>
      </div>
    )
  }

  const isTreeBusy =
    controller.activeTreeState.status === 'loading' ||
    (controller.activeTreeState.status === 'ready' && controller.activeTreeState.isRefreshing)

  const treePane = (className?: string): React.JSX.Element => (
    <FilesTreePane
      activeTreeState={controller.activeTreeState}
      className={className}
      entriesCount={controller.entries.length}
      filterMode={controller.filterMode}
      focusedTreePath={controller.focusedTreePath}
      isDirectoryExpanded={controller.isDirectoryExpanded}
      isFlatListMode={controller.isFlatListMode}
      isTreeBusy={isTreeBusy}
      normalizedSelectedPath={controller.normalizedSelectedPath}
      normalizedTouchedMap={controller.normalizedTouchedMap}
      onFocusTreePath={controller.setFocusedTreePath}
      onRefresh={controller.handleRefresh}
      onSearchQueryChange={controller.setSearchQuery}
      onSelectFilePath={onSelectFilePath}
      onToggleDirectory={controller.handleToggleDirectory}
      onToggleTouchedFilter={handleToggleTouchedFilter}
      onTreeKeyDown={controller.handleTreeKeyDown}
      searchQuery={controller.searchQuery}
      touchedMatchCount={controller.touchedMatchCount}
      treeListRef={treeListRef}
      trimmedQuery={controller.trimmedQuery}
      visibleEntries={controller.visibleEntries}
    />
  )

  const previewPane = (showBackButton: boolean): React.JSX.Element => (
    <FilesPreviewPane
      activePreviewKey={controller.activePreviewKey}
      activePreviewState={controller.activePreviewState}
      contentCopyFeedback={controller.contentCopyFeedback}
      externalEditorLabel={externalEditorLabel}
      findOpen={controller.findOpen}
      normalizedSelectedPath={controller.normalizedSelectedPath}
      onClosePreview={controller.handleClosePreview}
      onCopyContent={controller.handleCopyContent}
      onCopyPath={controller.handleCopyPath}
      onFindOpenChange={controller.handleFindOpenChange}
      onOpenExternalFile={onOpenExternalFile}
      onRetryPreview={controller.handleRetryPreview}
      onToggleWrapLines={handleToggleWrapLines}
      pathCopyFeedback={controller.pathCopyFeedback}
      showBackButton={showBackButton}
      wrapLines={controller.wrapLines}
    />
  )

  // Adaptive Split View (>= 600px): persistent 210px file tree + right code viewer.
  if (controller.isSplitLayout) {
    return (
      <div ref={rootRef} className="flex min-h-0 flex-1 overflow-hidden" data-layout="split">
        {treePane('w-[210px] shrink-0 border-r border-border-hairline')}
        {previewPane(false)}
      </div>
    )
  }

  // Push Mode (< 600px): full-height Read Mode or Browse Mode.
  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col overflow-hidden" data-layout="push">
      {controller.normalizedSelectedPath !== null ? previewPane(true) : treePane('flex-1')}
    </div>
  )
})

export { FilesTab, type FilesTabProps, SPLIT_VIEW_WIDTH_THRESHOLD }
