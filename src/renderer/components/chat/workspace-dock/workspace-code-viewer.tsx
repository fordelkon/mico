import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'

import { useStreamingCodeHighlight } from '../../markdown/use-streaming-code-highlight'

type WorkspaceCodeViewerProps = {
  readonly code: string
  readonly language: string
  readonly wrapLines?: boolean
  readonly ariaLabel?: string
  readonly className?: string
}

type WorkspaceCodeRowProps = {
  readonly code: string
  readonly lineNumber: number
  readonly rowClassName: string
  readonly tokens?: ThemedToken[]
  readonly wrapLines: boolean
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

const WorkspaceCodeRow = React.memo(function WorkspaceCodeRow({
  code,
  lineNumber,
  rowClassName,
  tokens,
  wrapLines
}: WorkspaceCodeRowProps): React.JSX.Element {
  const completeTokens = tokensMatchLine(tokens, code) ? tokens : undefined

  return (
    <span className={rowClassName}>
      <span
        aria-hidden="true"
        className="sticky left-0 z-10 select-none border-r border-border-hairline/70 bg-code-body pr-3 pl-3 text-right font-mono text-[11px] leading-[1.6] text-text-tertiary/65 tabular-nums"
        data-line-number={lineNumber}
      >
        {lineNumber}
      </span>
      <span
        className={cn(
          'pr-4 pl-3 font-mono text-xs leading-[1.6] text-foreground',
          wrapLines ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'
        )}
      >
        {completeTokens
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

const WorkspaceCodeViewer = React.memo(function WorkspaceCodeViewer({
  code,
  language,
  wrapLines = false,
  ariaLabel,
  className
}: WorkspaceCodeViewerProps): React.JSX.Element {
  const normalizedCode = React.useMemo(() => code.replaceAll('\r\n', '\n'), [code])
  const normalizedLanguage = language.trim() || 'text'
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code: normalizedCode,
    isStreaming: false,
    language: normalizedLanguage
  })

  const activeTokenLines = React.useMemo(
    () =>
      !isFallback && source.language === normalizedLanguage && source.code === normalizedCode
        ? tokenLines
        : undefined,
    [isFallback, normalizedCode, normalizedLanguage, source.code, source.language, tokenLines]
  )

  const lines = React.useMemo(() => normalizedCode.split('\n'), [normalizedCode])
  const rowClassName = getRowGridClass(lines.length)

  return (
    <div
      aria-label={ariaLabel ?? 'File content'}
      className={cn(
        'min-h-0 flex-1 overflow-auto overscroll-contain bg-code-body focus-visible:outline-2 focus-visible:outline-ring',
        className
      )}
      data-slot="code-block"
      data-wrap={wrapLines ? 'true' : 'false'}
      role="region"
      tabIndex={0}
    >
      <pre
        className={cn(
          'm-0 py-2 font-mono text-xs leading-[1.6] text-foreground',
          wrapLines ? 'w-full min-w-0' : 'w-max min-w-full'
        )}
      >
        <code className="block w-full">
          {lines.map((line, index) => (
            <WorkspaceCodeRow
              code={line}
              key={index}
              lineNumber={index + 1}
              rowClassName={rowClassName}
              tokens={activeTokenLines?.[index]}
              wrapLines={wrapLines}
            />
          ))}
        </code>
      </pre>
    </div>
  )
})

export { WorkspaceCodeViewer, type WorkspaceCodeViewerProps }
