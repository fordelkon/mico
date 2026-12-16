import { Button } from '@mico/ui'
import { CheckIcon, CopyIcon } from 'lucide-react'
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
  const copyTimerRef = React.useRef<number | undefined>(undefined)
  const cleanOutput = React.useMemo(() => stripTerminalControlSequences(output), [output])
  const cleanStderr = React.useMemo(
    () => (stderr ? stripTerminalControlSequences(stderr) : undefined),
    [stderr]
  )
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
    copyTimerRef.current = window.setTimeout(() => setCopiedCommand(false), 1600)
  }, [command])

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
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={copiedCommand ? 'Copied command' : 'Copy command'}
            title={copiedCommand ? 'Copied command' : 'Copy command'}
            className="-my-0.5 -mr-0.5 shrink-0 rounded-full text-text-tertiary hover:bg-background/70 hover:text-foreground"
            onClick={copyCommand}
          >
            {copiedCommand ? (
              <CheckIcon aria-hidden="true" className="size-3.5" />
            ) : (
              <CopyIcon aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      ) : null}
      <div
        aria-label="Terminal output"
        aria-live="off"
        className="agent-activity__terminal-viewport"
        ref={viewportRef}
        tabIndex={0}
        onScroll={onScroll}
        role="log"
      >
        <div ref={contentRef}>
          {cleanOutput ? (
            <div className="border-b border-border-subtle last:border-b-0">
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
            <div
              data-stream="stderr"
              className="border-t border-destructive/25 border-l-2 border-l-destructive/60 bg-destructive/5 first:border-t-0"
            >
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
      {isTruncated ? (
        <p className="px-2.5 py-1.5 text-xs text-text-tertiary">Output truncated.</p>
      ) : null}
    </div>
  )
})

export { BashToolTrace }
