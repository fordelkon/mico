import { Button, IconSwap, IconTooltipButton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, CircleAlertIcon, CopyIcon, WrapTextIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { useReadingPreference } from '../settings/appearances/reading-preferences'
import { useStreamingCodeHighlight } from './use-streaming-code-highlight'

const CODE_LINE_CHUNK_SIZE = 50

type ChatCodeBlockProps = {
  bodyAriaLabel?: string
  bodyAriaLive?: React.AriaAttributes['aria-live']
  bodyClassName?: string
  bodyRef?: React.Ref<HTMLDivElement>
  bodyRole?: React.AriaRole
  bodyTabIndex?: number
  code: string
  contentRef?: React.Ref<HTMLDivElement>
  isStreaming: boolean
  language?: string
  onBodyScroll?: React.UIEventHandler<HTMLDivElement>
  /** Embedded output delegates its surface and live announcements to the enclosing trace. */
  outputLabel?: string
  showLineNumbers?: boolean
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

/**
 * O(1) prefix check paired with per-line `tokensMatchLine` verification so
 * streaming large code blocks avoids O(N) full-string `startsWith` scans on every tick.
 */
function isLikelyPrefix(full: string, prefix: string): boolean {
  if (full === prefix) return true
  const prefixLength = prefix.length
  if (prefixLength === 0 || prefixLength > full.length) return false
  if (prefixLength <= 128) return full.startsWith(prefix)
  return (
    full.startsWith(prefix.slice(0, 64), 0) &&
    full.startsWith(prefix.slice(prefixLength - 64), prefixLength - 64)
  )
}

const CodeLine = React.memo(function CodeLine({
  code,
  tokens,
  wrapLines
}: {
  code: string
  tokens?: ThemedToken[]
  wrapLines: boolean
}): React.JSX.Element {
  const completeTokens = tokensMatchLine(tokens, code) ? tokens : undefined

  return (
    <span
      className={cn(
        'pr-4 pl-3',
        wrapLines ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'
      )}
    >
      {completeTokens
        ? completeTokens.map((token, index) => (
            <span
              data-code-token
              key={`${index}-${token.content}`}
              style={token.htmlStyle}
              className="text-(--shiki-light) dark:text-(--shiki-dark)"
            >
              {token.content}
            </span>
          ))
        : code || ' '}
    </span>
  )
})

const CodeRow = React.memo(function CodeRow({
  code,
  lineNumber,
  rowClassName,
  showLineNumbers,
  tokens,
  wrapLines
}: {
  code: string
  lineNumber: number
  rowClassName: string
  showLineNumbers: boolean
  tokens?: ThemedToken[]
  wrapLines: boolean
}): React.JSX.Element {
  return (
    <span className={rowClassName}>
      {showLineNumbers ? (
        <span className="sticky left-0 z-[1] select-none border-r border-border-hairline/70 bg-code-body pl-2.5 pr-2.5 text-right tabular-nums text-text-tertiary">
          {lineNumber}
        </span>
      ) : null}
      <CodeLine code={code} tokens={tokens} wrapLines={wrapLines} />
    </span>
  )
})

type CodeLineChunkProps = {
  endIndex: number
  lines: readonly string[]
  rowClassName: string
  showLineNumbers: boolean
  startIndex: number
  tokenLines?: readonly (ThemedToken[] | undefined)[]
  wrapLines: boolean
}

function areCodeLineChunkPropsEqual(
  previous: CodeLineChunkProps,
  next: CodeLineChunkProps
): boolean {
  if (
    previous.startIndex !== next.startIndex ||
    previous.endIndex !== next.endIndex ||
    previous.rowClassName !== next.rowClassName ||
    previous.showLineNumbers !== next.showLineNumbers ||
    previous.wrapLines !== next.wrapLines
  ) {
    return false
  }
  if (previous.lines !== next.lines) {
    for (let index = previous.startIndex; index < previous.endIndex; index += 1) {
      if (previous.lines[index] !== next.lines[index]) return false
    }
  }
  if (previous.tokenLines !== next.tokenLines) {
    for (let index = previous.startIndex; index < previous.endIndex; index += 1) {
      if (previous.tokenLines?.[index] !== next.tokenLines?.[index]) return false
    }
  }
  return true
}

const CodeLineChunk = React.memo(function CodeLineChunk({
  endIndex,
  lines,
  rowClassName,
  showLineNumbers,
  startIndex,
  tokenLines,
  wrapLines
}: CodeLineChunkProps): React.JSX.Element {
  const rows: React.JSX.Element[] = []
  for (let index = startIndex; index < endIndex; index += 1) {
    rows.push(
      <CodeRow
        key={index}
        code={lines[index]}
        lineNumber={index + 1}
        rowClassName={rowClassName}
        showLineNumbers={showLineNumbers}
        tokens={tokenLines?.[index]}
        wrapLines={wrapLines}
      />
    )
  }
  return <>{rows}</>
}, areCodeLineChunkPropsEqual)

const ChatCodeBlock = React.memo(function ChatCodeBlock({
  bodyAriaLabel,
  bodyAriaLive,
  bodyClassName,
  bodyRef,
  bodyRole,
  bodyTabIndex,
  code,
  contentRef,
  isStreaming,
  language,
  onBodyScroll,
  outputLabel,
  showLineNumbers: allowLineNumbers = true
}: ChatCodeBlockProps): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const lineNumbers = useReadingPreference('lineNumbers')
  const wrap = useReadingPreference('wrap')
  const showLineNumbers = allowLineNumbers && lineNumbers
  const [wrapOverride, setWrapOverride] = React.useState<boolean>()
  const wrapLines = wrapOverride ?? wrap
  const displayLanguage = language?.trim()
  const normalizedLanguage = displayLanguage || 'text'
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code,
    isStreaming,
    language: normalizedLanguage,
    viewportRef: containerRef
  })
  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.language === normalizedLanguage && isLikelyPrefix(code, source.code)
        ? tokenLines
        : undefined,
    [code, isFallback, normalizedLanguage, source.code, source.language, tokenLines]
  )
  const lines = React.useMemo(() => code.split('\n'), [code])
  const chunkCount = Math.ceil(lines.length / CODE_LINE_CHUNK_SIZE)
  const codeRef = React.useRef(code)
  const codeGridClassName = showLineNumbers
    ? wrapLines
      ? 'grid grid-cols-[minmax(2.75rem,max-content)_minmax(0,1fr)]'
      : 'grid grid-cols-[minmax(2.75rem,max-content)_minmax(max-content,1fr)]'
    : 'grid grid-cols-[minmax(0,1fr)]'
  const rowClassName = showLineNumbers
    ? 'grid col-span-2 min-h-[1.54em] grid-cols-subgrid'
    : 'grid min-h-[1.54em] grid-cols-[minmax(0,1fr)]'

  React.useLayoutEffect(() => {
    codeRef.current = code
  }, [code])

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const copy = React.useCallback(async () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    try {
      const clipboard = navigator.clipboard
      if (!clipboard?.writeText) {
        throw new Error('Clipboard API unavailable')
      }
      await clipboard.writeText(codeRef.current)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState('idle'), 1800)
  }, [])

  const toggleWrapLines = React.useCallback(
    (): void => setWrapOverride((current) => !(current ?? wrap)),
    [wrap]
  )

  const chunks: React.JSX.Element[] = []
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const startIndex = chunkIndex * CODE_LINE_CHUNK_SIZE
    const endIndex = Math.min(startIndex + CODE_LINE_CHUNK_SIZE, lines.length)
    chunks.push(
      <CodeLineChunk
        key={startIndex}
        endIndex={endIndex}
        lines={lines}
        rowClassName={rowClassName}
        showLineNumbers={showLineNumbers}
        startIndex={startIndex}
        tokenLines={activeTokenLines ?? undefined}
        wrapLines={wrapLines}
      />
    )
  }

  const preElement = (
    <pre
      className={cn(
        'm-0 font-mono text-[length:clamp(0.75rem,calc(var(--chat-reply-size,0.9375rem)*0.84),1rem)] leading-[1.54] text-foreground/90',
        wrapLines ? 'min-w-0' : 'min-w-max'
      )}
    >
      <code className={codeGridClassName}>{chunks}</code>
    </pre>
  )

  return (
    <div
      aria-busy={isStreaming}
      className={cn(
        'flex w-full flex-col overflow-hidden text-sm',
        !outputLabel && 'my-4 rounded-xl border border-border-subtle bg-code-body'
      )}
      data-slot="code-block"
      data-state={isStreaming ? 'streaming' : 'complete'}
      data-testid="code-block"
      ref={containerRef}
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-2 border-b border-border-hairline bg-code-header',
          outputLabel ? 'h-8 px-2.5' : 'h-9 px-3.5'
        )}
      >
        {outputLabel ? (
          <span className="min-w-0 truncate text-[11px] font-medium text-text-tertiary">
            {outputLabel}
          </span>
        ) : displayLanguage ? (
          <span className="min-w-0 truncate font-mono text-xs text-text-tertiary">
            {displayLanguage}
          </span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!outputLabel && isStreaming ? (
            <span className="mr-1 inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-text-tertiary">
              <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
              Writing
            </span>
          ) : null}
          <IconTooltipButton
            aria-pressed={wrapLines}
            className="rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary"
            icon={<WrapTextIcon aria-hidden="true" className="size-3.5" />}
            ink={false}
            label={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            onClick={toggleWrapLines}
            size="icon-sm"
            tooltip={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            type="button"
          />
          {outputLabel ? (
            <IconTooltipButton
              className={cn(
                'rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary',
                copyState === 'failed' && 'text-destructive hover:text-destructive'
              )}
              icon={
                copyState === 'failed' ? (
                  <CircleAlertIcon aria-hidden="true" className="size-3.5 text-destructive" />
                ) : (
                  <IconSwap
                    from={<CopyIcon aria-hidden="true" className="size-3.5" />}
                    state={copyState === 'copied' ? 'to' : 'from'}
                    to={<CheckIcon aria-hidden="true" className="size-3.5 text-success" />}
                  />
                )
              }
              ink={false}
              label={
                copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'failed'
                    ? 'Could not copy code'
                    : 'Copy code'
              }
              onClick={() => void copy()}
              size="icon-sm"
              tooltip={
                copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'failed'
                    ? 'Could not copy'
                    : 'Copy code'
              }
              type="button"
            />
          ) : (
            <Button
              aria-label={
                copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'failed'
                    ? 'Could not copy code'
                    : 'Copy code'
              }
              className={cn(
                'h-6.5 min-w-[4.5rem] justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary',
                copyState === 'failed' && 'text-destructive hover:text-destructive'
              )}
              ink={false}
              onClick={() => void copy()}
              size="xs"
              type="button"
              variant="ghost"
            >
              {copyState === 'failed' ? (
                <CircleAlertIcon aria-hidden="true" className="size-3.5 text-destructive" />
              ) : (
                <IconSwap
                  className="size-3.5"
                  from={<CopyIcon aria-hidden="true" className="size-3.5" />}
                  state={copyState === 'copied' ? 'to' : 'from'}
                  to={<CheckIcon aria-hidden="true" className="size-3.5 text-success" />}
                />
              )}
              <span>
                {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Failed' : 'Copy'}
              </span>
            </Button>
          )}
          {copyState !== 'idle' ? (
            <span className="sr-only" role="status">
              {copyState === 'copied' ? 'Copied' : 'Could not copy code'}
            </span>
          ) : null}
        </div>
      </div>
      <div
        aria-label={bodyAriaLabel}
        aria-live={bodyAriaLive ?? (isStreaming && !outputLabel ? 'polite' : undefined)}
        className={cn(
          'overflow-x-auto overscroll-x-contain',
          outputLabel ? 'py-2' : 'py-3',
          bodyClassName
        )}
        onScroll={onBodyScroll}
        ref={bodyRef}
        role={bodyRole ?? (isStreaming && !outputLabel ? 'log' : undefined)}
        tabIndex={bodyTabIndex}
      >
        {contentRef ? <div ref={contentRef}>{preElement}</div> : preElement}
      </div>
    </div>
  )
})

export { ChatCodeBlock }
