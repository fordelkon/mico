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

const POPOVER_CONTENT_CLASS =
  'relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] flex w-72 origin-(--radix-popover-content-transform-origin) flex-col gap-2.5 rounded-xl bg-popover p-2.5 text-sm text-popover-foreground shadow-popover ring-1 ring-border-subtle ease-ui-out outline-hidden data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-1.5 data-[side=bottom]:slide-out-to-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=left]:slide-out-to-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=right]:slide-out-to-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[side=top]:slide-out-to-bottom-1.5 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-160 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-110 motion-reduce:animate-none'

type PopoverContentProps = React.ComponentProps<typeof PopoverPrimitive.Content> & {
  ink?: boolean
  seed?: string | number
}

function PopoverContentBody({
  onCloseAutoFocus,
  className,
  align = 'center',
  sideOffset = 4,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: PopoverContentProps) {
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
    <PopoverPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="popover-content"
      align={align}
      sideOffset={sideOffset}
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(POPOVER_CONTENT_CLASS, className) : POPOVER_CONTENT_CLASS}
      {...props}
    >
      {node}
      {children}
    </PopoverPrimitive.Content>
  )
}

function PopoverContent(props: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal forceMount={props.forceMount}>
      <PopoverContentBody {...props} />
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
