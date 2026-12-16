import {
  checkboxRecipe,
  markTouched,
  REVEAL_DASH,
  REVEAL_WHEN_CHECKED,
  REVEAL_WHEN_INDETERMINATE,
  useInk,
  useMergedRef
} from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, MinusIcon } from 'lucide-react'
import { Checkbox as CheckboxPrimitive } from 'radix-ui'
import * as React from 'react'

export type CheckboxProps = React.ComponentProps<typeof CheckboxPrimitive.Root> & {
  ink?: boolean
  seed?: string | number
}

function Checkbox({
  className,
  ink = true,
  seed,
  disabled,
  ref,
  onClickCapture,
  ...props
}: CheckboxProps) {
  const invalid = props['aria-invalid'] === true || props['aria-invalid'] === 'true'
  const forcedFocus = 'data-focus-visible' in props
  const { hostRef, hostProps, node } = useInk({
    recipe: checkboxRecipe,
    params: { disabled: Boolean(disabled), invalid },
    kind: 'checkbox',
    seed,
    layers: forcedFocus ? 'all' : undefined,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLButtonElement>(hostRef, ref)

  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      ref={mergedRef}
      {...hostProps}
      disabled={disabled}
      onClickCapture={(e) => {
        markTouched(e)
        onClickCapture?.(e)
      }}
      className={cn(
        'group/checkbox peer relative isolate inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-border-default bg-surface-primary text-primary-foreground outline-none transition-colors after:absolute after:-inset-1.5',
        'data-[state=checked]:border-brand data-[state=checked]:bg-brand data-[state=indeterminate]:border-brand data-[state=indeterminate]:bg-brand',
        'focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1',
        'aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50',
        'data-[ink-ready]:border-transparent data-[ink-ready]:bg-transparent data-[ink-ready]:focus-visible:ring-0 data-[ink-ready]:data-[state=checked]:border-transparent data-[ink-ready]:data-[state=checked]:bg-transparent data-[ink-ready]:data-[state=indeterminate]:border-transparent data-[ink-ready]:data-[state=indeterminate]:bg-transparent',
        REVEAL_DASH,
        REVEAL_WHEN_CHECKED,
        REVEAL_WHEN_INDETERMINATE,
        'group-hover/field:[&>svg_[data-layer=hover]]:visible group-hover/field:[&>svg_[data-layer=hover]]:opacity-100',
        'has-[+[data-slot=label]:hover]:[&>svg_[data-layer=hover]]:visible has-[+[data-slot=label]:hover]:[&>svg_[data-layer=hover]]:opacity-100',
        'has-[+[data-slot=field-label]:hover]:[&>svg_[data-layer=hover]]:visible has-[+[data-slot=field-label]:hover]:[&>svg_[data-layer=hover]]:opacity-100',
        className
      )}
      {...props}
    >
      {node}
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="pointer-events-none flex items-center justify-center text-current group-data-[ink-ready]/checkbox:hidden forced-colors:group-data-[ink-ready]/checkbox:flex"
      >
        <CheckIcon
          aria-hidden="true"
          className="hidden size-3 stroke-[2.75] group-data-[state=checked]/checkbox:block"
        />
        <MinusIcon
          aria-hidden="true"
          className="hidden size-3 stroke-[2.75] group-data-[state=indeterminate]/checkbox:block"
        />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
