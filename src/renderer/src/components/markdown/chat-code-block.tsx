import { CheckIcon, CopyIcon, FileCode2Icon, WrapTextIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { Button, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'

import { useStreamingCodeHighlight } from './use-streaming-code-highlight'

type ChatCodeBlockProps = {
  code: string
  isStreaming: boolean
  language?: string
  /** Embedded output delegates its surface and live announcements to the enclosing trace. */
  outputLabel?: string
  showLineNumbers?: boolean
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
  const completeTokens =
    tokens?.map((token) => token.content).join('') === code ? tokens : undefined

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

const ChatCodeBlock = React.memo(function ChatCodeBlock({
  code,
  isStreaming,
  language,
  outputLabel,
  showLineNumbers = true
}: ChatCodeBlockProps): React.JSX.Element {
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const [copied, setCopied] = React.useState(false)
  const [wrapLines, setWrapLines] = React.useState(false)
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

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const copy = React.useCallback(async () => {
    await navigator.clipboard?.writeText(code)
    setCopied(true)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
  }, [code])

  const toggleWrapLines = React.useCallback(() => {
    setWrapLines((current) => !current)
  }, [])

  return (
    <div
      aria-busy={isStreaming}
      className={cn(
        'w-full overflow-hidden text-sm',
        !outputLabel && 'my-4 rounded-2xl bg-muted/80'
      )}
      data-slot="code-block"
      data-state={isStreaming ? 'streaming' : 'complete'}
      data-testid="code-block"
    >
      <div className={cn('flex items-center gap-2.5', outputLabel ? 'h-8 px-2.5' : 'h-10 px-3')}>
        {outputLabel ? (
          <span className="text-[11px] font-medium text-text-tertiary">{outputLabel}</span>
        ) : (
          <>
            <FileCode2Icon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground/70"
            />
            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/55">
              {normalizedLanguage}
            </span>
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!outputLabel && isStreaming ? (
            <span
              aria-label="Writing"
              className="mr-1 inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-muted-foreground"
            >
              <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
              Writing
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-pressed={wrapLines}
            aria-label={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            title={wrapLines ? 'Disable line wrap' : 'Wrap lines'}
            onClick={toggleWrapLines}
            className={cn(
              'rounded-full hover:bg-background/70 hover:text-foreground',
              wrapLines && 'bg-background/70 text-foreground'
            )}
          >
            <WrapTextIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={copied ? 'Copied' : 'Copy code'}
            title={copied ? 'Copied' : 'Copy code'}
            onClick={copy}
            className="rounded-full hover:bg-background/70 hover:text-foreground"
          >
            {copied ? (
              <CheckIcon aria-hidden="true" className="size-3.5" />
            ) : (
              <CopyIcon aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      </div>
      <div
        role={isStreaming && !outputLabel ? 'log' : undefined}
        aria-live={isStreaming && !outputLabel ? 'polite' : undefined}
        className={cn('overflow-x-auto py-2', !outputLabel && 'border-t border-border')}
      >
        <pre
          className={cn(
            'm-0 font-mono text-xs leading-5 text-foreground/85',
            wrapLines ? 'min-w-0' : 'min-w-max'
          )}
        >
          <code>
            {lines.map((line, index) => (
              <span
                key={index}
                className={cn(
                  'grid min-h-5',
                  showLineNumbers
                    ? 'grid-cols-[2.75rem_minmax(0,1fr)]'
                    : 'grid-cols-[minmax(0,1fr)] pl-2'
                )}
              >
                {showLineNumbers ? (
                  <span className="select-none pr-3 text-right tabular-nums text-muted-foreground/35">
                    {index + 1}
                  </span>
                ) : null}
                <CodeLine code={line} tokens={activeTokenLines?.[index]} wrapLines={wrapLines} />
              </span>
            ))}
          </code>
        </pre>
      </div>
    </div>
  )
})

export { ChatCodeBlock }
