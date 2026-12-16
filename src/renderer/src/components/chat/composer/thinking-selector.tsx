import type { ModelReasoningCapabilities, ThinkingSelection } from '@mico/coding-agent/contracts'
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

import { EnsureComposerTooltipProvider } from './composer-tooltip-context'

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

const descriptions = {
  none: 'Disable extended thinking',
  auto: 'Let the model choose the right amount of reasoning',
  minimal: 'Fastest responses for straightforward tasks',
  low: 'Quick responses with minimal reasoning',
  medium: 'Balanced speed and reasoning depth',
  high: 'Deep reasoning for complex tasks',
  xhigh: 'Extra reasoning for the hardest tasks',
  max: 'Maximum reasoning for the most demanding tasks'
} satisfies Record<Exclude<ThinkingSelection, 'default'>, string>

function ThinkingSelector({
  disabled,
  onValueChange,
  reasoningCapabilities,
  value
}: ThinkingSelectorProps): React.JSX.Element {
  const { clearHighlight, getItemProps, highlightProps } = useGlidingHighlight<HTMLElement>()
  const selected = value === 'default' ? 'auto' : value
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [tooltipOpen, setTooltipOpen] = React.useState(false)

  const handleMenuOpenChange = React.useCallback((next: boolean): void => {
    setMenuOpen(next)
    if (next) setTooltipOpen(false)
  }, [])

  return (
    <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
      <EnsureComposerTooltipProvider>
        <Tooltip
          open={tooltipOpen && !menuOpen}
          onOpenChange={(next) => setTooltipOpen(!menuOpen && next)}
        >
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={`Thinking effort: ${labels[selected]}`}
                className="chat-thinking-selector__trigger h-7 min-w-0 shrink gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-muted/75 hover:text-text-primary"
                disabled={disabled}
                ink={false}
                type="button"
                variant="ghost"
              >
                {selected === 'none' ? (
                  <CircleOffIcon aria-hidden="true" className="size-4 shrink-0" />
                ) : (
                  <LightbulbIcon aria-hidden="true" className="size-4 shrink-0" />
                )}
                <span className="chat-composer-footer__label truncate">{labels[selected]}</span>
                <ChevronDownIcon
                  aria-hidden="true"
                  className="chat-composer-footer__chevron size-3.5 text-muted-foreground"
                />
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {menuOpen ? null : (
            <TooltipContent side="bottom">Thinking effort: {labels[selected]}</TooltipContent>
          )}
        </Tooltip>
      </EnsureComposerTooltipProvider>
      <DropdownMenuContent
        align="end"
        className="w-80 max-w-[calc(100vw-2rem)] p-2"
        seed="thinking-selector"
        side="top"
        sideOffset={8}
      >
        <DropdownMenuLabel className="mb-1 border-b border-border-subtle px-2 pb-2 pt-1.5">
          <p className="text-sm font-semibold text-foreground">Reasoning</p>
          <p className="mt-1 text-xs font-normal leading-5 text-muted-foreground">
            Adjust the reasoning effort for models that support extended thinking.
          </p>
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
                className="relative z-10 min-h-14 items-start gap-2 rounded-md px-2 py-2 pr-8 hover:bg-transparent focus:bg-transparent"
                disabled={disabled}
                key={selection}
                value={selection}
              >
                {selection === 'none' ? (
                  <CircleOffIcon aria-hidden="true" className="mt-0.5 size-4" />
                ) : (
                  <LightbulbIcon aria-hidden="true" className="mt-0.5 size-4" />
                )}
                <span className="grid gap-0.5">
                  <span className="font-medium">{labels[selection]}</span>
                  <span className="text-xs leading-4 text-muted-foreground">
                    {descriptions[selection]}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { ThinkingSelector }
