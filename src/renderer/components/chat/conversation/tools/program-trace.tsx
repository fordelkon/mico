import {
  ChatToolTraceInputSchema,
  type ChatToolTracePresentation,
  formatProgramProgress,
  ItemRefSchema,
  StepRefSchema,
  TemplateValueSchema,
  type ToolProgramStep,
  type ToolProgramValue
} from '@mico/coding-agent/contracts'
import { Spinner } from '@mico/ui'
import type * as React from 'react'
import type { ToolActivityPart } from './tool-trace'

function renderStepArgumentValue(value: ToolProgramValue): React.JSX.Element {
  if (Array.isArray(value)) {
    return (
      <code className="whitespace-pre-wrap font-mono text-foreground">{JSON.stringify(value)}</code>
    )
  }
  if (value instanceof Object) {
    const stepRef = StepRefSchema.safeParse(value)
    if (stepRef.success) {
      const suffix = stepRef.data.as === 'number' ? ' (number)' : ''
      return (
        <span className="font-medium text-brand">
          From step {stepRef.data.from_step}
          {suffix}
        </span>
      )
    }
    const itemRef = ItemRefSchema.safeParse(value)
    if (itemRef.success) {
      const suffix = itemRef.data.as === 'number' ? ' (number)' : ''
      return <span className="font-medium text-brand">Each item{suffix}</span>
    }
    const templateValue = TemplateValueSchema.safeParse(value)
    if (templateValue.success) {
      return (
        <code className="whitespace-pre-wrap font-mono text-brand">
          {templateValue.data.template}
        </code>
      )
    }
    return (
      <code className="whitespace-pre-wrap font-mono text-foreground">{JSON.stringify(value)}</code>
    )
  }
  return <code className="whitespace-pre-wrap font-mono text-foreground">{String(value)}</code>
}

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
    step.for_each &&
      `For each from step ${step.for_each.from_step}${step.for_each.max_items ? ` (max ${step.for_each.max_items})` : ''}`,
    step.when && `When step ${step.when.from_step} ${step.when.condition}`,
    select?.json_extract?.length && `JSON ${select.json_extract.join(', ')}`,
    select?.strip_header && 'Strip header',
    select?.contains && `Contains ${JSON.stringify(select.contains)}`,
    select?.exclude && `Exclude ${JSON.stringify(select.exclude)}`,
    select?.regex && `Regex /${select.regex}/`,
    select?.field && `Field[${select.field.index}] by ${JSON.stringify(select.field.delimiter)}`,
    select?.unique && 'Unique',
    select?.sort && `Sort ${select.sort}`,
    select?.skip && `Skip ${select.skip}`,
    select?.take && `Take ${select.take}`,
    select?.tail && `Tail ${select.tail}`,
    select?.count && 'Count lines',
    step.continue_on_error && 'Continue on error'
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li
      aria-current={active ? 'step' : undefined}
      className={
        active
          ? 'flex items-start gap-2 bg-surface-well px-3 py-2'
          : 'flex items-start gap-2 px-3 py-2'
      }
    >
      <span
        className={
          active
            ? 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-brand-border bg-brand-surface font-mono text-[11px] font-medium tabular-nums text-foreground'
            : 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border-hairline bg-surface-primary font-mono text-[11px] tabular-nums text-text-secondary'
        }
      >
        {index + 1}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{step.tool}</span>
          {Object.entries(step.input).map(([key, value]) => (
            <span
              className="inline-flex min-w-0 max-w-full items-baseline gap-1 rounded border border-border-hairline bg-surface-well px-1.5 py-0.5 text-[11px]"
              key={key}
            >
              <span className="text-text-tertiary">{key}:</span>
              {renderStepArgumentValue(value)}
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
          <ol aria-label="Read steps" className="divide-y divide-border-hairline">
            {steps.map((step, index) => (
              <ReadStep active={index === current} index={index} key={index} step={step} />
            ))}
          </ol>
        )}
        {settled && output !== undefined && (
          <div className={steps ? 'border-t border-border-hairline' : undefined}>
            <p
              className={
                failed
                  ? 'border-b border-(--chat-stderr-border) bg-(--chat-stderr-surface) px-3 py-1.5 text-[11px] font-medium text-destructive'
                  : 'border-b border-border-hairline bg-code-header px-3 py-1.5 text-[11px] font-medium text-text-secondary'
              }
            >
              {failed ? 'Error' : 'Final result'}
            </p>
            <pre
              className={
                failed
                  ? 'm-0 overflow-x-auto border-l-2 border-l-(--chat-stderr-accent) bg-(--chat-stderr-surface) p-3 font-mono text-xs whitespace-pre-wrap text-destructive'
                  : 'm-0 overflow-x-auto bg-code-body p-3 font-mono text-xs whitespace-pre-wrap text-foreground'
              }
            >
              {output || '(No output)'}
            </pre>
            {presentation?.isTruncated && (
              <p className="border-t border-border-hairline px-3 py-1.5 text-[11px] text-text-tertiary">
                Preview truncated.
              </p>
            )}
          </div>
        )}
      </>
    )
  }
}

export { getProgramTrace }
