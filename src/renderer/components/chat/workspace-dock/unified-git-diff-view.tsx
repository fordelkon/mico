import { cn } from '@mico/ui/lib/utils'
import type { WorkspaceGitFileDiff } from '@shared/ipc/schemas/workspace-inspector'
import { AlertTriangleIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'
import { useStreamingCodeHighlight } from '../../markdown/use-streaming-code-highlight'
import { getToolCodeLanguage } from '../conversation/tools/tool-code-preview'
import {
  countUnifiedDiffLines,
  parseUnifiedDiffLines,
  type UnifiedDiffLine
} from './git-diff-parser'

const LARGE_DIFF_LINE_THRESHOLD = 250
const DIFF_CHUNK_LINE_COUNT = 50

function tokensMatchLine(tokens: ThemedToken[] | undefined, code: string): boolean {
  if (!tokens) return false
  let offset = 0
  for (const token of tokens) {
    if (!code.startsWith(token.content, offset)) return false
    offset += token.content.length
  }
  return offset === code.length
}

function renderUnifiedDiffLine(
  line: UnifiedDiffLine,
  index: number,
  activeTokenLines: readonly ThemedToken[][] | undefined,
  wrapLines: boolean
): React.JSX.Element {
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
  const completeTokens = tokensMatchLine(rowTokens, line.content) ? rowTokens : undefined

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
}

const UnifiedGitDiffChunk = React.memo(function UnifiedGitDiffChunk({
  startIndex,
  endIndex,
  lines,
  activeTokenLines,
  wrapLines
}: {
  readonly startIndex: number
  readonly endIndex: number
  readonly lines: readonly UnifiedDiffLine[]
  readonly activeTokenLines?: readonly ThemedToken[][]
  readonly wrapLines: boolean
}): React.JSX.Element {
  const rows: React.ReactNode[] = []
  for (let index = startIndex; index < endIndex; index += 1) {
    rows.push(renderUnifiedDiffLine(lines[index], index, activeTokenLines, wrapLines))
  }
  return (
    <span className="block [content-visibility:auto] [contain-intrinsic-size:auto_950px]">
      {rows}
    </span>
  )
})

const UnifiedGitDiffView = React.memo(function UnifiedGitDiffView({
  diff,
  filePath,
  wrapLines
}: {
  readonly diff: WorkspaceGitFileDiff
  readonly filePath: string
  readonly wrapLines: boolean
}): React.JSX.Element {
  const scrollViewportRef = React.useRef<HTMLDivElement | null>(null)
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
    language,
    viewportRef: scrollViewportRef
  })
  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.code === highlightCode && source.language === language
        ? (tokenLines ?? undefined)
        : undefined,
    [highlightCode, isFallback, language, source.code, source.language, tokenLines]
  )
  const hasNotice = diff.redactedSecretsCount > 0 || diff.truncated
  const useChunkedRendering = lines.length > LARGE_DIFF_LINE_THRESHOLD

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
        ref={scrollViewportRef}
        aria-label={`Git diff for ${filePath}`}
        className="max-h-80 overflow-auto overscroll-x-contain bg-code-body focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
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
            {useChunkedRendering
              ? Array.from(
                  { length: Math.ceil(lines.length / DIFF_CHUNK_LINE_COUNT) },
                  (_, chunkIndex) => {
                    const startIndex = chunkIndex * DIFF_CHUNK_LINE_COUNT
                    const endIndex = Math.min(lines.length, startIndex + DIFF_CHUNK_LINE_COUNT)
                    return (
                      <UnifiedGitDiffChunk
                        activeTokenLines={activeTokenLines}
                        endIndex={endIndex}
                        key={startIndex}
                        lines={lines}
                        startIndex={startIndex}
                        wrapLines={wrapLines}
                      />
                    )
                  }
                )
              : lines.map((line, index) =>
                  renderUnifiedDiffLine(line, index, activeTokenLines, wrapLines)
                )}
          </pre>
        )}
      </div>
    </div>
  )
})

export { UnifiedGitDiffView }
