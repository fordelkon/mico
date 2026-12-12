import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  formatProgramProgress,
  type ToolProgramStep
} from '@mico/coding-agent/contracts'
import type * as React from 'react'
import type { ToolActivityPart } from './tool-trace'

function ReadStep({
  step,
  index,
  active
}: {
  step: ToolProgramStep
  index: number
  active: boolean
}): React.JSX.Element {
  const { select } = step
  const filter = [
    select?.contains && `Contains ${JSON.stringify(select.contains)}`,
    select?.skip && `Skip ${select.skip}`,
    select?.take && `Take ${select.take}`,
    select?.count && 'Count lines'
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li
      aria-current={active ? 'step' : undefined}
      className="flex items-baseline gap-2 py-1.5 first:pt-0 last:pb-0"
    >
      <span className="shrink-0 tabular-nums text-text-secondary">{index + 1}.</span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <span className="font-medium text-foreground">{step.tool}</span>
          {Object.entries(step.input).map(([key, value]) => (
            <span key={key} className="min-w-0">
              {key}{' '}
              {value instanceof Object ? (
                <span className="font-medium text-foreground">From step {value.from_step}</span>
              ) : (
                <code className="whitespace-pre-wrap text-foreground">{String(value)}</code>
              )}
            </span>
          ))}
          {active && <span className="font-medium text-foreground">Running</span>}
        </div>
        {filter && <p>{filter}</p>}
      </div>
    </li>
  )
}

function getProgramTrace(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  isRunning: boolean
) {
  const steps = ChatToolTraceInputSchema.safeParse(part.input).data?.steps
  const failed = part.state === 'output-error'
  const settled = failed || part.state === 'output-available'
  const output = presentation?.type === 'read' ? presentation.content : part.errorText
  if (!steps && output === undefined) return null
  const current =
    isRunning && !settled
      ? (steps?.findLastIndex((_, index) =>
          part.liveOutput?.preview.includes(formatProgramProgress(index + 1))
        ) ?? -1)
      : -1
  const text = failed
    ? output?.split('\n', 1)[0]?.slice(0, 160) || 'See error details.'
    : !steps
      ? 'Step details unavailable.'
      : current >= 0
        ? `Step ${current + 1} of ${steps.length} · ${steps[current].tool}`
        : `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} · ${steps.map((step) => step.tool).join(' → ')}`
  return {
    text,
    isError: failed,
    details: (
      <>
        {steps && (
          <ol aria-label="Read steps" className="divide-y divide-border-subtle">
            {steps.map((step, index) => (
              <ReadStep step={step} index={index} key={index} active={index === current} />
            ))}
          </ol>
        )}
        {settled && output !== undefined && (
          <div className={steps ? 'mt-3 border-t border-border-subtle pt-2' : undefined}>
            <p className="font-medium text-foreground">{failed ? 'Error' : 'Final result'}</p>
            <pre
              className={failed ? 'whitespace-pre-wrap text-destructive' : 'whitespace-pre-wrap'}
            >
              {output || '(No output)'}
            </pre>
            {presentation?.isTruncated && <p>Preview truncated.</p>}
          </div>
        )}
      </>
    )
  }
}

export { getProgramTrace }
