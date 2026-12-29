import { isActiveSubagentState, type SubagentRunRecord } from '@mico/protocol'
import { Alert, Badge, Button, IconTooltipButton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type {
  AgentsMergeWorktreeResponse,
  AgentsWorktreeDiffFile,
  AgentsWorktreeDiffResponse
} from '@shared/ipc/schemas/agents'
import type { WorkspaceGitFileDiff } from '@shared/ipc/schemas/workspace-inspector'
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  GitBranchIcon,
  GitMergeIcon,
  RefreshCwIcon,
  Trash2Icon,
  WrapTextIcon
} from 'lucide-react'
import * as React from 'react'
import { SubagentWorkingDots } from '../subagent-status-glyph'
import { splitDisplayPath } from './chat-file-activity'
import { FileTypeIcon } from './file-type-icon'
import { countUnifiedDiffLines, parseUnifiedDiffLines } from './git-diff-parser'
import { UnifiedGitDiffView } from './unified-git-diff-view'
import { formatWorktreeStateLabel } from './use-agents-tab'

const WORKTREE_FILE_STATUS_META = {
  added: { glyph: 'A', label: 'Added', colorClass: 'text-success' },
  modified: { glyph: 'M', label: 'Modified', colorClass: 'text-warning' },
  deleted: { glyph: 'D', label: 'Deleted', colorClass: 'text-destructive' }
} as const satisfies Record<
  AgentsWorktreeDiffFile['status'],
  { readonly glyph: string; readonly label: string; readonly colorClass: string }
>

function extractDiffHeaderPath(line: string): string | null {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
  if (!match) return null
  return match[2].replace(/^"|"$/g, '')
}

function splitUnifiedDiffByFile(
  diffText: string,
  files: readonly AgentsWorktreeDiffFile[]
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!diffText.trim()) return map

  const normalized = diffText.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  let currentPath: string | null = null
  let currentLines: string[] = []

  const flush = (): void => {
    if (currentPath && currentLines.length > 0) {
      map.set(currentPath, currentLines.join('\n'))
    }
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush()
      currentPath = extractDiffHeaderPath(line)
      currentLines = [line]
    } else if (currentPath !== null) {
      currentLines.push(line)
    }
  }
  flush()

  if (map.size === 0 && files.length === 1) {
    map.set(files[0].path, normalized)
  }

  return map
}

interface AgentsWorktreeDiffProps {
  readonly run: SubagentRunRecord
  readonly diff: AgentsWorktreeDiffResponse | null
  readonly loading: boolean
  readonly error: string | null
  readonly actionBusy: boolean
  readonly mergeResult: AgentsMergeWorktreeResponse | null
  readonly onRefresh: () => void
  readonly onMerge: () => Promise<void>
  readonly onDiscard: () => Promise<void>
}

const AgentsWorktreeDiff = React.memo(function AgentsWorktreeDiff({
  run,
  diff,
  loading,
  error,
  actionBusy,
  mergeResult,
  onRefresh,
  onMerge,
  onDiscard
}: AgentsWorktreeDiffProps): React.JSX.Element {
  const [wrapLines, setWrapLines] = React.useState(false)
  const [expandedState, setExpandedState] = React.useState<{
    readonly runId: string
    readonly overrides: ReadonlyMap<string, boolean>
  }>(() => ({ runId: run.runId, overrides: new Map() }))
  const [confirmingDiscardRunId, setConfirmingDiscardRunId] = React.useState<string | null>(null)

  const worktree = run.worktree
  const files = React.useMemo(() => diff?.files ?? [], [diff?.files])
  const diffText = diff?.diffText ?? ''
  const perFileDiffObjects = React.useMemo(() => {
    const perFileText = splitUnifiedDiffByFile(diffText, files)
    const map = new Map<string, WorkspaceGitFileDiff>()
    for (const file of files) {
      map.set(file.path, {
        path: file.path,
        diff: perFileText.get(file.path) ?? '',
        isBinary: file.binary,
        truncated: false,
        redactedSecretsCount: 0
      })
    }
    return map
  }, [diffText, files])
  const needsFallbackStats =
    (diff?.diffStat.insertions === undefined && worktree?.diffStat?.insertions === undefined) ||
    (diff?.diffStat.deletions === undefined && worktree?.diffStat?.deletions === undefined)
  const totalParsedStats = React.useMemo(
    () =>
      needsFallbackStats && diffText
        ? countUnifiedDiffLines(parseUnifiedDiffLines(diffText))
        : null,
    [diffText, needsFallbackStats]
  )

  const confirmingDiscard = confirmingDiscardRunId === run.runId
  const activeOverrides = expandedState.runId === run.runId ? expandedState.overrides : null

  const isFileExpanded = React.useCallback(
    (filePath: string): boolean => {
      const override = activeOverrides?.get(filePath)
      if (override !== undefined) return override
      return files.length <= 3 && files[0]?.path === filePath
    },
    [activeOverrides, files]
  )

  const toggleFile = React.useCallback(
    (filePath: string): void => {
      const defaultExpanded = files.length <= 3 && files[0]?.path === filePath
      setExpandedState((prev) => {
        const base = prev.runId === run.runId ? prev.overrides : new Map<string, boolean>()
        const next = new Map(base)
        const current = next.get(filePath) ?? defaultExpanded
        next.set(filePath, !current)
        return { runId: run.runId, overrides: next }
      })
    },
    [files, run.runId]
  )

  if (!worktree || worktree.state === 'none') {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <GitBranchIcon aria-hidden="true" className="mb-2 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">No isolated worktree</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Read-only agents inspect the workspace directly without creating a worktree branch.
        </p>
      </div>
    )
  }

  const canActOnWorktree =
    worktree.state === 'ready_for_merge' ||
    worktree.state === 'conflict' ||
    worktree.state === 'active' ||
    run.state === 'waiting_merge'
  const isActivelyRunning = isActiveSubagentState(run.state)
  const needsDecision = run.state === 'needs_decision'
  const insertions =
    diff?.diffStat.insertions ?? worktree.diffStat?.insertions ?? totalParsedStats?.added ?? 0
  const deletions =
    diff?.diffStat.deletions ?? worktree.diffStat?.deletions ?? totalParsedStats?.removed ?? 0
  const filesChanged =
    diff?.diffStat.filesChanged ?? worktree.diffStat?.filesChanged ?? files.length

  const worktreeBadgeVariant =
    worktree.state === 'merged'
      ? 'success'
      : worktree.state === 'conflict'
        ? 'destructive'
        : worktree.state === 'ready_for_merge'
          ? 'warning'
          : 'secondary'

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 space-y-2 border-b border-border-hairline bg-surface-well/35 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Badge ink={false} size="sm" variant={worktreeBadgeVariant}>
              {needsDecision ? 'Unmerged changes' : formatWorktreeStateLabel(worktree.state)}
            </Badge>
            <Badge ink={false} size="sm" variant="outline">
              {worktree.mergePolicy === 'manual' ? 'Manual merge' : 'Auto merge'}
            </Badge>
            {mergeResult?.committed ? (
              <Badge ink={false} size="sm" variant="success">
                <CheckCircle2Icon aria-hidden="true" className="size-3" />
                Verified & merged
              </Badge>
            ) : mergeResult?.rolledBack ? (
              <Badge ink={false} size="sm" variant="destructive">
                Rolled back ({mergeResult.stage})
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <IconTooltipButton
              aria-pressed={wrapLines}
              className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary"
              icon={<WrapTextIcon aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={wrapLines ? 'Disable line wrap' : 'Wrap diff lines'}
              size="icon-xs"
              tooltip={wrapLines ? 'Disable line wrap' : 'Wrap diff lines'}
              type="button"
              onClick={() => setWrapLines((prev) => !prev)}
            />
            <IconTooltipButton
              className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={loading}
              icon={
                <RefreshCwIcon
                  aria-hidden="true"
                  className={cn('size-3.5', loading && 'motion-safe:animate-spin')}
                />
              }
              ink={false}
              label="Refresh worktree diff"
              size="icon-xs"
              tooltip="Refresh worktree diff"
              type="button"
              onClick={onRefresh}
            />
          </div>
        </div>

        {needsDecision ? (
          <p className="text-xs text-text-secondary">
            Resume with a decision before merging, or discard the isolated changes.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-secondary">
          {worktree.branchName ? (
            <span className="inline-flex min-w-0 items-center gap-1 font-mono text-text-primary">
              <GitBranchIcon aria-hidden="true" className="size-3 shrink-0 text-text-tertiary" />
              <span className="truncate">{worktree.branchName}</span>
            </span>
          ) : null}
          <span className="tabular-nums text-text-tertiary">
            {filesChanged} {filesChanged === 1 ? 'file' : 'files'}
          </span>
          <span className="font-mono tabular-nums">
            <span className="font-medium text-(--chat-diff-added)">+{insertions}</span>{' '}
            <span className="font-medium text-(--chat-diff-removed)">-{deletions}</span>
          </span>
        </div>

        {worktree.ownedPaths && worktree.ownedPaths.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-text-tertiary">Owned paths:</span>
            {worktree.ownedPaths.map((ownedPath) => (
              <span
                className="rounded-md border border-border-hairline bg-surface-primary px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
                key={ownedPath}
              >
                {ownedPath}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {worktree.conflictFiles && worktree.conflictFiles.length > 0 ? (
          <div className="border-b border-border-hairline p-3">
            <Alert
              className="rounded-lg border-0 px-3 py-2 text-xs"
              ink={false}
              variant="destructive"
            >
              <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
              <div className="col-start-2 space-y-1">
                <p className="font-medium">Merge conflicts detected</p>
                <p className="font-mono text-[11px]">{worktree.conflictFiles.join(', ')}</p>
              </div>
            </Alert>
          </div>
        ) : null}

        {mergeResult?.conflicts && mergeResult.conflicts.length > 0 ? (
          <div className="border-b border-border-hairline p-3">
            <Alert
              className="rounded-lg border-0 px-3 py-2 text-xs"
              ink={false}
              variant="destructive"
            >
              <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
              <div className="col-start-2 space-y-1">
                <p className="font-medium">Conflicts during {mergeResult.stage}</p>
                <p className="font-mono text-[11px]">{mergeResult.conflicts.join(', ')}</p>
              </div>
            </Alert>
          </div>
        ) : null}

        {loading && !diff ? (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-text-tertiary">
            <SubagentWorkingDots className="text-text-tertiary" seed={run.runId} />
            <span>Loading worktree diff…</span>
          </div>
        ) : error ? (
          <div className="space-y-2 p-3">
            <Alert
              className="rounded-lg border-0 px-3 py-2 text-xs"
              ink={false}
              variant="destructive"
            >
              <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
              <p className="col-start-2">{error}</p>
            </Alert>
            <Button ink={false} size="xs" type="button" variant="outline" onClick={onRefresh}>
              Retry diff
            </Button>
          </div>
        ) : files.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-text-tertiary">
            {worktree.state === 'merged'
              ? 'Worktree changes have been merged into the workspace.'
              : worktree.state === 'discarded'
                ? 'Worktree was discarded.'
                : 'No file edits recorded in this worktree yet.'}
          </div>
        ) : (
          <ul aria-label="Worktree changed files" className="divide-y divide-border-hairline">
            {files.map((file) => {
              const isExpanded = isFileExpanded(file.path)
              const { fileName, directory } = splitDisplayPath(file.path)
              const statusMeta = WORKTREE_FILE_STATUS_META[file.status]
              const fileDiff = perFileDiffObjects.get(file.path)

              return (
                <li className="min-w-0" key={file.path}>
                  <button
                    aria-expanded={isExpanded}
                    className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-surface-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none"
                    type="button"
                    onClick={() => toggleFile(file.path)}
                  >
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn(
                        'size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
                        isExpanded && 'rotate-90'
                      )}
                    />
                    <span
                      aria-label={statusMeta.label}
                      className={cn(
                        'w-3 shrink-0 font-mono text-[11px] font-semibold',
                        statusMeta.colorClass
                      )}
                    >
                      {statusMeta.glyph}
                    </span>
                    <FileTypeIcon className="size-3.5 shrink-0" fileName={fileName} />
                    <span className="min-w-0 flex-1 truncate text-xs text-text-primary">
                      <span className="font-medium">{fileName}</span>
                      {directory ? (
                        <span className="ml-1.5 font-mono text-[11px] text-text-tertiary">
                          {directory}
                        </span>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums">
                      <span className="text-(--chat-diff-added)">+{file.insertions}</span>{' '}
                      <span className="text-(--chat-diff-removed)">-{file.deletions}</span>
                    </span>
                  </button>
                  {isExpanded && fileDiff ? (
                    <div className="border-t border-border-hairline">
                      <UnifiedGitDiffView
                        diff={fileDiff}
                        filePath={file.path}
                        wrapLines={wrapLines}
                      />
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {canActOnWorktree ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-hairline bg-surface-well/35 px-3 py-2.5">
          {confirmingDiscard ? (
            <div className="flex w-full items-center justify-between gap-2">
              <span className="text-xs text-text-secondary">
                Discard all worktree edits permanently?
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  disabled={actionBusy}
                  ink={false}
                  size="xs"
                  type="button"
                  variant="ghost"
                  onClick={() => setConfirmingDiscardRunId(null)}
                >
                  Cancel
                </Button>
                <Button
                  disabled={actionBusy}
                  ink={false}
                  size="xs"
                  type="button"
                  variant="destructive"
                  onClick={() => {
                    setConfirmingDiscardRunId(null)
                    void onDiscard()
                  }}
                >
                  Confirm discard
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Button
                disabled={actionBusy}
                ink={false}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => setConfirmingDiscardRunId(run.runId)}
              >
                <Trash2Icon aria-hidden="true" className="size-3.5" />
                Discard
              </Button>
              <Button
                disabled={actionBusy || isActivelyRunning || needsDecision}
                ink={true}
                seed={`merge-${run.runId}`}
                size="sm"
                type="button"
                variant="default"
                onClick={() => void onMerge()}
              >
                <GitMergeIcon aria-hidden="true" className="size-3.5" />
                Merge worktree
              </Button>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
})

export { AgentsWorktreeDiff, type AgentsWorktreeDiffProps }
