import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { ChevronUpIcon, Minimize2Icon } from 'lucide-react'
import * as React from 'react'

function ChatContextEstimate({
  measurement,
  canCompact,
  onCompact
}: {
  measurement: ContextMeasurement
  canCompact: boolean
  onCompact: () => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const {
    estimatedInputTokens: input,
    applicationInputBudgetTokens: budget,
    shortenedToolResults: shortened
  } = measurement
  const percent = budget ? (input / budget) * 100 : 0
  const share = percent > 0 && percent < 1 ? '<1' : Math.round(percent)
  const details = (
    <>
      {shortened && (
        <span>
          {shortened} tool {shortened === 1 ? 'result' : 'results'} shortened for this request. The
          original results remain in the conversation.
        </span>
      )}
      <span>
        Token counts vary by provider and exclude hidden state. The model context limit is unknown.
      </span>
    </>
  )
  return (
    <div className="mx-auto w-full max-w-[50rem] px-4 text-xs text-text-secondary sm:px-6">
      <Popover open={open} onOpenChange={setOpen}>
        <TooltipProvider>
          <Tooltip>
            <PopoverTrigger asChild>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="-ml-2 h-7 max-w-full gap-2 px-2 text-xs font-normal tabular-nums"
                >
                  {budget && (
                    <span
                      aria-hidden="true"
                      className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-current/20"
                    >
                      <span
                        className="block h-full rounded-full bg-current"
                        style={{ width: `${Math.min(100, percent)}%` }}
                      />
                    </span>
                  )}
                  Approximate input: {input.toLocaleString()} tokens
                  <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
            </PopoverTrigger>
            {!open && (
              <TooltipContent
                align="start"
                className="flex-col items-start leading-relaxed"
                sideOffset={6}
              >
                {budget && (
                  <span className="font-medium">
                    {share}% of the {budget.toLocaleString()}-token application budget used
                  </span>
                )}
                {details}
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
        <PopoverContent
          side="top"
          align="start"
          aria-label="Conversation context"
          className="max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,90vw)] gap-3 overflow-y-auto rounded-xl p-4 text-xs leading-relaxed motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
        >
          <div className="flex items-center justify-between gap-3 text-sm font-medium">
            Conversation context
            {budget && (
              <span className="text-xs tabular-nums text-text-secondary">{share}% used</span>
            )}
          </div>
          {budget && (
            <div
              className="h-1 w-full shrink-0 overflow-hidden rounded-full bg-current/15"
              aria-hidden="true"
            >
              <div
                className="h-full rounded-full bg-current"
                style={{ width: `${Math.min(100, percent)}%` }}
              />
            </div>
          )}
          <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 tabular-nums">
            <dt>Last request</dt>
            <dd className="text-right">~{input.toLocaleString()} tokens</dd>
            {budget && (
              <>
                <dt>Application budget</dt>
                <dd className="text-right">{budget.toLocaleString()} tokens</dd>
              </>
            )}
          </dl>
          <div className="flex flex-col gap-1 text-text-secondary">{details}</div>
          <p className="border-t border-border-subtle pt-3 text-text-secondary">
            Compact context asks your model to summarize earlier turns. The original conversation
            and your draft stay here.
            {!canCompact && ' Wait for the current operation to finish.'}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-end text-xs"
            disabled={!canCompact}
            onClick={() => {
              setOpen(false)
              onCompact()
            }}
          >
            <Minimize2Icon aria-hidden="true" />
            Compact context
          </Button>
        </PopoverContent>
      </Popover>
    </div>
  )
}

export { ChatContextEstimate }
