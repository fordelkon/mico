import { Button } from '@mico/ui/components/primitives/button'
import { dialogRecipe, useInk, useInkContext, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { XIcon } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  const scope = useInkScope()
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      {...scope}
      className={cn(
        'fixed inset-0 isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] [background:var(--ll-overlay-dim)] ease-ui-out supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-open:duration-180 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-130 motion-reduce:animate-none',
        className
      )}
      {...props}
    />
  )
}

const DIALOG_CONTENT_BASE_CLASS =
  'group/dialog-content fixed top-1/2 left-1/2 z-50 isolate [app-region:no-drag] [-webkit-app-region:no-drag] grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl bg-popover [--dialog-p:1rem] p-(--dialog-p) text-sm text-popover-foreground shadow-dialog ring-1 ring-border-subtle ease-ui-out outline-none sm:max-w-sm data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:ring-0 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-180 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-130 motion-reduce:animate-none'

const DIALOG_CONTENT_INK_CLASS = `${DIALOG_CONTENT_BASE_CLASS} ll-paper [--ll-sheet-radius:1rem] [--ll-sheet-shadow:none] data-ink-ready:shadow-ll-paper`

type DialogContentProps = React.ComponentProps<typeof DialogPrimitive.Content> & {
  overlayClassName?: string
  showCloseButton?: boolean
  ink?: boolean
  seed?: string | number
}

function DialogContentBody({
  onCloseAutoFocus,
  className,
  children,
  showCloseButton = true,
  ink = true,
  seed,
  ref,
  ...props
}: Omit<DialogContentProps, 'overlayClassName'>) {
  const scope = useInkScope()
  const { enabled: inkEnabled } = useInkContext()
  const useInkSurface = ink && inkEnabled
  const { hostRef, hostProps, node } = useInk({
    recipe: dialogRecipe,
    params: { tone: 'paper', radius: 16 },
    kind: 'dialog',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)
  const baseClass = useInkSurface ? DIALOG_CONTENT_INK_CLASS : DIALOG_CONTENT_BASE_CLASS

  return (
    <DialogPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="dialog-content"
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    >
      {node}
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close data-slot="dialog-close" asChild>
          <Button variant="ghost" ink={false} className="absolute top-2 right-2" size="icon-sm">
            <XIcon />
            <span className="sr-only">Close</span>
          </Button>
        </DialogPrimitive.Close>
      )}
    </DialogPrimitive.Content>
  )
}

function DialogContent({ overlayClassName, ...props }: DialogContentProps) {
  return (
    <DialogPortal forceMount={props.forceMount}>
      <DialogOverlay className={overlayClassName} />
      <DialogContentBody {...props} />
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        'flex shrink-0 flex-col gap-2 group-has-[[data-slot=dialog-close]]/dialog-content:pr-8',
        className
      )}
      {...props}
    />
  )
}

function DialogBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-body"
      className={cn('min-h-0 flex-1 overflow-y-auto', className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        '-mx-(--dialog-p) -mb-(--dialog-p) flex shrink-0 flex-col-reverse gap-2 rounded-b-2xl border-t border-border-subtle bg-muted/50 px-(--dialog-p) py-4 group-data-ink-ready/dialog-content:mx-[calc(2px-var(--dialog-p))] group-data-ink-ready/dialog-content:mb-[calc(2px-var(--dialog-p))] group-data-ink-ready/dialog-content:rounded-b-[14px] sm:flex-row sm:justify-end',
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-base leading-none font-medium', className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger
}
