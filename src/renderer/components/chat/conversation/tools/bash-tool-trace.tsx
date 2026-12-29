import { IconSwap, IconTooltipButton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, CopyIcon, Maximize2Icon, Minimize2Icon, WrapTextIcon } from 'lucide-react'
import * as React from 'react'

import { useReadingPreference } from '../../../settings/appearances/reading-preferences'
import { stripTerminalControlSequences } from './terminal-output'
import type { ToolOutputStreamChunk } from './tool-trace'
import { useTraceScroll } from './use-trace-scroll'

function normalizeTerminalChunk(text: string): string {
  return stripTerminalControlSequences(text).replaceAll('\r\n', '\n')
}

const normalizedChunkCache = new WeakMap<
  ToolOutputStreamChunk,
  { readonly raw: string; readonly segment: ToolOutputStreamChunk | null }
>()

function getNormalizedChunkSegment(chunk: ToolOutputStreamChunk): ToolOutputStreamChunk | null {
  const cached = normalizedChunkCache.get(chunk)
  if (cached && cached.raw === chunk.text) return cached.segment
  const clean = normalizeTerminalChunk(chunk.text)
  const segment = clean ? Object.freeze({ stream: chunk.stream, text: clean }) : null
  normalizedChunkCache.set(chunk, { raw: chunk.text, segment })
  return segment
}

const BashOutputSegment = React.memo(function BashOutputSegment({
  segment
}: {
  readonly segment: ToolOutputStreamChunk
}): React.JSX.Element {
  return <span data-stream={segment.stream}>{segment.text}</span>
})

const BashToolTrace = React.memo(function BashToolTrace({
  chunks,
  command,
  isError = false,
  isStreaming = false,
  output,
  stderr,
  isTruncated
}: {
  chunks?: readonly ToolOutputStreamChunk[]
  command?: string
  isError?: boolean
  isStreaming?: boolean
  output: string
  stderr?: string
  isTruncated: boolean
}): React.JSX.Element {
  const [copiedCommand, setCopiedCommand] = React.useState(false)
  const [copiedOutput, setCopiedOutput] = React.useState(false)
  const [expandedHeight, setExpandedHeight] = React.useState(false)
  const wrap = useReadingPreference('wrap')
  const [wrapOverride, setWrapOverride] = React.useState<boolean>()
  const wrapLines = wrapOverride ?? wrap
  const copyCommandTimerRef = React.useRef<number | undefined>(undefined)
  const copyOutputTimerRef = React.useRef<number | undefined>(undefined)

  const segments = React.useMemo<readonly ToolOutputStreamChunk[]>(() => {
    if (chunks?.length) {
      const cleaned: ToolOutputStreamChunk[] = []
      for (const chunk of chunks) {
        const segment = getNormalizedChunkSegment(chunk)
        if (segment) cleaned.push(segment)
      }
      return cleaned
    }
    const cleanOutput = normalizeTerminalChunk(output)
    const cleanStderr = stderr ? normalizeTerminalChunk(stderr) : ''
    const result: ToolOutputStreamChunk[] = []
    if (cleanOutput) {
      result.push({
        stream: 'stdout',
        text: cleanStderr && !cleanOutput.endsWith('\n') ? `${cleanOutput}\n` : cleanOutput
      })
    }
    if (cleanStderr) {
      result.push({ stream: 'stderr', text: cleanStderr })
    }
    return result
  }, [chunks, output, stderr])

  const segmentsRef = React.useRef(segments)
  React.useLayoutEffect(() => {
    segmentsRef.current = segments
  }, [segments])

  const hasOutput = segments.length > 0
  const lastSegment = segments.at(-1)
  const scrollKey = isStreaming
    ? `${segments.length}:${lastSegment?.stream ?? ''}:${lastSegment?.text ?? ''}`
    : undefined
  const { contentRef, viewportRef, onScroll } = useTraceScroll(isStreaming, scrollKey)

  React.useEffect(
    () => () => {
      if (copyCommandTimerRef.current) window.clearTimeout(copyCommandTimerRef.current)
      if (copyOutputTimerRef.current) window.clearTimeout(copyOutputTimerRef.current)
    },
    []
  )

  const copyCommand = React.useCallback(async () => {
    if (!command) return
    await navigator.clipboard?.writeText(command)
    setCopiedCommand(true)
    if (copyCommandTimerRef.current) window.clearTimeout(copyCommandTimerRef.current)
    copyCommandTimerRef.current = window.setTimeout(() => setCopiedCommand(false), 1800)
  }, [command])

  const copyOutput = React.useCallback(async () => {
    const currentSegments = segmentsRef.current
    if (currentSegments.length === 0) return
    const copyableOutput = currentSegments.map((segment) => segment.text).join('')
    if (!copyableOutput) return
    await navigator.clipboard?.writeText(copyableOutput)
    setCopiedOutput(true)
    if (copyOutputTimerRef.current) window.clearTimeout(copyOutputTimerRef.current)
    copyOutputTimerRef.current = window.setTimeout(() => setCopiedOutput(false), 1800)
  }, [])

  const toggleWrapLines = React.useCallback(
    (): void => setWrapOverride((current) => !(current ?? wrap)),
    [wrap]
  )

  const heightToggleLabel = expandedHeight ? 'Collapse output' : 'Expand output'
  const copyCommandLabel = copiedCommand ? 'Copied command' : 'Copy command'
  const copyOutputLabel = copiedOutput ? 'Copied output' : 'Copy output'
  const wrapLabel = wrapLines ? 'Disable line wrap' : 'Wrap lines'

  return (
    <div
      aria-busy={isStreaming}
      className="tool-trace__detail overflow-hidden"
      data-error={isError ? 'true' : undefined}
      data-state={isStreaming ? 'streaming' : 'complete'}
    >
      {command || hasOutput ? (
        <div className="tool-trace__command flex items-start justify-between gap-2">
          {command ? (
            <div className="flex min-w-0 flex-1 items-start gap-2 font-mono text-xs leading-5">
              <span aria-hidden="true" className="select-none text-text-tertiary">
                $
              </span>
              <pre
                aria-label="Command"
                className="m-0 min-w-0 flex-1 whitespace-pre-wrap wrap-break-word font-mono text-foreground"
              >
                {command}
              </pre>
            </div>
          ) : (
            <span className="self-center text-[11px] font-medium text-text-tertiary">Output</span>
          )}
          <div className="-my-0.5 -mr-0.5 flex shrink-0 items-center gap-0.5">
            {command ? (
              <IconTooltipButton
                className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
                icon={
                  <IconSwap
                    from={<CopyIcon aria-hidden="true" className="size-3.5" />}
                    state={copiedCommand ? 'to' : 'from'}
                    to={<CheckIcon aria-hidden="true" className="size-3.5 text-success" />}
                  />
                }
                ink={false}
                label={copyCommandLabel}
                size="icon-xs"
                tooltip={copyCommandLabel}
                type="button"
                onClick={copyCommand}
              />
            ) : null}
            {command && hasOutput ? (
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border-hairline" />
            ) : null}
            {hasOutput ? (
              <>
                <IconTooltipButton
                  aria-pressed={wrapLines}
                  className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none motion-reduce:active:scale-100"
                  icon={<WrapTextIcon aria-hidden="true" className="size-3.5" />}
                  ink={false}
                  label={wrapLabel}
                  size="icon-xs"
                  tooltip={wrapLabel}
                  type="button"
                  onClick={toggleWrapLines}
                />
                <IconTooltipButton
                  className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
                  icon={
                    <IconSwap
                      from={<CopyIcon aria-hidden="true" className="size-3.5" />}
                      state={copiedOutput ? 'to' : 'from'}
                      to={<CheckIcon aria-hidden="true" className="size-3.5 text-success" />}
                    />
                  }
                  ink={false}
                  label={copyOutputLabel}
                  size="icon-xs"
                  tooltip={copyOutputLabel}
                  type="button"
                  onClick={copyOutput}
                />
                <IconTooltipButton
                  aria-pressed={expandedHeight}
                  className="rounded-lg text-text-tertiary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
                  icon={
                    expandedHeight ? (
                      <Minimize2Icon aria-hidden="true" className="size-3.5" />
                    ) : (
                      <Maximize2Icon aria-hidden="true" className="size-3.5" />
                    )
                  }
                  ink={false}
                  label={heightToggleLabel}
                  size="icon-xs"
                  tooltip={heightToggleLabel}
                  type="button"
                  onClick={() => setExpandedHeight((current) => !current)}
                />
              </>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        aria-label="Terminal output"
        aria-live="off"
        className="agent-activity__terminal-viewport"
        data-error={isError ? 'true' : undefined}
        data-expanded={expandedHeight ? 'true' : undefined}
        ref={viewportRef}
        role="log"
        tabIndex={0}
        onScroll={onScroll}
      >
        <div ref={contentRef}>
          {hasOutput ? (
            <pre
              className={cn(
                'm-0 px-3 py-2 font-mono text-xs leading-5 text-foreground/90',
                wrapLines ? 'min-w-0 whitespace-pre-wrap wrap-anywhere' : 'min-w-max whitespace-pre'
              )}
            >
              <code>
                {segments.map((segment, index) => (
                  <BashOutputSegment key={index} segment={segment} />
                ))}
              </code>
            </pre>
          ) : (
            <p className="px-3 py-2 text-xs text-text-secondary">
              {isStreaming ? 'Waiting for output…' : 'No output.'}
            </p>
          )}
        </div>
      </div>
      {isTruncated ? (
        <div className="border-t border-border-hairline px-2.5 py-1 text-xs text-text-tertiary">
          Output truncated
        </div>
      ) : null}
    </div>
  )
})

export { BashToolTrace }
