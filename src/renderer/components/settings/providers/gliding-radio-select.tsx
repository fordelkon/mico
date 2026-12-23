import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  type RadioSelectOption
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

type GlidingRadioSelectProps<Value extends string> = {
  'aria-label': string
  className?: string
  contentClassName?: string
  disabled?: boolean
  onValueChange: (value: Value) => void
  options: readonly RadioSelectOption<Value>[]
  value: Value
}

function GlidingRadioSelect<Value extends string>({
  'aria-label': ariaLabel,
  className,
  contentClassName,
  disabled = false,
  onValueChange,
  options,
  value
}: GlidingRadioSelectProps<Value>): React.JSX.Element {
  const selectedOption = options.find((option) => option.value === value)
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLElement>()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          aria-label={ariaLabel}
          className={`group/radio-select w-fit justify-between rounded-lg border-border-subtle bg-surface-primary hover:bg-surface-hover ${className ?? ''}`}
          disabled={disabled}
          ink={false}
          type="button"
          variant="outline"
        >
          {selectedOption?.label}
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 text-text-tertiary transition-transform duration-150 ease-out group-data-[state=open]/radio-select:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className={`w-max max-w-[calc(100vw-4rem)] ${contentClassName ?? ''}`}
        ink={false}
      >
        <DropdownMenuRadioGroup
          className="relative"
          {...containerProps}
          onValueChange={(nextValue) => {
            const nextOption = options.find((option) => option.value === nextValue)
            if (nextOption) onValueChange(nextOption.value)
          }}
          value={value}
        >
          <span
            {...highlightProps}
            className={`${highlightProps.className} inset-x-0 rounded-md bg-accent`}
          />
          {options.map((option) => (
            <DropdownMenuRadioItem
              {...getItemProps(option.value)}
              className="relative z-10 hover:bg-transparent focus:bg-transparent"
              key={option.value}
              value={option.value}
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { GlidingRadioSelect, type GlidingRadioSelectProps }
