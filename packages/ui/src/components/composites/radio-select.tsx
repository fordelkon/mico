import { Button } from '@mico/ui/components/primitives/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@mico/ui/components/primitives/dropdown-menu'
import { cn } from '@mico/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'

type RadioSelectOption<Value extends string> = {
  /** Content displayed in the trigger and its menu item. */
  label: React.ReactNode
  /** Stable value returned when the option is selected. */
  value: Value
}

type RadioSelectProps<Value extends string> = {
  /** Alignment relative to the trigger. Defaults to the menu's start alignment. */
  align?: React.ComponentProps<typeof DropdownMenuContent>['align']
  /** Preferred opening side; collision handling may choose another side. */
  side?: React.ComponentProps<typeof DropdownMenuContent>['side']
  /** Distance from the trigger, in pixels. Defaults to the menu's offset. */
  sideOffset?: React.ComponentProps<typeof DropdownMenuContent>['sideOffset']
  /** Optional element ID forwarded to the trigger button (for `<label htmlFor>` association). */
  id?: string
  /** Accessible name for the menu trigger. */
  'aria-label': string
  /** Called with the selected option value. */
  onValueChange: (value: Value) => void
  /** Choices available in the menu. */
  options: readonly RadioSelectOption<Value>[]
  /** Value of the selected option. */
  value: Value
  /** Additional classes for the trigger button. */
  className?: string
  /** Additional classes for the menu content. */
  contentClassName?: string
  /** Whether the trigger and menu are unavailable. */
  disabled?: boolean
  /** Whether the trigger button renders Looseleaf ink strokes. Defaults to true. */
  ink?: boolean
  /** Trigger button size. Defaults to 'default'. */
  size?: 'sm' | 'default'
}

/** A controlled button that selects one option from a dropdown menu. */
function RadioSelect<Value extends string>({
  align,
  side,
  sideOffset,
  id,
  'aria-label': ariaLabel,
  className,
  contentClassName,
  disabled = false,
  ink = true,
  onValueChange,
  options,
  size = 'default',
  value
}: RadioSelectProps<Value>): React.JSX.Element {
  const selectedOption = options.find((option) => option.value === value)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          id={id}
          aria-label={ariaLabel}
          className={cn('group/radio-select w-fit justify-between', className)}
          disabled={disabled}
          ink={ink}
          size={size}
          type="button"
          variant="outline"
        >
          {selectedOption?.label}
          <ChevronDownIcon
            aria-hidden="true"
            className="transition-transform duration-150 ease-ui-out group-data-[state=open]/radio-select:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        sideOffset={sideOffset}
        className={cn('w-max max-w-[calc(100vw-4rem)]', contentClassName)}
      >
        <DropdownMenuRadioGroup
          onValueChange={(nextValue) => {
            const nextOption = options.find((option) => option.value === nextValue)
            if (nextOption) onValueChange(nextOption.value)
          }}
          value={value}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export type { RadioSelectOption, RadioSelectProps }
export { RadioSelect }
