import { CheckIcon, CopyIcon, FileCode2Icon, WrapTextIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { Button, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'

import { useReadingPreferences } from '../settings/appearances/reading-preferences'
import { useStreamingCodeHighlight } from './use-streaming-code-highlight'

type ChatCodeBlockProps = {
  code: string
  isStreaming: boolean
  language?: string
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
        'pr-4 pl-1',
        wrapLines ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'
      )}
    >
      {completeTokens
        ? completeTokens.map((token, index) => (
            <span
              data-code-token
              key={`${index}-${token.content}`}
              style={token.htmlStyle}
              className="text-[var(--shiki-light)] dark:text-[var(--shiki-dark)]"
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
        <span className="select-none pr-3 text-right tabular-nums text-text-tertiary/45">
          {lineNumber}
        </span>
      ) : null}
      <CodeLine code={code} tokens={tokens} wrapLines={wrapLines} />
    </span>
  )
})

const ChatCodeBlock = React.memo(function ChatCodeBlock({
  code,
  isStreaming,
  language,
  outputLabel,
  showLineNumbers: allowLineNumbers = true
}: ChatCodeBlockProps): React.JSX.Element {
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const [copied, setCopied] = React.useState(false)
  const { lineNumbers, wrap } = useReadingPreferences()
  const showLineNumbers = allowLineNumbers && lineNumbers
  const [wrapOverride, setWrapOverride] = React.useState<boolean>()
  const wrapLines = wrapOverride ?? wrap
  const normalizedLanguage = language ?? 'text'
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code,
    isStreaming,
    language: normalizedLanguage
  })
  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.language === normalizedLanguage && code.startsWith(source.code)
        ? tokenLines
        : undefined,
    [code, isFallback, normalizedLanguage, source.code, source.language, tokenLines]
  )
  const lines = React.useMemo(() => code.split('\n'), [code])
  const codeRef = React.useRef(code)
  const rowClassName = showLineNumbers
    ? 'grid min-h-5 grid-cols-[2.75rem_minmax(0,1fr)]'
    : 'grid min-h-5 grid-cols-[minmax(0,1fr)] pl-2'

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
    await navigator.clipboard?.writeText(codeRef.current)
    setCopied(true)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
  }, [])

  const toggleWrapLines = React.useCallback(
    (): void => setWrapOverride((current) => !(current ?? wrap)),
    [wrap]
  )

  return (
    <div
      aria-busy={isStreaming}
      className={cn(
        'w-full overflow-hidden text-sm',
        !outputLabel &&
          'my-4 rounded-xl border border-border-subtle bg-surface-secondary/65 dark:bg-surface-tertiary'
      )}
      data-slot="code-block"
      data-state={isStreaming ? 'streaming' : 'complete'}
      data-testid="code-block"
    >
      <div
        className={cn(
          'flex items-center gap-2',
          outputLabel ? 'h-8 px-2.5' : 'h-9 border-b border-border-subtle/70 px-3.5'
        )}
      >
        {outputLabel ? (
          <span className="text-[11px] font-medium text-text-tertiary">{outputLabel}</span>
        ) : (
          <>
            <FileCode2Icon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary/75" />
            <span className="font-mono text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
              {normalizedLanguage}
            </span>
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!outputLabel && isStreaming ? (
            <span
              aria-label="Writing"
              className="mr-1 inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-text-tertiary"
            >
              <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
              Writing
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            ink={false}
            aria-pressed={wrapLines}
            aria-label={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            title={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            onClick={toggleWrapLines}
            className={cn(
              'rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-out hover:bg-surface-primary/80 hover:text-text-primary active:translate-y-0 active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100',
              wrapLines && 'bg-surface-primary/80 text-text-primary'
            )}
          >
            <WrapTextIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            ink={false}
            aria-label={copied ? 'Copied' : 'Copy code'}
            title={copied ? 'Copied' : 'Copy code'}
            onClick={copy}
            className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-out hover:bg-surface-primary/80 hover:text-text-primary active:translate-y-0 active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
          >
            {copied ? (
              <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
            ) : (
              <CopyIcon aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      </div>
      <div
        role={isStreaming && !outputLabel ? 'log' : undefined}
        aria-live={isStreaming && !outputLabel ? 'polite' : undefined}
        className={cn('overflow-x-auto', outputLabel ? 'py-2' : 'py-3')}
      >
        <pre
          className={cn(
            'm-0 font-mono text-xs leading-5 text-foreground/90',
            wrapLines ? 'min-w-0' : 'min-w-max'
          )}
        >
          <code>
            {lines.map((line, index) => (
              <CodeRow
                key={index}
                code={line}
                lineNumber={index + 1}
                rowClassName={rowClassName}
                showLineNumbers={showLineNumbers}
                tokens={activeTokenLines?.[index]}
                wrapLines={wrapLines}
              />
            ))}
          </code>
        </pre>
      </div>
    </div>
  )
})

export { ChatCodeBlock }
