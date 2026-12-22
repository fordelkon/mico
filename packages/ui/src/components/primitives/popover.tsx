import { popoverRecipe, useInk, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { Popover as PopoverPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function Popover({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  onCloseAutoFocus,
  className,
  align = 'center',
  sideOffset = 4,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & {
  ink?: boolean
  seed?: string | number
}) {
  const scope = useInkScope()
  const { hostRef, hostProps, node } = useInk({
    recipe: popoverRecipe,
    params: { tone: 'slip' },
    kind: 'popover',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        ref={mergedRef}
        {...scope}
        {...hostProps}
        className={cn(
          'relative isolate z-50 [-webkit-app-region:no-drag] flex w-72 origin-(--radix-popover-content-transform-origin) flex-col gap-2.5 rounded-xl bg-popover p-2.5 text-sm text-popover-foreground shadow-lg ring-1 ring-border-subtle dark:shadow-[inset_0_1px_0_rgb(255_255_255/0.07),0_12px_32px_rgb(0_0_0/0.55)] outline-hidden duration-100 data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift dark:data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className
        )}
        {...props}
      >
        {node}
        {children}
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  )
}

function PopoverAnchor({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="popover-header"
      className={cn('flex flex-col gap-0.5 text-sm', className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: React.ComponentProps<'h2'>) {
  return <h2 data-slot="popover-title" className={cn('font-medium', className)} {...props} />
}

function PopoverDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="popover-description"
      className={cn('text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger
}
