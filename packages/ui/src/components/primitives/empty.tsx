import { emptyMediaRecipe, emptyRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

function Empty({
  className,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: React.ComponentProps<'div'> & {
  ink?: boolean
  seed?: string | number
}) {
  const { hostRef, hostProps, node } = useInk({
    recipe: emptyRecipe,
    params: {},
    kind: 'frame',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <div
      data-slot="empty"
      ref={mergedRef}
      {...hostProps}
      className={cn(
        'relative isolate flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl border-dashed p-6 text-center text-balance data-[ink-ready]:border-transparent',
        className
      )}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

function EmptyHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-header"
      className={cn('flex max-w-sm flex-col items-center gap-2', className)}
      {...props}
    />
  )
}

const emptyMediaVariants = cva(
  'mb-2 flex shrink-0 items-center justify-center [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        icon: "relative isolate flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground data-[ink-ready]:bg-transparent [&_svg:not([data-ink]):not([class*='size-'])]:size-4"
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

function EmptyMedia({
  className,
  variant = 'default',
  ink = true,
  seed,
  children,
  ref,
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof emptyMediaVariants> & {
    ink?: boolean
    seed?: string | number
  }) {
  const drawn = ink && variant === 'icon'
  const { hostRef, hostProps, node } = useInk({
    recipe: emptyMediaRecipe,
    params: {},
    kind: 'tile',
    seed,
    still: true,
    enabled: drawn
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      ref={mergedRef}
      {...hostProps}
      className={cn(emptyMediaVariants({ variant, className }))}
      {...props}
    >
      {node}
      {children}
    </div>
  )
}

function EmptyTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-title"
      className={cn('text-sm font-medium tracking-tight', className)}
      {...props}
    />
  )
}

function EmptyDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <div
      data-slot="empty-description"
      className={cn(
        'text-sm/relaxed text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
        className
      )}
      {...props}
    />
  )
}

function EmptyContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={cn(
        'flex w-full max-w-sm min-w-0 flex-col items-center gap-2.5 text-sm text-balance',
        className
      )}
      {...props}
    />
  )
}

export { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle }
