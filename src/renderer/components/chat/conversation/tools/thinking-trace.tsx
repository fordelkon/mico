import { Button } from '@mico/ui'
import { ChevronDownIcon, LightbulbIcon } from 'lucide-react'
import * as React from 'react'
import { useReadingPreferences } from '../../../settings/appearances/reading-preferences'
import { useTraceScroll } from './use-trace-scroll'

type ThinkingTraceProps = {
  excerptText?: string
  id: string
  isStreaming: boolean
  labelOverride?: string
  text: string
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
  const { reasoning } = useReadingPreferences()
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
  const excerpt = !isThinking ? (excerptText ?? text).trim().split('\n')[0].slice(0, 160) : ''

  if (!text && !isThinking) return null

  const triggerContent = (
    <>
      <span className="agent-activity__node" data-state={isThinking ? 'running' : undefined}>
        <LightbulbIcon aria-hidden="true" className="size-3.5" />
      </span>
      <span className={isThinking ? 'agent-activity__shimmer' : 'agent-activity__action'}>
        {label}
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
          className="agent-activity__trigger hover:bg-transparent hover:text-text-secondary aria-expanded:bg-transparent aria-expanded:text-text-secondary"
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
          className="thinking-block__panel-inner whitespace-pre-wrap"
          id={contentId}
          inert={!expanded}
        >
          {hasOpened || expanded ? (
            <div
              className="thinking-block__reading"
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
