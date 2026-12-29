import { IconTooltipButton, Input } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { useStreamingCodeHighlight } from '../../markdown/use-streaming-code-highlight'

type WorkspaceCodeViewerProps = {
  readonly code: string
  readonly language: string
  readonly wrapLines?: boolean
  readonly ariaLabel?: string
  readonly className?: string
  readonly findOpen?: boolean
  readonly onFindOpenChange?: (open: boolean) => void
  readonly showLineCountFooter?: boolean
}

type LineMatchOccurrence = {
  readonly lineIndex: number
  readonly start: number
  readonly end: number
  readonly matchIndex: number
}

type CollectedLineMatches = {
  readonly allMatches: readonly LineMatchOccurrence[]
  readonly byLine: ReadonlyMap<number, readonly LineMatchOccurrence[]>
}

const LARGE_FILE_LINE_THRESHOLD = 250
const CODE_CHUNK_LINE_COUNT = 50
const EMPTY_LINE_MATCHES_MAP: ReadonlyMap<number, readonly LineMatchOccurrence[]> = new Map()

type WorkspaceCodeRowProps = {
  readonly code: string
  readonly lineIndex: number
  readonly lineNumber: number
  readonly rowClassName: string
  readonly tokens?: ThemedToken[]
  readonly wrapLines: boolean
  readonly matches?: readonly LineMatchOccurrence[]
  readonly activeMatchIndex: number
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

function getRowGridClass(lineCount: number): string {
  if (lineCount >= 10_000) return 'grid grid-cols-[4.5rem_minmax(0,1fr)]'
  if (lineCount >= 1_000) return 'grid grid-cols-[3.75rem_minmax(0,1fr)]'
  if (lineCount >= 100) return 'grid grid-cols-[3.25rem_minmax(0,1fr)]'
  return 'grid grid-cols-[2.75rem_minmax(0,1fr)]'
}

function collectLineMatches(
  lowerLines: readonly string[],
  normalizedQuery: string
): CollectedLineMatches {
  if (!normalizedQuery) {
    return { allMatches: [], byLine: EMPTY_LINE_MATCHES_MAP }
  }

  const allMatches: LineMatchOccurrence[] = []
  const byLine = new Map<number, LineMatchOccurrence[]>()
  const queryLen = normalizedQuery.length

  for (let lineIndex = 0; lineIndex < lowerLines.length; lineIndex += 1) {
    const lowerLine = lowerLines[lineIndex]
    let searchFrom = 0
    while (searchFrom <= lowerLine.length - queryLen) {
      const foundAt = lowerLine.indexOf(normalizedQuery, searchFrom)
      if (foundAt === -1) break
      const occurrence: LineMatchOccurrence = {
        lineIndex,
        start: foundAt,
        end: foundAt + queryLen,
        matchIndex: allMatches.length
      }
      allMatches.push(occurrence)
      const list = byLine.get(lineIndex)
      if (list) {
        list.push(occurrence)
      } else {
        byLine.set(lineIndex, [occurrence])
      }
      searchFrom = foundAt + queryLen
    }
  }

  return { allMatches, byLine }
}

function renderHighlightedTextWithMatches(
  code: string,
  matches: readonly LineMatchOccurrence[],
  activeMatchIndex: number
): React.ReactNode {
  const segments: React.ReactNode[] = []
  let cursor = 0

  for (const occurrence of matches) {
    if (occurrence.start > cursor) {
      segments.push(
        <React.Fragment key={`t-${cursor}`}>{code.slice(cursor, occurrence.start)}</React.Fragment>
      )
    }
    const isActive = occurrence.matchIndex === activeMatchIndex
    segments.push(
      <mark
        className={cn(
          'rounded-[2px] text-foreground',
          isActive ? 'bg-brand/30 ring-1 ring-brand' : 'bg-(--ll-hi)'
        )}
        data-active-match={isActive ? 'true' : undefined}
        data-find-match="true"
        key={`m-${occurrence.matchIndex}`}
      >
        {code.slice(occurrence.start, occurrence.end)}
      </mark>
    )
    cursor = occurrence.end
  }

  if (cursor < code.length) {
    segments.push(<React.Fragment key={`t-${cursor}`}>{code.slice(cursor)}</React.Fragment>)
  }

  return segments
}

const WorkspaceCodeRow = React.memo(function WorkspaceCodeRow({
  code,
  lineIndex,
  lineNumber,
  rowClassName,
  tokens,
  wrapLines,
  matches,
  activeMatchIndex
}: WorkspaceCodeRowProps): React.JSX.Element {
  const hasMatches = Boolean(matches && matches.length > 0)
  const completeTokens = !hasMatches && tokensMatchLine(tokens, code) ? tokens : undefined

  return (
    <span className={rowClassName} data-line-index={lineIndex}>
      <span
        aria-hidden="true"
        className="sticky left-0 z-10 min-h-[19px] select-none border-r border-border-hairline/70 bg-code-body pr-3 pl-3 text-right font-mono text-[11px] leading-[19px] text-text-tertiary/65 tabular-nums"
        data-line-number={lineNumber}
      >
        {lineNumber}
      </span>
      <span
        className={cn(
          'min-h-[19px] pr-4 pl-3 font-mono text-xs leading-[19px] text-foreground',
          wrapLines ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'
        )}
      >
        {hasMatches && matches
          ? renderHighlightedTextWithMatches(code, matches, activeMatchIndex)
          : completeTokens
            ? completeTokens.map((token, index) => (
                <span
                  className="text-(--shiki-light) dark:text-(--shiki-dark)"
                  data-code-token
                  key={`${index}-${token.content}`}
                  style={token.htmlStyle}
                >
                  {token.content}
                </span>
              ))
            : code || ' '}
      </span>
    </span>
  )
})

type WorkspaceCodeChunkProps = {
  readonly startIndex: number
  readonly endIndex: number
  readonly lines: readonly string[]
  readonly activeTokenLines?: readonly ThemedToken[][]
  readonly rowClassName: string
  readonly wrapLines: boolean
  readonly chunkMatches: ReadonlyMap<number, readonly LineMatchOccurrence[]>
  readonly activeMatchLineIndex: number
  readonly activeMatchIndex: number
}

const WorkspaceCodeChunk = React.memo(function WorkspaceCodeChunk({
  startIndex,
  endIndex,
  lines,
  activeTokenLines,
  rowClassName,
  wrapLines,
  chunkMatches,
  activeMatchLineIndex,
  activeMatchIndex
}: WorkspaceCodeChunkProps): React.JSX.Element {
  const rows: React.ReactNode[] = []
  for (let index = startIndex; index < endIndex; index += 1) {
    rows.push(
      <WorkspaceCodeRow
        activeMatchIndex={activeMatchLineIndex === index ? activeMatchIndex : -1}
        code={lines[index]}
        key={index}
        lineIndex={index}
        lineNumber={index + 1}
        matches={chunkMatches.get(index)}
        rowClassName={rowClassName}
        tokens={activeTokenLines?.[index]}
        wrapLines={wrapLines}
      />
    )
  }

  return (
    <span className="block [content-visibility:auto] [contain-intrinsic-size:auto_950px]">
      {rows}
    </span>
  )
})

const WorkspaceCodeViewer = React.memo(function WorkspaceCodeViewer({
  code,
  language,
  wrapLines = false,
  ariaLabel,
  className,
  findOpen: controlledFindOpen,
  onFindOpenChange,
  showLineCountFooter = true
}: WorkspaceCodeViewerProps): React.JSX.Element {
  const [uncontrolledFindOpen, setUncontrolledFindOpen] = React.useState(false)
  const [findQuery, setFindQuery] = React.useState('')
  const [activeMatchCursor, setActiveMatchCursor] = React.useState(0)

  const findInputRef = React.useRef<HTMLInputElement | null>(null)
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null)

  const isFindControlled = controlledFindOpen !== undefined
  const isFindOpen = isFindControlled ? controlledFindOpen : uncontrolledFindOpen

  const setFindOpen = React.useCallback(
    (nextOpen: boolean): void => {
      if (!isFindControlled) {
        setUncontrolledFindOpen(nextOpen)
      }
      onFindOpenChange?.(nextOpen)
    },
    [isFindControlled, onFindOpenChange]
  )

  const normalizedCode = React.useMemo(() => code.replaceAll('\r\n', '\n'), [code])
  const normalizedLanguage = language.trim() || 'text'
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code: normalizedCode,
    isStreaming: false,
    language: normalizedLanguage,
    viewportRef: scrollContainerRef
  })

  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.language === normalizedLanguage && source.code === normalizedCode
        ? (tokenLines ?? undefined)
        : undefined,
    [isFallback, normalizedCode, normalizedLanguage, source.code, source.language, tokenLines]
  )

  const lines = React.useMemo(() => normalizedCode.split('\n'), [normalizedCode])
  const rowClassName = getRowGridClass(lines.length)

  const deferredFindQuery = React.useDeferredValue(findQuery)
  const effectiveFindQuery =
    lines.length > LARGE_FILE_LINE_THRESHOLD ? deferredFindQuery : findQuery
  const normalizedFindQuery = isFindOpen ? effectiveFindQuery.trim().toLowerCase() : ''
  const hasActiveFindSearch = normalizedFindQuery.length > 0
  const lowerLines = React.useMemo(
    () => (hasActiveFindSearch ? lines.map((line) => line.toLowerCase()) : null),
    [hasActiveFindSearch, lines]
  )

  const { allMatches, byLine } = React.useMemo(
    () =>
      lowerLines && normalizedFindQuery
        ? collectLineMatches(lowerLines, normalizedFindQuery)
        : { allMatches: [], byLine: EMPTY_LINE_MATCHES_MAP },
    [lowerLines, normalizedFindQuery]
  )

  const chunkedMatches = React.useMemo(() => {
    if (lines.length <= LARGE_FILE_LINE_THRESHOLD || byLine.size === 0) return null
    const map = new Map<number, Map<number, readonly LineMatchOccurrence[]>>()
    for (const [lineIndex, occurrences] of byLine.entries()) {
      const chunkStart = Math.floor(lineIndex / CODE_CHUNK_LINE_COUNT) * CODE_CHUNK_LINE_COUNT
      let bucket = map.get(chunkStart)
      if (!bucket) {
        bucket = new Map()
        map.set(chunkStart, bucket)
      }
      bucket.set(lineIndex, occurrences)
    }
    return map
  }, [byLine, lines.length])

  const safeActiveMatchIndex =
    allMatches.length > 0
      ? ((activeMatchCursor % allMatches.length) + allMatches.length) % allMatches.length
      : -1
  const activeMatch = safeActiveMatchIndex >= 0 ? allMatches[safeActiveMatchIndex] : null
  const activeMatchLineIndex = activeMatch ? activeMatch.lineIndex : -1

  React.useEffect(() => {
    if (isFindOpen) {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    }
  }, [isFindOpen])

  React.useEffect(() => {
    if (!activeMatch) return
    const targetRow = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-line-index="${activeMatch.lineIndex}"]`
    )
    targetRow?.scrollIntoView?.({ block: 'nearest' })
  }, [activeMatch])

  const handleCloseFind = React.useCallback((): void => {
    setFindOpen(false)
    setFindQuery('')
    setActiveMatchCursor(0)
  }, [setFindOpen])

  const handleStepMatch = React.useCallback(
    (delta: number): void => {
      if (allMatches.length === 0) return
      setActiveMatchCursor((prev) => (prev + delta + allMatches.length) % allMatches.length)
    },
    [allMatches.length]
  )

  const handleViewerKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return
      if (event.key === 'Escape' && isFindOpen) {
        event.preventDefault()
        event.stopPropagation()
        handleCloseFind()
        return
      }
      const isFindShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'f'
      if (isFindShortcut) {
        event.preventDefault()
        event.stopPropagation()
        if (isFindOpen) {
          findInputRef.current?.focus()
          findInputRef.current?.select()
        } else {
          setFindOpen(true)
        }
      }
    },
    [handleCloseFind, isFindOpen, setFindOpen]
  )

  const handleFindInputKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        handleCloseFind()
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        handleStepMatch(event.shiftKey ? -1 : 1)
      }
    },
    [handleCloseFind, handleStepMatch]
  )

  const lineCountLabel = `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`
  const hasQuery = findQuery.trim().length > 0
  const useChunkedRendering = lines.length > LARGE_FILE_LINE_THRESHOLD

  const renderedLines = useChunkedRendering
    ? Array.from({ length: Math.ceil(lines.length / CODE_CHUNK_LINE_COUNT) }, (_, chunkIndex) => {
        const startIndex = chunkIndex * CODE_CHUNK_LINE_COUNT
        const endIndex = Math.min(lines.length, startIndex + CODE_CHUNK_LINE_COUNT)
        const containsActiveMatch =
          activeMatchLineIndex >= startIndex && activeMatchLineIndex < endIndex
        return (
          <WorkspaceCodeChunk
            activeMatchIndex={containsActiveMatch ? safeActiveMatchIndex : -1}
            activeMatchLineIndex={containsActiveMatch ? activeMatchLineIndex : -1}
            activeTokenLines={activeTokenLines}
            chunkMatches={chunkedMatches?.get(startIndex) ?? EMPTY_LINE_MATCHES_MAP}
            endIndex={endIndex}
            key={startIndex}
            lines={lines}
            rowClassName={rowClassName}
            startIndex={startIndex}
            wrapLines={wrapLines}
          />
        )
      })
    : lines.map((line, index) => (
        <WorkspaceCodeRow
          activeMatchIndex={activeMatchLineIndex === index ? safeActiveMatchIndex : -1}
          code={line}
          key={index}
          lineIndex={index}
          lineNumber={index + 1}
          matches={byLine.get(index)}
          rowClassName={rowClassName}
          tokens={activeTokenLines?.[index]}
          wrapLines={wrapLines}
        />
      ))

  return (
    <div
      aria-label={ariaLabel ?? 'File content'}
      className={cn(
        'flex min-h-0 flex-1 flex-col overflow-hidden bg-code-body focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        className
      )}
      data-slot="code-block"
      data-wrap={wrapLines ? 'true' : 'false'}
      role="region"
      tabIndex={0}
      onKeyDown={handleViewerKeyDown}
    >
      {isFindOpen ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-hairline bg-surface-well/65 px-2.5 py-1.5">
          <div className="relative min-w-0 flex-1">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-text-tertiary"
            />
            <Input
              ref={findInputRef}
              aria-label="Find in file"
              className="h-6 border-transparent bg-surface-primary pr-2 pl-6 text-xs shadow-none placeholder:text-text-tertiary focus-visible:border-border-default"
              ink={false}
              placeholder="Find in file..."
              type="text"
              value={findQuery}
              onChange={(event) => {
                setFindQuery(event.target.value)
                setActiveMatchCursor(0)
              }}
              onKeyDown={handleFindInputKeyDown}
            />
          </div>

          <span className="shrink-0 text-[11px] text-text-tertiary tabular-nums" role="status">
            {hasQuery
              ? allMatches.length > 0
                ? `${safeActiveMatchIndex + 1} / ${allMatches.length}`
                : '0 matches'
              : lineCountLabel}
          </span>

          <div className="flex shrink-0 items-center gap-0.5">
            <IconTooltipButton
              className="size-5 rounded-sm text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
              disabled={allMatches.length === 0}
              icon={<ChevronUpIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Previous match"
              size="icon-xs"
              tooltip="Previous match (Shift+Enter)"
              type="button"
              onClick={() => handleStepMatch(-1)}
            />
            <IconTooltipButton
              className="size-5 rounded-sm text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
              disabled={allMatches.length === 0}
              icon={<ChevronDownIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Next match"
              size="icon-xs"
              tooltip="Next match (Enter)"
              type="button"
              onClick={() => handleStepMatch(1)}
            />
            <IconTooltipButton
              className="size-5 rounded-sm text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
              icon={<XIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Close find"
              size="icon-xs"
              tooltip="Close find (Esc)"
              type="button"
              onClick={handleCloseFind}
            />
          </div>
        </div>
      ) : null}

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-auto overscroll-contain">
        <pre
          className={cn(
            'm-0 py-2 font-mono text-xs leading-[19px] text-foreground',
            wrapLines ? 'w-full min-w-0' : 'w-max min-w-full'
          )}
        >
          <code className="block w-full">{renderedLines}</code>
        </pre>
      </div>

      {showLineCountFooter ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-hairline bg-code-header/45 px-3 py-1 text-[11px] text-text-tertiary tabular-nums">
          <span>{lineCountLabel}</span>
          {!isFindControlled ? (
            <button
              aria-pressed={isFindOpen}
              className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-[11px] text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
              type="button"
              onClick={() => setFindOpen(!isFindOpen)}
            >
              <SearchIcon aria-hidden="true" className="size-2.5" />
              <span>Find</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

export { WorkspaceCodeViewer, type WorkspaceCodeViewerProps }
