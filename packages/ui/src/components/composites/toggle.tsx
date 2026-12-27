import { Button } from '@mico/ui/components/primitives/button'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

type ToggleProps = Omit<
  React.ComponentProps<typeof Button>,
  'aria-checked' | 'asChild' | 'children' | 'onClick' | 'role' | 'size' | 'type' | 'variant'
> & {
  /** Whether the switch is on. */
  checked: boolean
  /** Called with the requested state after an enabled user interaction. */
  onCheckedChange: (checked: boolean) => void
}

/** An accessible, controlled switch with an interruptible thumb transition. */
function Toggle({
  checked,
  className,
  disabled,
  ink = false,
  onCheckedChange,
  ...props
}: ToggleProps) {
  return (
    <Button
      aria-checked={checked}
      className={cn(
        'group/toggle relative h-5 w-8 rounded-full border border-text-tertiary bg-secondary p-0 shadow-none transition-[background-color,border-color,transform,scale] duration-150 ease-ui-out after:absolute after:-inset-1.5 hover:border-text-secondary hover:bg-secondary active:scale-[0.97] data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:hover:border-primary data-[state=checked]:hover:bg-primary/90 motion-reduce:transition-none motion-reduce:active:scale-100 forced-colors:data-[state=checked]:border-[Highlight] forced-colors:data-[state=checked]:bg-[Highlight]',
        className
      )}
      data-slot="toggle"
      data-state={checked ? 'checked' : 'unchecked'}
      disabled={disabled}
      ink={ink}
      onClick={() => onCheckedChange(!checked)}
      role="switch"
      type="button"
      variant="ghost"
      {...props}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-px size-4 translate-x-0 rounded-full bg-text-tertiary shadow-hairline transition-transform duration-160 ease-ui-out will-change-transform group-data-[state=checked]/toggle:translate-x-3 group-data-[state=checked]/toggle:bg-primary-foreground motion-reduce:transition-none motion-reduce:will-change-auto forced-colors:bg-[ButtonText] forced-colors:group-data-[state=checked]/toggle:bg-[HighlightText]"
        data-slot="toggle-thumb"
      />
    </Button>
  )
}

export { Toggle, type ToggleProps }
