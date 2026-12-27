import { Button, IconTooltipButton, Tabs, TabsContent, TabsList, TabsTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FileDiffIcon,
  GitBranchIcon,
  RefreshCwIcon,
  WrapTextIcon
} from 'lucide-react'
import * as React from 'react'
import type { MicoUIMessage } from '../../../types/chat'
import { ChatEditedFileRow, GitChangedFileRow, GitLoadingSkeleton } from './changes-file-rows'
import { type ChatFileActivity, extractChatFileActivity } from './chat-file-activity'
import { useGitChanges } from './use-git-changes'

type ChangesScope = 'chat' | 'git'

type ChangesTabProps = {
  projectId: string | null
  projectRootPath?: string | null
  messages: readonly MicoUIMessage[]
  activity?: ChatFileActivity
  isResponding?: boolean
  onSelectFile?: (relativePath: string) => void
}

const ChangesTab = React.memo(function ChangesTab({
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

  const resolvedActivity = React.useMemo(
    () => activity ?? extractChatFileActivity(messages, projectRootPath),
    [activity, messages, projectRootPath]
  )

  const git = useGitChanges({
    projectId,
    active: scope === 'git',
    isResponding
  })

  const handleScopeChange = React.useCallback((nextValue: string): void => {
    if (nextValue === 'chat' || nextValue === 'git') setScope(nextValue)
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

  const {
    activeGitState,
    diffEpoch,
    expandedGitPaths,
    gitDiffCache,
    gitFiles,
    gitStatsByPath,
    gitTotals
  } = git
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
    git.setAllExpanded(allGitExpanded ? new Set() : new Set(gitFiles.map((file) => file.path)))
  }, [allChatExpanded, allGitExpanded, git, gitFiles, resolvedActivity.editedFiles, scope])

  return (
    <Tabs
      className="flex min-h-0 flex-1 flex-col gap-0"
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
                  <span className="text-text-tertiary">Loaded</span>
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
              onClick={git.handleRefreshGit}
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
              onClick={git.handleRefreshGit}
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
            <CheckIcon aria-hidden="true" className="size-5 text-success/80" />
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
                    onRetryDiff={git.handleRetryGitDiff}
                    onSelectFile={onSelectFile}
                    onToggle={git.handleToggleGitFile}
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
})

export { ChangesTab, type ChangesTabProps }
