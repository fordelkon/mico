import { Button } from '@mico/ui/components/primitives/button'
import { dialogRecipe, useInk, useInkContext, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { XIcon } from 'lucide-react'
import { Dialog as SheetPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({ ...props }: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  const scope = useInkScope()
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      {...scope}
      className={cn(
        'fixed inset-0 z-50 [app-region:no-drag] [-webkit-app-region:no-drag] [background:var(--ll-overlay-dim)] ease-drawer supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-open:duration-240 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-180 motion-reduce:animate-none',
        className
      )}
      {...props}
    />
  )
}

const SHEET_CONTENT_BASE_CLASS =
  'group/sheet-content fixed z-50 isolate [app-region:no-drag] [-webkit-app-region:no-drag] flex flex-col gap-4 bg-popover bg-clip-padding text-sm text-popover-foreground shadow-dialog ease-drawer data-ink-ready:border-transparent data-ink-ready:bg-transparent data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:duration-240 data-[side=bottom]:data-open:slide-in-from-bottom data-[side=left]:data-open:slide-in-from-left data-[side=right]:data-open:slide-in-from-right data-[side=top]:data-open:slide-in-from-top data-closed:animate-out data-closed:fade-out-0 data-closed:duration-180 data-[side=bottom]:data-closed:slide-out-to-bottom data-[side=left]:data-closed:slide-out-to-left data-[side=right]:data-closed:slide-out-to-right data-[side=top]:data-closed:slide-out-to-top motion-reduce:animate-none'

const SHEET_CONTENT_INK_CLASS = `${SHEET_CONTENT_BASE_CLASS} ll-paper [--ll-sheet-radius:0px]`

type SheetContentProps = React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: 'top' | 'right' | 'bottom' | 'left'
  showCloseButton?: boolean
  ink?: boolean
  seed?: string | number
}

function SheetContentBody({
  onCloseAutoFocus,
  className,
  children,
  side = 'right',
  showCloseButton = true,
  ink = true,
  seed,
  ref,
  ...props
}: SheetContentProps) {
  const scope = useInkScope()
  const { enabled: inkEnabled } = useInkContext()
  const useInkSurface = ink && inkEnabled
  const { hostRef, hostProps, node } = useInk({
    recipe: dialogRecipe,
    params: { tone: 'paper', radius: 0 },
    kind: 'dialog',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)
  const baseClass = useInkSurface ? SHEET_CONTENT_INK_CLASS : SHEET_CONTENT_BASE_CLASS

  return (
    <SheetPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="sheet-content"
      data-side={side}
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    >
      {node}
      {children}
      {showCloseButton && (
        <SheetPrimitive.Close data-slot="sheet-close" asChild>
          <Button variant="ghost" ink={false} className="absolute top-3 right-3" size="icon-sm">
            <XIcon />
            <span className="sr-only">Close</span>
          </Button>
        </SheetPrimitive.Close>
      )}
    </SheetPrimitive.Content>
  )
}

function SheetContent(props: SheetContentProps) {
  return (
    <SheetPortal forceMount={props.forceMount}>
      <SheetOverlay />
      <SheetContentBody {...props} />
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-header"
      className={cn(
        'flex flex-col gap-0.5 p-4 group-has-[[data-slot=sheet-close]]/sheet-content:pr-10',
        className
      )}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn('mt-auto flex flex-col gap-2 p-4', className)}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('text-base font-medium text-foreground', className)}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger
}
