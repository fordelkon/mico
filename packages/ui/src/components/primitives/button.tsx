import { buttonRecipe, useInk, useInkContext, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'
import * as React from 'react'

const INK_SWIPE =
  'hover:[&>svg[data-ink]_[data-part=swipe]]:animate-[ll-wipe_var(--ll-dur-sheet)_var(--ll-ease-out)_both]'

const buttonVariants = cva(
  "group/button relative isolate inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform,scale,translate] duration-150 ease-out outline-none select-none not-data-[ink-ready]:active:scale-[0.98] motion-reduce:not-data-[ink-ready]:active:scale-100 data-[ink-ready]:active:translate-y-(--ll-press-sink) motion-reduce:data-[ink-ready]:active:translate-y-0 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 data-[ink-ready]:border-transparent data-[ink-ready]:bg-transparent data-[ink-ready]:shadow-none data-[ink-ready]:focus-visible:border-transparent data-[ink-ready]:focus-visible:ring-0 disabled:pointer-events-none disabled:opacity-50 data-[ink-ready]:disabled:text-(--ll-pencil-text) aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[ink-ready]:aria-disabled:text-(--ll-pencil-text) aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/90 data-[ink-ready]:hover:bg-transparent',
        outline:
          'border-border bg-transparent hover:bg-accent hover:text-accent-foreground aria-expanded:bg-accent aria-expanded:text-accent-foreground data-[ink-ready]:hover:bg-transparent data-[ink-ready]:aria-expanded:bg-transparent',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_6%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground data-[ink-ready]:hover:bg-transparent data-[ink-ready]:aria-expanded:bg-transparent',
        ghost: `bg-transparent hover:bg-accent hover:text-accent-foreground aria-expanded:bg-accent aria-expanded:text-accent-foreground data-[ink-ready]:hover:bg-transparent data-[ink-ready]:aria-expanded:bg-transparent ${INK_SWIPE}`,
        destructive:
          'border-danger-border bg-danger-surface text-danger hover:bg-danger-surface/90 focus-visible:border-danger-border focus-visible:ring-danger-border/40 data-[ink-ready]:text-destructive-foreground data-[ink-ready]:hover:bg-transparent',
        link: `text-primary underline-offset-4 hover:underline data-[ink-ready]:hover:no-underline ${INK_SWIPE}`
      },
      size: {
        default:
          'h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([data-ink]):not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-md px-2.5 text-[0.8rem] has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([data-ink]):not([class*='size-'])]:size-3.5",
        lg: 'h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        icon: 'size-8',
        'icon-xs': "size-6 rounded-md [&_svg:not([data-ink]):not([class*='size-'])]:size-3",
        'icon-sm': 'size-7 rounded-md',
        'icon-lg': 'size-9'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

function Button({
  className,
  variant = 'default',
  size = 'default',
  asChild = false,
  ink = true,
  seed,
  disabled,
  children,
  ref,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    ink?: boolean
    seed?: string | number
  }) {
  const v = variant ?? 'default'
  const s = size ?? 'default'
  const { enabled: inkEnabled } = useInkContext()
  const inkActive = ink && inkEnabled
  const pill = Boolean(className?.split(/\s+/).includes('rounded-full'))
  const forced = 'data-focus-visible' in props || 'data-pressed' in props
  const { hostRef, hostProps, node } = useInk({
    recipe: buttonRecipe,
    params: { variant: v, size: s, disabled: Boolean(disabled), pill },
    kind: 'button',
    seed,
    layers: forced ? 'all' : undefined,
    enabled: ink
  })
  const buttonRef = useMergedRef<HTMLButtonElement>(hostRef, ref)
  // SAFETY: Radix Slot attaches the forwarded ref to the child HTMLElement when asChild is enabled.
  const slotRef = useMergedRef<HTMLElement>(hostRef, ref as React.Ref<HTMLElement> | undefined)
  const sharedClassName = cn(buttonVariants({ variant: v, size: s, className }))

  if (asChild) {
    return (
      <Slot.Root
        data-slot="button"
        data-variant={v}
        data-size={s}
        data-ink-sink={inkActive ? 'self' : undefined}
        ref={slotRef}
        className={sharedClassName}
        {...hostProps}
        {...props}
      >
        <Slot.Slottable>{children}</Slot.Slottable>
        {node}
      </Slot.Root>
    )
  }

  return (
    <button
      data-slot="button"
      data-variant={v}
      data-size={s}
      data-ink-sink={inkActive ? 'self' : undefined}
      ref={buttonRef}
      disabled={disabled}
      className={sharedClassName}
      {...hostProps}
      {...props}
    >
      {node}
      {children}
    </button>
  )
}

export { Button, buttonVariants }
