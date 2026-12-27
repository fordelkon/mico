import { kbdRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

function Kbd({
  className,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: React.ComponentProps<'kbd'> & {
  ink?: boolean
  seed?: string | number
}) {
  const { hostRef, hostProps, node } = useInk({
    recipe: kbdRecipe,
    params: {},
    kind: 'keycap',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLElement>(hostRef, ref)

  return (
    <kbd
      data-slot="kbd"
      data-ink-sink={ink ? 'self' : undefined}
      ref={mergedRef}
      {...hostProps}
      className={cn(
        "pointer-events-none relative isolate inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm border border-transparent bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none in-data-[slot=tooltip-content]:bg-background/20 in-data-[slot=tooltip-content]:text-background dark:in-data-[slot=tooltip-content]:bg-background/10 group-data-ink-ready/tooltip:border-border-subtle group-data-ink-ready/tooltip:bg-surface-primary/70 group-data-ink-ready/tooltip:text-foreground dark:group-data-ink-ready/tooltip:bg-surface-primary/70 data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:in-data-[slot=tooltip-content]:bg-transparent dark:data-ink-ready:in-data-[slot=tooltip-content]:bg-transparent data-ink-ready:group-data-ink-ready/tooltip:border-transparent data-ink-ready:group-data-ink-ready/tooltip:bg-transparent dark:data-ink-ready:group-data-ink-ready/tooltip:bg-transparent [&_svg:not([data-ink]):not([class*='size-'])]:size-3",
        className
      )}
      {...props}
    >
      {node}
      {children}
    </kbd>
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn('inline-flex items-center gap-1', className)}
      {...props}
    />
  )
}

export { Kbd, KbdGroup }
