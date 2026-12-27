import {
  type CardTone,
  cardRecipe,
  markTouched,
  REVEAL_DASH,
  REVEAL_WHEN_CHECKED,
  radioRecipe,
  useInk,
  useMergedRef
} from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui'
import * as React from 'react'

interface RadioGroupContextValue {
  invalid: boolean
  disabled: boolean
}

const RadioGroupContext = React.createContext<RadioGroupContextValue>({
  invalid: false,
  disabled: false
})

export type RadioGroupProps = React.ComponentProps<typeof RadioGroupPrimitive.Root>

function RadioGroup({ className, ...props }: RadioGroupProps) {
  const invalid = props['aria-invalid'] === true || props['aria-invalid'] === 'true'
  const disabled = Boolean(props.disabled)
  const group = React.useMemo<RadioGroupContextValue>(
    () => ({ invalid, disabled }),
    [invalid, disabled]
  )

  return (
    <RadioGroupContext.Provider value={group}>
      <RadioGroupPrimitive.Root
        data-slot="radio-group"
        className={cn(
          'grid gap-3 data-[orientation=horizontal]:flex data-[orientation=horizontal]:flex-wrap data-[orientation=horizontal]:gap-x-6',
          className
        )}
        {...props}
      />
    </RadioGroupContext.Provider>
  )
}

export type RadioGroupItemProps = React.ComponentProps<typeof RadioGroupPrimitive.Item> & {
  ink?: boolean
  seed?: string | number
}

function RadioGroupItem({
  className,
  ink = true,
  seed,
  disabled,
  ref,
  onClickCapture,
  ...props
}: RadioGroupItemProps) {
  const group = React.useContext(RadioGroupContext)
  const invalid =
    props['aria-invalid'] === true ||
    props['aria-invalid'] === 'true' ||
    (group.invalid && props['aria-invalid'] === undefined)
  const isDisabled = Boolean(disabled) || group.disabled
  const { hostRef, hostProps, node } = useInk({
    recipe: radioRecipe,
    params: { disabled: isDisabled, invalid },
    kind: 'radio',
    seed,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLButtonElement>(hostRef, ref)

  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      ref={mergedRef}
      {...hostProps}
      disabled={disabled}
      onClickCapture={(e) => {
        markTouched(e)
        onClickCapture?.(e)
      }}
      className={cn(
        'group/radio peer relative isolate inline-flex aspect-square size-4 shrink-0 items-center justify-center rounded-full border border-border-default bg-surface-primary outline-none transition-colors after:absolute after:-inset-2',
        'data-[state=checked]:border-brand focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1',
        'aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50',
        'data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:focus-visible:ring-0 data-ink-ready:data-[state=checked]:border-transparent',
        REVEAL_DASH,
        REVEAL_WHEN_CHECKED,
        'group-hover/field:[&>svg_[data-layer=hover]]:visible group-hover/field:[&>svg_[data-layer=hover]]:opacity-100',
        'has-[+[data-slot=label]:hover]:[&>svg_[data-layer=hover]]:visible has-[+[data-slot=label]:hover]:[&>svg_[data-layer=hover]]:opacity-100',
        'has-[+[data-slot=field-label]:hover]:[&>svg_[data-layer=hover]]:visible has-[+[data-slot=field-label]:hover]:[&>svg_[data-layer=hover]]:opacity-100',
        className
      )}
      {...props}
    >
      {node}
      <RadioGroupPrimitive.Indicator
        data-slot="radio-group-indicator"
        className="pointer-events-none flex items-center justify-center group-data-ink-ready/radio:hidden forced-colors:group-data-ink-ready/radio:flex"
      >
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-brand forced-colors:bg-[Highlight]"
        />
      </RadioGroupPrimitive.Indicator>
    </RadioGroupPrimitive.Item>
  )
}

export type RadioCardItemProps = React.ComponentProps<typeof RadioGroupPrimitive.Item> & {
  ink?: boolean
  seed?: string | number
  tone?: CardTone
  radius?: number
  elevated?: boolean
}

function RadioCardItem({
  className,
  ink = true,
  seed,
  tone = 'card',
  radius = 12,
  elevated = false,
  disabled,
  ref,
  children,
  ...props
}: RadioCardItemProps) {
  const group = React.useContext(RadioGroupContext)
  const invalid =
    props['aria-invalid'] === true ||
    props['aria-invalid'] === 'true' ||
    (group.invalid && props['aria-invalid'] === undefined)
  const isDisabled = Boolean(disabled) || group.disabled
  const { hostRef, hostProps, node } = useInk({
    recipe: cardRecipe,
    params: { tone, radius, elevated, interactive: !isDisabled },
    kind: 'card',
    seed,
    still: isDisabled,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLButtonElement>(hostRef, ref)

  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-card-item"
      aria-invalid={invalid ? true : props['aria-invalid']}
      ref={mergedRef}
      {...hostProps}
      disabled={disabled}
      className={cn(
        "group/radio-card relative isolate flex w-full cursor-pointer flex-col gap-1 rounded-xl border border-border-subtle bg-card p-3.5 text-left text-card-foreground outline-none transition-[border-color,background-color,box-shadow,transform,scale] duration-150 ease-ui-out active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        'not-data-ink-ready:hover:border-border-strong not-data-ink-ready:hover:bg-surface-primary',
        'data-[state=checked]:border-brand data-[state=checked]:bg-brand/5 data-[state=checked]:ring-2 data-[state=checked]:ring-brand/25',
        'data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:ring-0 data-ink-ready:data-[state=checked]:border-transparent data-ink-ready:data-[state=checked]:bg-transparent data-ink-ready:data-[state=checked]:ring-0 data-ink-ready:data-[state=checked]:[&>svg[data-ink=card]]:[--ll-pencil:var(--ll-ink-you)] data-ink-ready:data-[state=checked]:[&>svg[data-ink=card]]:[--ll-card:color-mix(in_oklab,var(--brand)_10%,var(--card))]',
        'not-data-ink-ready:focus-visible:ring-2 not-data-ink-ready:focus-visible:ring-ring/50 not-data-ink-ready:focus-visible:ring-offset-2 not-data-ink-ready:focus-visible:ring-offset-background',
        'aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/30',
        'disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
        'forced-colors:data-[state=checked]:outline-2 forced-colors:data-[state=checked]:outline-[Highlight]',
        className
      )}
      {...props}
    >
      {node}
      {children}
    </RadioGroupPrimitive.Item>
  )
}

export { RadioCardItem, RadioGroup, RadioGroupItem }
