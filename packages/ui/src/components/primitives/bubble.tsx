import {
  type BubbleVariant,
  bubbleReactionsRecipe,
  bubbleRecipe,
  useInk,
  useMergedRef
} from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'
import * as React from 'react'

interface BubbleState {
  variant: BubbleVariant
  align: 'start' | 'end'
  ink: boolean
  seed?: string | number
}

const BubbleContext = React.createContext<BubbleState>({
  variant: 'default',
  align: 'start',
  ink: true
})

const BUBBLE_GROUP_CLASS =
  'flex min-w-0 flex-col gap-2 [&>[data-slot=bubble]:not(:last-child)_[data-part=tail]]:hidden'

function BubbleGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-group"
      className={className ? cn(BUBBLE_GROUP_CLASS, className) : BUBBLE_GROUP_CLASS}
      {...props}
    />
  )
}

const bubbleVariants = cva(
  'group/bubble relative flex w-fit max-w-[80%] min-w-0 flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end data-[variant=ghost]:max-w-full',
  {
    variants: {
      variant: {
        default:
          '*:data-[slot=bubble-content]:bg-primary *:data-[slot=bubble-content]:text-primary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-primary/80 *:data-[slot=bubble-content]:data-ink-ready:bg-transparent [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent',
        secondary:
          '*:data-[slot=bubble-content]:bg-secondary *:data-[slot=bubble-content]:text-secondary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_5%)] *:data-[slot=bubble-content]:data-ink-ready:bg-transparent [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent',
        muted:
          '*:data-[slot=bubble-content]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklab,var(--muted),var(--foreground)_5%)] *:data-[slot=bubble-content]:data-ink-ready:bg-transparent [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent',
        tinted:
          '*:data-[slot=bubble-content]:bg-[oklch(from_var(--primary)_0.93_calc(c*0.4)_h)] *:data-[slot=bubble-content]:text-foreground dark:*:data-[slot=bubble-content]:bg-[oklch(from_var(--primary)_0.3_calc(c*0.4)_h)] [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[oklch(from_var(--primary)_0.88_calc(c*0.5)_h)] dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-[oklch(from_var(--primary)_0.35_calc(c*0.5)_h)] *:data-[slot=bubble-content]:data-ink-ready:bg-transparent dark:*:data-[slot=bubble-content]:data-ink-ready:bg-transparent [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent dark:[&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent',
        outline:
          '*:data-[slot=bubble-content]:border-border *:data-[slot=bubble-content]:bg-background [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-input/30 *:data-[slot=bubble-content]:data-ink-ready:border-transparent *:data-[slot=bubble-content]:data-ink-ready:bg-transparent [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent dark:[&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent',
        ghost:
          'border-none *:data-[slot=bubble-content]:rounded-none *:data-[slot=bubble-content]:bg-transparent *:data-[slot=bubble-content]:p-0 [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted/50',
        destructive:
          '*:data-[slot=bubble-content]:bg-destructive/10 *:data-[slot=bubble-content]:text-destructive dark:*:data-[slot=bubble-content]:bg-destructive/20 [&>[data-slot=bubble-content]:is(button,a):hover]:bg-destructive/20 dark:[&>[data-slot=bubble-content]:is(button,a):hover]:bg-destructive/30 *:data-[slot=bubble-content]:data-ink-ready:bg-transparent dark:*:data-[slot=bubble-content]:data-ink-ready:bg-transparent *:data-[slot=bubble-content]:data-ink-ready:text-destructive-foreground [&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent dark:[&>[data-slot=bubble-content][data-ink-ready]:is(button,a):hover]:bg-transparent'
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

const BUBBLE_CONTENT_BASE =
  'relative isolate w-fit max-w-full min-w-0 rounded-xl border border-transparent px-3 py-2 text-sm leading-relaxed wrap-break-word group-data-[align=end]/bubble:self-end data-ink-ready:overflow-visible data-ink-ready:border-transparent [button]:text-left [button,a]:transition-colors [button,a]:outline-none [button,a]:focus-visible:border-ring [button,a]:focus-visible:ring-3 [button,a]:focus-visible:ring-ring/50 [button,a]:data-ink-ready:focus-visible:border-transparent [button,a]:data-ink-ready:focus-visible:ring-0'
const BUBBLE_CONTENT_GHOST_CLASS = `${BUBBLE_CONTENT_BASE} overflow-visible`
const BUBBLE_CONTENT_DEFAULT_CLASS = `${BUBBLE_CONTENT_BASE} overflow-hidden`

function Bubble({
  variant = 'default',
  align = 'start',
  ink,
  seed,
  className,
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof bubbleVariants> & {
    align?: 'start' | 'end'
    ink?: boolean
    seed?: string | number
  }) {
  const v: BubbleVariant = variant ?? 'default'
  const resolvedInk = ink ?? v !== 'ghost'
  const state = React.useMemo<BubbleState>(
    () => ({ variant: v, align, ink: resolvedInk, seed }),
    [v, align, resolvedInk, seed]
  )
  const baseClass = bubbleVariants({ variant: v })

  return (
    <BubbleContext.Provider value={state}>
      <div
        data-slot="bubble"
        data-variant={v}
        data-align={align}
        className={className ? cn(baseClass, className) : baseClass}
        {...props}
      />
    </BubbleContext.Provider>
  )
}

function BubbleContent({
  asChild = false,
  ink: inkProp,
  seed: seedProp,
  className,
  children,
  ref,
  ...props
}: React.ComponentProps<'div'> & {
  asChild?: boolean
  ink?: boolean
  seed?: string | number
}) {
  const { variant, align, ink: inheritedInk, seed: inheritedSeed } = React.useContext(BubbleContext)
  const resolvedInk = (inkProp ?? inheritedInk) && variant !== 'ghost'
  const resolvedSeed = seedProp ?? inheritedSeed
  const { hostRef, hostProps, node } = useInk({
    recipe: bubbleRecipe,
    params: { variant, tail: align, interactive: asChild },
    kind: 'bubble',
    seed: resolvedSeed,
    still: true,
    enabled: resolvedInk
  })
  // SAFETY: HTMLDivElement and Radix Slot children both extend HTMLElement.
  const mergedRef = useMergedRef<HTMLElement>(hostRef, ref as React.Ref<HTMLElement> | undefined)
  const baseClass = variant === 'ghost' ? BUBBLE_CONTENT_GHOST_CLASS : BUBBLE_CONTENT_DEFAULT_CLASS
  const sharedClassName = className ? cn(baseClass, className) : baseClass

  if (asChild) {
    return (
      <Slot.Root
        data-slot="bubble-content"
        ref={mergedRef}
        {...hostProps}
        className={sharedClassName}
        {...props}
      >
        <Slot.Slottable>{children}</Slot.Slottable>
        {node}
      </Slot.Root>
    )
  }

  return (
    <div
      data-slot="bubble-content"
      ref={mergedRef}
      {...hostProps}
      className={sharedClassName}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

const bubbleReactionsVariants = cva(
  'absolute z-10 isolate flex w-fit shrink-0 items-center justify-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-sm ring-3 ring-card has-[button]:p-0 data-ink-ready:bg-transparent data-ink-ready:ring-0',
  {
    variants: {
      side: {
        top: 'top-0 -translate-y-3/4',
        bottom: 'bottom-0 translate-y-3/4'
      },
      align: {
        start: 'left-3',
        end: 'right-3'
      }
    },
    defaultVariants: {
      side: 'bottom',
      align: 'end'
    }
  }
)

function BubbleReactions({
  side = 'bottom',
  align = 'end',
  ink = true,
  seed,
  className,
  children,
  ref,
  ...props
}: React.ComponentProps<'div'> & {
  align?: 'start' | 'end'
  side?: 'top' | 'bottom'
  ink?: boolean
  seed?: string | number
}) {
  const { hostRef, hostProps, node } = useInk({
    recipe: bubbleReactionsRecipe,
    params: {},
    kind: 'reactions',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)
  const baseClass = bubbleReactionsVariants({ side, align })

  return (
    <div
      data-slot="bubble-reactions"
      data-align={align}
      data-side={side}
      ref={mergedRef}
      {...hostProps}
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

export { Bubble, BubbleContent, BubbleGroup, BubbleReactions }
