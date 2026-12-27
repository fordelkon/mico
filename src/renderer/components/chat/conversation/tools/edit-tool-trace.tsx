import { IconSwap, IconTooltipButton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'
import type { ThemedToken } from 'shiki/core'
import { useStreamingCodeHighlight } from '../../../markdown/use-streaming-code-highlight'
import { type EditPreview, editPreview } from './edit-preview'

type EditTrace = { newText: string; oldText: string; replaceAll?: boolean }

function tokensMatchLine(tokens: ThemedToken[] | undefined, text: string): boolean {
  if (!tokens) return false
  let offset = 0
  for (const token of tokens) {
    if (!text.startsWith(token.content, offset)) return false
    offset += token.content.length
  }
  return offset === text.length
}

const DiffLine = React.memo(function DiffLine({
  text,
  kind,
  tokens
}: {
  text: string
  kind: 'context' | 'added' | 'removed'
  tokens?: ThemedToken[]
}): React.JSX.Element {
  const completeTokens = tokensMatchLine(tokens, text) ? tokens : undefined
  return (
    <span className="tool-trace__diff-line" data-kind={kind}>
      <span className="tool-trace__diff-marker">
        {kind === 'added' ? '+' : kind === 'removed' ? '-' : ' '}
      </span>
      <span>
        {completeTokens?.length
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
          : text || ' '}
      </span>
    </span>
  )
})

const DiffPreview = React.memo(function DiffPreview({
  edit,
  index,
  isDraft,
  isStreaming,
  language,
  replaceAll,
  showCounts = true,
  showIndex = true
}: {
  edit: EditPreview
  index: number
  isDraft: boolean
  isStreaming: boolean
  language: string
  replaceAll?: boolean
  showCounts?: boolean
  showIndex?: boolean
}): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const code = React.useMemo(() => edit.lines.map((line) => line.text).join('\n'), [edit.lines])
  const { isFallback, source, tokenLines } = useStreamingCodeHighlight({
    code,
    isStreaming,
    language,
    viewportRef: containerRef
  })
  const highlighted = !isFallback && source.code === code && source.language === language

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const handleCopy = React.useCallback(() => {
    const unified = edit.lines
      .map((line) =>
        line.kind === 'omitted'
          ? `... (${line.omittedCount} unchanged ${line.omittedCount === 1 ? 'line' : 'lines'})`
          : `${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}${line.text}`
      )
      .join('\n')
    void navigator.clipboard?.writeText(unified).then(() => {
      setCopied(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
    })
  }, [edit.lines])

  const copyLabel = copied ? 'Copied diff' : 'Copy diff'
  const heading = isDraft ? 'Proposed change' : 'Applied change'
  const showHeader = isDraft || showIndex || replaceAll

  return (
    <div
      className="group/diff relative border-b border-border-hairline last:border-b-0"
      ref={containerRef}
    >
      {showHeader ? (
        <div className="flex items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-2.5 py-1 text-[11px] text-text-tertiary">
          <span>{showIndex ? `${heading} ${index + 1}` : heading}</span>
          {replaceAll !== undefined && (
            <span className="font-medium text-text-primary">
              {replaceAll ? 'Replace all occurrences' : 'Replace once'}
            </span>
          )}
          <div className="flex items-center gap-1.5">
            {showCounts && (
              <span className="flex items-center gap-1.5 font-mono tabular-nums">
                <span className="text-(--chat-diff-added)">+{edit.addedCount}</span>
                <span className="text-(--chat-diff-removed)">-{edit.removedCount}</span>
              </span>
            )}
            <IconTooltipButton
              className="size-5 rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
              icon={
                <IconSwap
                  className="size-3"
                  from={<CopyIcon aria-hidden="true" className="size-3" />}
                  state={copied ? 'to' : 'from'}
                  to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
                />
              }
              ink={false}
              label={copyLabel}
              size="icon-xs"
              type="button"
              onClick={handleCopy}
            />
          </div>
        </div>
      ) : (
        <div
          className={cn(
            'pointer-events-none sticky top-1.5 z-10 flex h-0 justify-end overflow-visible px-1.5 transition-opacity duration-150 ease-ui-out [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/diff:opacity-100 focus-within:opacity-100 motion-reduce:transition-none',
            copied && 'opacity-100'
          )}
        >
          <IconTooltipButton
            className="pointer-events-auto size-5 rounded-md border border-border-hairline bg-code-header text-text-tertiary shadow-hairline transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
            icon={
              <IconSwap
                className="size-3"
                from={<CopyIcon aria-hidden="true" className="size-3" />}
                state={copied ? 'to' : 'from'}
                to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
              />
            }
            ink={false}
            label={copyLabel}
            size="icon-xs"
            type="button"
            onClick={handleCopy}
          />
        </div>
      )}
      <pre className="tool-trace__diff m-0 min-w-max font-mono text-xs leading-5 text-foreground">
        {edit.lines.map((line, lineIndex) =>
          line.kind === 'omitted' ? (
            <span
              className="tool-trace__diff-line text-[11px] text-text-tertiary"
              data-kind="omitted"
              key={`${lineIndex}-omitted`}
            >
              <span className="tool-trace__diff-marker">⋯</span>
              <span>
                {line.omittedCount} unchanged {line.omittedCount === 1 ? 'line' : 'lines'}
              </span>
            </span>
          ) : (
            <DiffLine
              kind={line.kind}
              key={`${lineIndex}-${line.kind}`}
              text={line.text}
              tokens={highlighted ? tokenLines?.[lineIndex] : undefined}
            />
          )
        )}
      </pre>
    </div>
  )
})

/**
 * The edit tool only receives changed ranges, not source line numbers. Presenting
 * those ranges as a diff keeps that uncertainty honest while retaining +/- context.
 */
const EditToolTrace = React.memo(function EditToolTrace({
  edits,
  isTruncated,
  language,
  isStreaming = false,
  isDraft = false
}: {
  edits: EditTrace[]
  isTruncated: boolean
  language: string
  /** An edit remains a proposal until the tool produces a successful result. */
  isDraft?: boolean
  isStreaming?: boolean
}): React.JSX.Element {
  const previews = React.useMemo(() => edits.map(editPreview), [edits])
  const multiple = previews.length > 1

  if (!edits.length) return <p className="text-xs text-text-tertiary">Preview truncated</p>

  return (
    <div
      aria-busy={isStreaming}
      className="tool-trace__detail overflow-hidden"
      data-state={isStreaming ? 'streaming' : isDraft ? 'draft' : 'complete'}
    >
      <div
        aria-label="File diff"
        aria-live="off"
        className="tool-trace__content overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="log"
        tabIndex={0}
      >
        {previews.map((edit, index) => (
          <DiffPreview
            edit={edit}
            index={index}
            isDraft={isDraft}
            isStreaming={isStreaming}
            key={index}
            language={language}
            replaceAll={edits[index].replaceAll}
            showCounts={multiple}
            showIndex={multiple}
          />
        ))}
      </div>
      {isTruncated ? (
        <p className="border-t border-border-hairline px-2.5 py-1.5 text-xs text-text-tertiary">
          Preview truncated
        </p>
      ) : null}
    </div>
  )
})

export { DiffLine, DiffPreview, EditToolTrace }
