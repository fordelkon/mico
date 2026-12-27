import type { ModelReasoningCapabilities, ThinkingSelection } from '@mico/protocol'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { ChevronDownIcon, CircleOffIcon, LightbulbIcon } from 'lucide-react'
import * as React from 'react'

import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type ThinkingSelectorProps = {
  disabled: boolean
  onValueChange: (selection: ThinkingSelection) => void
  reasoningCapabilities: ModelReasoningCapabilities
  value: ThinkingSelection
}

const labels = {
  none: 'Off',
  auto: 'On',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max'
} satisfies Record<Exclude<ThinkingSelection, 'default'>, string>

const shortLabels = {
  none: 'Off',
  auto: 'On',
  minimal: 'Min',
  low: 'L',
  medium: 'M',
  high: 'H',
  xhigh: 'XH',
  max: 'Max'
} satisfies Record<Exclude<ThinkingSelection, 'default'>, string>

const ThinkingSelector = React.memo(function ThinkingSelector({
  disabled,
  onValueChange,
  reasoningCapabilities,
  value
}: ThinkingSelectorProps): React.JSX.Element {
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLElement>()
  const selected = value === 'default' ? 'auto' : value
  const { menuOpen, onMenuOpenChange, tooltipOpen, onTooltipOpenChange } =
    useMenuTooltipSuppression()
  const hasEffortLevels = reasoningCapabilities.selectableEfforts.some(
    (effort) => effort !== 'none' && effort !== 'auto'
  )
  const labelFor = (effort: ThinkingSelection): string => {
    const normalized = effort === 'default' ? 'auto' : effort
    return normalized === 'auto' && hasEffortLevels ? 'Auto' : labels[normalized]
  }
  const selectedLabel = labelFor(selected)
  const shortLabel = selected === 'auto' && hasEffortLevels ? 'A' : shortLabels[selected]

  return (
    <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
      <EnsureComposerTooltipProvider>
        <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={`Thinking effort: ${selectedLabel}`}
                className="chat-thinking-selector__trigger h-7 min-w-0 shrink gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary"
                disabled={disabled}
                ink={false}
                type="button"
                variant="ghost"
              >
                {selected === 'none' ? (
                  <CircleOffIcon aria-hidden="true" className="size-3.5 shrink-0" />
                ) : (
                  <LightbulbIcon aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                <span className="chat-composer-footer__label truncate">{selectedLabel}</span>
                <span
                  aria-hidden="true"
                  className="chat-thinking-selector__short hidden text-[11px] font-medium tabular-nums"
                >
                  {shortLabel}
                </span>
                <ChevronDownIcon
                  aria-hidden="true"
                  className="chat-composer-footer__chevron size-3.5 text-muted-foreground"
                />
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {menuOpen ? null : (
            <TooltipContent side="top" sideOffset={6}>
              Thinking: {selectedLabel}
            </TooltipContent>
          )}
        </Tooltip>
      </EnsureComposerTooltipProvider>
      <DropdownMenuContent
        align="end"
        className="min-w-44 max-w-[calc(100vw-2rem)] p-1.5"
        seed="thinking-selector"
        side="top"
        sideOffset={8}
      >
        <DropdownMenuLabel className="px-2 py-1 text-xs font-medium text-muted-foreground">
          Thinking
        </DropdownMenuLabel>
        <div className="relative" onMouseLeave={clearHighlight}>
          <span
            {...highlightProps}
            className={`${highlightProps.className} inset-x-0 rounded-md bg-accent`}
          />
          <DropdownMenuRadioGroup
            value={selected}
            onValueChange={(selection) => {
              if (!disabled)
                // SAFETY: The radio group only offers canonical thinking-effort values.
                onValueChange(selection as ThinkingSelection)
            }}
          >
            {reasoningCapabilities.selectableEfforts.map((selection, index) => (
              <DropdownMenuRadioItem
                {...getItemProps(index)}
                className="relative z-10 rounded-md px-2 py-1.5 pr-8 text-sm hover:bg-transparent focus:bg-transparent"
                disabled={disabled}
                key={selection}
                value={selection}
              >
                {labelFor(selection)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
})

export { labels as thinkingEffortLabels, ThinkingSelector }
