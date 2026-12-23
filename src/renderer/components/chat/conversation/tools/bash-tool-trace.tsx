import { Button } from '@mico/ui'
import { CheckIcon, CopyIcon, Maximize2Icon, Minimize2Icon } from 'lucide-react'
import * as React from 'react'

import { ChatCodeBlock } from '../../../markdown/chat-code-block'
import { stripTerminalControlSequences } from './terminal-output'
import { useTraceScroll } from './use-trace-scroll'

const BashToolTrace = React.memo(function BashToolTrace({
  command,
  isStreaming = false,
  output,
  stderr,
  isTruncated
}: {
  command?: string
  isStreaming?: boolean
  output: string
  stderr?: string
  isTruncated: boolean
}): React.JSX.Element {
  const [copiedCommand, setCopiedCommand] = React.useState(false)
  const [expandedHeight, setExpandedHeight] = React.useState(false)
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const cleanOutput = React.useMemo(() => stripTerminalControlSequences(output), [output])
  const cleanStderr = React.useMemo(
    () => (stderr ? stripTerminalControlSequences(stderr) : undefined),
    [stderr]
  )
  const hasOutput = Boolean(cleanOutput || cleanStderr)
  const scrollKey = isStreaming
    ? cleanStderr
      ? `${cleanOutput}\u0000${cleanStderr}`
      : cleanOutput
    : undefined
  const { contentRef, viewportRef, onScroll } = useTraceScroll(isStreaming, scrollKey)

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const copyCommand = React.useCallback(async () => {
    if (!command) return
    await navigator.clipboard?.writeText(command)
    setCopiedCommand(true)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopiedCommand(false), 1800)
  }, [command])

  const heightToggleLabel = expandedHeight ? 'Collapse terminal height' : 'Expand terminal height'

  return (
    <div aria-busy={isStreaming} className="tool-trace__detail overflow-hidden">
      {command ? (
        <div className="tool-trace__command flex items-start justify-between gap-2">
          <pre
            aria-label="Command"
            className="m-0 min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere font-mono"
          >
            {command}
          </pre>
          <div className="-my-0.5 -mr-0.5 flex shrink-0 items-center gap-0.5">
            {hasOutput && (
              <Button
                aria-label={heightToggleLabel}
                aria-pressed={expandedHeight}
                className="rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
                ink={false}
                size="icon-xs"
                title={heightToggleLabel}
                type="button"
                variant="ghost"
                onClick={() => setExpandedHeight((current) => !current)}
              >
                {expandedHeight ? (
                  <Minimize2Icon aria-hidden="true" className="size-3.5" />
                ) : (
                  <Maximize2Icon aria-hidden="true" className="size-3.5" />
                )}
              </Button>
            )}
            <Button
              aria-label={copiedCommand ? 'Copied command' : 'Copy command'}
              className="rounded-lg text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
              ink={false}
              size="icon-xs"
              title={copiedCommand ? 'Copied command' : 'Copy command'}
              type="button"
              variant="ghost"
              onClick={copyCommand}
            >
              {copiedCommand ? (
                <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
              ) : (
                <CopyIcon aria-hidden="true" className="size-3.5" />
              )}
            </Button>
          </div>
        </div>
      ) : null}
      <div
        aria-label="Terminal output"
        aria-live="off"
        className="agent-activity__terminal-viewport"
        data-expanded={expandedHeight ? 'true' : undefined}
        ref={viewportRef}
        role="log"
        tabIndex={0}
        onScroll={onScroll}
      >
        <div ref={contentRef}>
          {cleanOutput ? (
            <div className="border-b border-border-hairline last:border-b-0">
              <ChatCodeBlock
                code={cleanOutput}
                isStreaming={isStreaming}
                language="text"
                outputLabel="Output"
                showLineNumbers={false}
              />
            </div>
          ) : (
            !cleanStderr && (
              <p className="px-3 py-2 text-xs text-text-secondary">
                {isStreaming ? 'Waiting for output…' : 'No output.'}
              </p>
            )
          )}
          {cleanStderr ? (
            <div data-stream="stderr">
              <ChatCodeBlock
                code={cleanStderr}
                isStreaming={isStreaming}
                language="text"
                outputLabel="Standard error"
                showLineNumbers={false}
              />
            </div>
          ) : null}
        </div>
      </div>
      {isTruncated || (!command && hasOutput) ? (
        <div className="flex items-center justify-between gap-2 border-t border-border-hairline px-2.5 py-1 text-xs text-text-tertiary">
          <span>{isTruncated ? 'Output truncated.' : null}</span>
          {!command && hasOutput ? (
            <Button
              aria-label={heightToggleLabel}
              aria-pressed={expandedHeight}
              className="h-5 gap-1 px-1.5 text-[11px] text-text-tertiary hover:text-foreground"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => setExpandedHeight((current) => !current)}
            >
              {expandedHeight ? (
                <>
                  <Minimize2Icon aria-hidden="true" className="size-3" />
                  Shorter
                </>
              ) : (
                <>
                  <Maximize2Icon aria-hidden="true" className="size-3" />
                  Taller
                </>
              )}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

export { BashToolTrace }
