import { kbdRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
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
        "pointer-events-none relative isolate inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm border border-transparent bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none data-[ink-ready]:border-transparent data-[ink-ready]:bg-transparent in-data-[slot=tooltip-content]:bg-background/20 in-data-[slot=tooltip-content]:text-background dark:in-data-[slot=tooltip-content]:bg-background/10 data-[ink-ready]:in-data-[slot=tooltip-content]:bg-transparent dark:data-[ink-ready]:in-data-[slot=tooltip-content]:bg-transparent in-data-[slot=tooltip-content]:in-data-[ink-ready]:text-foreground [&_svg:not([data-ink]):not([class*='size-'])]:size-3",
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
