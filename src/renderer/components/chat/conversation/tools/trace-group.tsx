import { Button } from '@mico/ui'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

import { useReadingPreference } from '../../../settings/appearances/reading-preferences'
import {
  firstErrorLine,
  getToolActivityState,
  type ToolActivityPart,
  ToolNode,
  type ToolNodeState,
  ToolTrace
} from './tool-trace'

type ToolTraceGroupProps = {
  isLive?: boolean
  parts: ToolActivityPart[]
}

function areToolTraceGroupPropsEqual(
  previous: ToolTraceGroupProps,
  next: ToolTraceGroupProps
): boolean {
  if (previous.isLive !== next.isLive || previous.parts.length !== next.parts.length) return false
  for (let index = 0; index < previous.parts.length; index += 1) {
    if (previous.parts[index] !== next.parts[index]) return false
  }
  return true
}

/**
 * Consecutive read calls collapse into one group line, like Claude Code's
 * collapsed read groups: `Read N files`, with each file's path, result, and
 * inspectable content available after expanding the group.
 */
const ToolTraceGroup = React.memo(function ToolTraceGroup({
  isLive = true,
  parts
}: ToolTraceGroupProps): React.JSX.Element {
  const tools = useReadingPreference('tools')
  const [userExpanded, setExpanded] = React.useState<boolean>()
  const [hasOpened, setHasOpened] = React.useState(false)
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const isSingle = parts.length === 1
  const isExpanded = isSingle || (userExpanded ?? tools === 'all')
  const preserveReading = (): void => {
    if (isSingle) {
      setHasOpened(true)
      setExpanded(true)
    }
  }

  let isRunning = false
  let hasError = false
  let incomplete = 0
  let failed = 0
  let awaiting = 0
  let denied = 0
  let firstFailure: ToolActivityPart | undefined
  for (const part of parts) {
    const state = getToolActivityState(part, isLive)
    if (state === 'executing' || state === 'preparing' || state === 'streaming-output') {
      isRunning = true
    } else if (state === 'failed') {
      hasError = true
      failed += 1
      if (!firstFailure) firstFailure = part
    } else if (state === 'incomplete') {
      incomplete += 1
    } else if (state === 'awaiting-approval') {
      awaiting += 1
    } else if (state === 'denied') {
      denied += 1
    }
  }

  const nodeState: ToolNodeState = hasError
    ? 'error'
    : isRunning || awaiting
      ? 'running'
      : incomplete || denied
        ? 'incomplete'
        : 'success'
  const fileCount = `${parts.length} ${parts.length === 1 ? 'file' : 'files'}`
  const awaitingSummary = awaiting ? `${awaiting} awaiting approval` : null
  const label = isRunning
    ? ['Reading', `${fileCount}…`, awaitingSummary].filter(Boolean).join(' ')
    : failed || incomplete || awaiting || denied
      ? [
          `${parts.length} ${parts.length === 1 ? 'file read' : 'file reads'}`,
          failed ? `${failed} failed` : null,
          denied ? `${denied} denied` : null,
          incomplete ? `${incomplete} interrupted` : null,
          awaitingSummary
        ]
          .filter(Boolean)
          .join(', ')
      : `Read ${fileCount}`
  const contentId = `tool-trace-group-${parts[0]?.toolCallId ?? '0'}`
  const shouldRenderChildren = hasOpened || isExpanded

  return (
    <section
      className="thinking-block agent-activity__trace w-full min-w-0 text-sm"
      data-open={isExpanded}
      data-single={isSingle}
      data-animate-disclosure={animateDisclosure}
      onFocusCapture={preserveReading}
      onClickCapture={preserveReading}
    >
      {!isSingle && (
        <Button
          aria-controls={contentId}
          aria-expanded={isExpanded}
          aria-label={label}
          className="agent-activity__trigger hover:text-text-secondary aria-expanded:text-text-secondary"
          ink={false}
          variant="ghost"
          onClick={(event) => {
            setAnimateDisclosure(event.detail > 0)
            const nextExpanded = !isExpanded
            if (nextExpanded) setHasOpened(true)
            setExpanded(nextExpanded)
          }}
        >
          <ToolNode state={nodeState} toolName="Read" />
          <span className="agent-activity__action tabular-nums">{label}</span>
          <span aria-hidden="true" className="thinking-block__chevron">
            <ChevronDownIcon className="size-3.5" />
          </span>
        </Button>
      )}
      {!isSingle && firstFailure ? (
        <div className="agent-activity__result agent-activity__result--error">
          {firstErrorLine(firstFailure.errorText)}
        </div>
      ) : null}
      <div className="thinking-block__panel">
        <div
          aria-hidden={!isExpanded}
          className="thinking-block__panel-inner"
          id={contentId}
          inert={!isExpanded}
        >
          {shouldRenderChildren &&
            parts.map((part) => <ToolTrace isActive={isLive} key={part.toolCallId} part={part} />)}
        </div>
      </div>
    </section>
  )
}, areToolTraceGroupPropsEqual)

export { ToolTraceGroup }
