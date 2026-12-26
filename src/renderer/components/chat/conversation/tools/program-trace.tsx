import {
  type ChatToolTracePresentation,
  formatProgramProgress,
  type ToolProgramStep,
  type ToolProgramValue
} from '@mico/protocol'
import { Button, Spinner } from '@mico/ui'
import * as React from 'react'
import { decodeJsonValue } from './json-decode'
import {
  decodeItemRef,
  decodeStepRef,
  decodeTemplateValue,
  decodeToolProgramSteps
} from './program-trace-decoder'
import type { ToolActivityPart } from './tool-trace'

const INITIAL_PROGRAM_STEPS = 6

function renderStepArgumentValue(value: ToolProgramValue): React.JSX.Element {
  if (Array.isArray(value)) {
    return (
      <code className="whitespace-pre-wrap font-mono text-foreground">{JSON.stringify(value)}</code>
    )
  }
  if (value instanceof Object) {
    const decoded = decodeJsonValue(value)
    const stepRef = decodeStepRef(decoded)
    if (stepRef) {
      const suffix = stepRef.as === 'number' ? ' (number)' : ''
      return (
        <span className="font-medium text-brand">
          From step {stepRef.from_step}
          {suffix}
        </span>
      )
    }
    const itemRef = decodeItemRef(decoded)
    if (itemRef) {
      const suffix = itemRef.as === 'number' ? ' (number)' : ''
      return <span className="font-medium text-brand">Each item{suffix}</span>
    }
    const templateValue = decodeTemplateValue(decoded)
    if (templateValue) {
      return (
        <code className="whitespace-pre-wrap font-mono text-brand">{templateValue.template}</code>
      )
    }
    return (
      <code className="whitespace-pre-wrap font-mono text-foreground">{JSON.stringify(value)}</code>
    )
  }
  return <code className="whitespace-pre-wrap font-mono text-foreground">{String(value)}</code>
}

function buildFilterParts(step: ToolProgramStep): React.ReactNode[] {
  const { select } = step
  const parts: React.ReactNode[] = []
  if (step.for_each) {
    parts.push(
      `For each from step ${step.for_each.from_step}${step.for_each.max_items ? ` (max ${step.for_each.max_items})` : ''}`
    )
  }
  if (step.when) parts.push(`When step ${step.when.from_step} ${step.when.condition}`)
  if (select?.json_extract?.length) {
    parts.push(
      <React.Fragment key="json">
        JSON <code className="font-mono">{select.json_extract.join(', ')}</code>
      </React.Fragment>
    )
  }
  if (select?.strip_header) parts.push('Strip header')
  if (select?.contains) {
    parts.push(
      <React.Fragment key="contains">
        Contains <code className="font-mono">{JSON.stringify(select.contains)}</code>
      </React.Fragment>
    )
  }
  if (select?.exclude) {
    parts.push(
      <React.Fragment key="exclude">
        Exclude <code className="font-mono">{JSON.stringify(select.exclude)}</code>
      </React.Fragment>
    )
  }
  if (select?.regex) {
    parts.push(
      <React.Fragment key="regex">
        Regex <code className="font-mono">/{select.regex}/</code>
      </React.Fragment>
    )
  }
  if (select?.field) {
    parts.push(
      <React.Fragment key="field">
        Field {select.field.index} by{' '}
        <code className="font-mono">{JSON.stringify(select.field.delimiter)}</code>
      </React.Fragment>
    )
  }
  if (select?.unique) parts.push('Unique')
  if (select?.sort) parts.push(`Sort ${select.sort}`)
  if (select?.skip) parts.push(`Skip ${select.skip}`)
  if (select?.take) parts.push(`Take ${select.take}`)
  if (select?.tail) parts.push(`Tail ${select.tail}`)
  if (select?.count) parts.push('Count lines')
  if (step.continue_on_error) parts.push('Continue on error')
  return parts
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
  const filterParts = buildFilterParts(step)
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
            ? 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-brand-surface text-[11px] font-medium tabular-nums text-foreground'
            : 'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-well text-[11px] tabular-nums text-text-secondary'
        }
      >
        {index + 1}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{step.tool}</span>
          {Object.entries(step.input).map(([key, value]) => (
            <span
              className="inline-flex min-w-0 max-w-full items-baseline gap-1 rounded bg-surface-well px-1.5 py-0.5 text-[11px]"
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
                aria-label={undefined}
                className="size-3 text-brand motion-reduce:animate-none"
                role={undefined}
              />
              Running
            </span>
          )}
        </div>
        {filterParts.length > 0 && (
          <p className="text-[11px] text-text-tertiary">
            {filterParts.map((part, partIndex) => (
              <React.Fragment key={partIndex}>
                {partIndex > 0 ? ', ' : null}
                {part}
              </React.Fragment>
            ))}
          </p>
        )}
      </div>
    </li>
  )
}

function ReadStepList({
  steps,
  current
}: {
  steps: readonly ToolProgramStep[]
  current: number
}): React.JSX.Element {
  const [showAll, setShowAll] = React.useState(false)
  const needsCap = steps.length > INITIAL_PROGRAM_STEPS
  const visibleCount = showAll
    ? steps.length
    : Math.max(INITIAL_PROGRAM_STEPS, current >= INITIAL_PROGRAM_STEPS ? current + 1 : 0)
  const visibleSteps = steps.slice(0, visibleCount)

  return (
    <div>
      <ol aria-label="Read steps" className="divide-y divide-border-hairline">
        {visibleSteps.map((step, index) => (
          <ReadStep active={index === current} index={index} key={index} step={step} />
        ))}
      </ol>
      {needsCap ? (
        <div className="border-t border-border-hairline px-3 py-1.5">
          <Button
            className="-ml-1.5 px-1.5"
            ink={false}
            onClick={() => setShowAll((open) => !open)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {showAll ? 'Show less' : 'Show more'}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function getProgramTrace(
  part: ToolActivityPart,
  presentation: ChatToolTracePresentation | undefined,
  isRunning: boolean
) {
  const steps = decodeToolProgramSteps(part.input)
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
    ? output?.split('\n', 1)[0]?.slice(0, 160) || 'Read sequence failed.'
    : !steps
      ? 'Step details unavailable.'
      : current >= 0
        ? `Step ${current + 1} of ${steps.length}: ${steps[current].tool}`
        : `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} (${steps.map((step) => step.tool).join(' → ')})`
  return {
    text,
    isError: failed,
    details: (
      <>
        {steps && <ReadStepList current={current} steps={steps} />}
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
                  ? 'm-0 overflow-x-auto bg-(--chat-stderr-surface) p-3 font-mono text-xs whitespace-pre-wrap text-destructive'
                  : 'm-0 overflow-x-auto bg-code-body p-3 font-mono text-xs whitespace-pre-wrap text-foreground'
              }
            >
              {output || '(No output)'}
            </pre>
            {presentation?.isTruncated && (
              <p className="border-t border-border-hairline px-3 py-1.5 text-[11px] text-text-tertiary">
                Preview truncated
              </p>
            )}
          </div>
        )}
      </>
    )
  }
}

export { getProgramTrace }
