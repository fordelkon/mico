import { Button } from '@mico/ui'
import { ChevronDownIcon, LightbulbIcon } from 'lucide-react'
import * as React from 'react'
import { useReadingPreference } from '../../../settings/appearances/reading-preferences'
import { ElapsedSecondsLabel } from './tool-trace-parts'
import { useTraceScroll } from './use-trace-scroll'

type ThinkingTraceProps = {
  excerptText?: string
  id: string
  isStreaming: boolean
  labelOverride?: string
  text: string
}

function extractThinkingExcerpt(sourceText: string, isThinking: boolean): string {
  const trimmed = sourceText.trim()
  if (!trimmed) return ''
  if (!isThinking) {
    const firstNewline = trimmed.indexOf('\n')
    const firstLine = firstNewline === -1 ? trimmed : trimmed.slice(0, firstNewline)
    return firstLine.slice(0, 160)
  }
  let end = trimmed.length
  while (end > 0) {
    const prevNewline = trimmed.lastIndexOf('\n', end - 1)
    const line = trimmed.slice(prevNewline + 1, end).trim()
    if (line.length > 0) return line.slice(0, 160)
    if (prevNewline === -1) break
    end = prevNewline
  }
  return ''
}

/** The settled excerpt is taken from the provider's text, never generated separately. */
const ThinkingTrace = React.memo(function ThinkingTrace({
  excerptText,
  id,
  isStreaming,
  labelOverride,
  text
}: ThinkingTraceProps): React.JSX.Element | null {
  // The reasoning part's own lifecycle state gates isStreaming upstream, so the
  // label follows the reasoning-end chunk instead of list position.
  const isThinking = isStreaming
  const reasoning = useReadingPreference('reasoning')
  const [manualOpen, setExpanded] = React.useState<boolean>()
  const expanded =
    manualOpen ?? (reasoning === 'expanded' || (reasoning === 'streaming' && isThinking))
  const [hasOpened, setHasOpened] = React.useState(false)
  const followActive = expanded && isThinking
  const { contentRef, viewportRef, onScroll } = useTraceScroll(
    followActive,
    followActive ? text : undefined
  )
  const [animateDisclosure, setAnimateDisclosure] = React.useState(false)
  const contentId = `thinking-${id}`
  const label = labelOverride ?? (isThinking ? 'Thinking' : 'Thought')
  const sourceText = excerptText ?? text
  const excerpt = React.useMemo(
    () => extractThinkingExcerpt(sourceText, isThinking),
    [isThinking, sourceText]
  )

  if (!text && !isThinking) return null

  const triggerContent = (
    <>
      <span className="agent-activity__node" data-state={isThinking ? 'running' : undefined}>
        <LightbulbIcon aria-hidden="true" className="size-3.5" />
      </span>
      <span
        className={
          isThinking
            ? 'shrink-0 font-medium text-text-secondary tabular-nums'
            : 'agent-activity__action tabular-nums'
        }
      >
        {label}
        <ElapsedSecondsLabel
          active={isThinking}
          className="font-normal text-text-tertiary"
          minSeconds={1}
          prefix=" · "
        />
      </span>
      {!expanded && excerpt ? (
        <span className="thinking-block__excerpt" title={excerpt}>
          {excerpt}
        </span>
      ) : null}
      {text ? (
        <span aria-hidden="true" className="thinking-block__chevron">
          <ChevronDownIcon className="size-3.5" />
        </span>
      ) : null}
    </>
  )

  return (
    <section
      className="thinking-block agent-activity__trace w-full min-w-0 text-sm text-text-tertiary"
      data-open={expanded}
      data-animate-disclosure={animateDisclosure}
    >
      {text ? (
        <Button
          aria-label={label}
          aria-controls={contentId}
          aria-expanded={expanded}
          className="agent-activity__trigger hover:text-text-secondary aria-expanded:text-text-secondary"
          ink={false}
          variant="ghost"
          onClick={(event) => {
            setAnimateDisclosure(event.detail > 0)
            setHasOpened(true)
            setExpanded(!expanded)
          }}
        >
          {triggerContent}
        </Button>
      ) : (
        <div aria-label={label} className="agent-activity__trigger">
          {triggerContent}
        </div>
      )}
      <div className="thinking-block__panel" data-testid="thinking-panel">
        <div
          aria-hidden={!expanded}
          className="thinking-block__panel-inner whitespace-pre-wrap wrap-break-word"
          id={contentId}
          inert={!expanded}
        >
          {hasOpened || expanded ? (
            <div
              className="thinking-block__reading wrap-break-word"
              aria-label="Reasoning"
              ref={viewportRef}
              onScroll={onScroll}
              tabIndex={0}
            >
              <div ref={contentRef}>{text}</div>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
})

export { ThinkingTrace, type ThinkingTraceProps }
