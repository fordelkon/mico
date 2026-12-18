import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  formatProgramProgress,
  type ToolProgramStep
} from '@mico/coding-agent/contracts'
import { Spinner } from '@mico/ui'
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
      className={
        active
          ? 'flex items-start gap-2 rounded-md bg-surface-secondary/75 px-2 py-2'
          : 'flex items-start gap-2 py-2 first:pt-0 last:pb-0'
      }
    >
      <span
        className={
          active
            ? 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-brand/55 bg-surface-primary font-mono text-[11px] font-medium tabular-nums text-foreground'
            : 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border-subtle bg-surface-primary font-mono text-[11px] tabular-nums text-text-secondary'
        }
      >
        {index + 1}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{step.tool}</span>
          {Object.entries(step.input).map(([key, value]) => (
            <span
              className="inline-flex min-w-0 max-w-full items-baseline gap-1 rounded border border-border-subtle/80 bg-surface-primary/70 px-1.5 py-0.5 text-[11px]"
              key={key}
            >
              <span className="text-text-tertiary">{key}:</span>
              {value instanceof Object ? (
                <span className="font-medium text-brand">From step {value.from_step}</span>
              ) : (
                <code className="whitespace-pre-wrap font-mono text-foreground">
                  {String(value)}
                </code>
              )}
            </span>
          ))}
          {active && (
            <span className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-foreground">
              <Spinner
                aria-hidden="true"
                className="size-3 text-brand motion-reduce:animate-none"
              />
              Running
            </span>
          )}
        </div>
        {filter && <p className="font-mono text-[11px] text-text-tertiary">{filter}</p>}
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
              <ReadStep active={index === current} index={index} key={index} step={step} />
            ))}
          </ol>
        )}
        {settled && output !== undefined && (
          <div className={steps ? 'mt-3 border-t border-border-subtle pt-2.5' : undefined}>
            <p
              className={
                failed
                  ? 'mb-1 text-[11px] font-medium text-destructive'
                  : 'mb-1 text-[11px] font-medium text-foreground'
              }
            >
              {failed ? 'Error' : 'Final result'}
            </p>
            <pre
              className={
                failed
                  ? 'm-0 overflow-x-auto rounded-md border border-danger-border/40 bg-danger-surface/35 p-2.5 font-mono text-xs whitespace-pre-wrap text-destructive'
                  : 'm-0 overflow-x-auto rounded-md border border-border-subtle bg-surface-primary/65 p-2.5 font-mono text-xs whitespace-pre-wrap text-foreground'
              }
            >
              {output || '(No output)'}
            </pre>
            {presentation?.isTruncated && (
              <p className="mt-1 text-[11px] text-text-tertiary">Preview truncated.</p>
            )}
          </div>
        )}
      </>
    )
  }
}

export { getProgramTrace }
