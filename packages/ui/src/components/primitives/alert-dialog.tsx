import { Button } from '@mico/ui/components/primitives/button'
import { dialogRecipe, useInk, useInkContext, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { AlertDialog as AlertDialogPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function AlertDialog({ ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />
}

function AlertDialogTrigger({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Trigger>) {
  return <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
}

function AlertDialogPortal({ ...props }: React.ComponentProps<typeof AlertDialogPrimitive.Portal>) {
  return <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} />
}

function AlertDialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Overlay>) {
  const scope = useInkScope()
  return (
    <AlertDialogPrimitive.Overlay
      data-slot="alert-dialog-overlay"
      {...scope}
      className={cn(
        'fixed inset-0 z-50 [app-region:no-drag] [-webkit-app-region:no-drag] [background:var(--ll-overlay-dim)] ease-ui-out supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-open:duration-180 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-130 motion-reduce:animate-none',
        className
      )}
      {...props}
    />
  )
}

const ALERT_DIALOG_CONTENT_BASE_CLASS =
  'group/alert-dialog-content fixed top-1/2 left-1/2 z-50 isolate [app-region:no-drag] [-webkit-app-region:no-drag] grid w-full -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl bg-popover [--dialog-p:1rem] p-(--dialog-p) text-popover-foreground shadow-dialog ring-1 ring-border-subtle ease-ui-out outline-none data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:ring-0 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-180 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-130 motion-reduce:animate-none'

const ALERT_DIALOG_CONTENT_INK_CLASS = `${ALERT_DIALOG_CONTENT_BASE_CLASS} ll-paper [--ll-sheet-radius:1rem] [--ll-sheet-shadow:none] data-ink-ready:shadow-ll-paper`

type AlertDialogContentProps = React.ComponentProps<typeof AlertDialogPrimitive.Content> & {
  size?: 'default' | 'sm'
  ink?: boolean
  seed?: string | number
}

function AlertDialogContentBody({
  onCloseAutoFocus,
  className,
  size = 'default',
  ink = true,
  seed,
  children,
  ref,
  ...props
}: AlertDialogContentProps) {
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
  const baseClass = useInkSurface ? ALERT_DIALOG_CONTENT_INK_CLASS : ALERT_DIALOG_CONTENT_BASE_CLASS

  return (
    <AlertDialogPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="alert-dialog-content"
      data-size={size}
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    >
      {node}
      {children}
    </AlertDialogPrimitive.Content>
  )
}

function AlertDialogContent(props: AlertDialogContentProps) {
  return (
    <AlertDialogPortal forceMount={props.forceMount}>
      <AlertDialogOverlay />
      <AlertDialogContentBody {...props} />
    </AlertDialogPortal>
  )
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        'grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]',
        className
      )}
      {...props}
    />
  )
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        '-mx-(--dialog-p) -mb-(--dialog-p) flex flex-col-reverse gap-2 rounded-b-2xl border-t border-border-subtle bg-muted/50 px-(--dialog-p) py-4 group-data-ink-ready/alert-dialog-content:mx-[calc(2px-var(--dialog-p))] group-data-ink-ready/alert-dialog-content:mb-[calc(2px-var(--dialog-p))] group-data-ink-ready/alert-dialog-content:rounded-b-[14px] group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end',
        className
      )}
      {...props}
    />
  )
}

function AlertDialogMedia({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([data-ink]):not([class*='size-'])]:size-6",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn(
        'text-base font-medium sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2',
        className
      )}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn(
        'text-sm text-balance text-muted-foreground md:text-pretty *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className
      )}
      {...props}
    />
  )
}

function AlertDialogAction({
  className,
  variant = 'default',
  size = 'default',
  ink,
  seed,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Action> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'ink' | 'seed'>) {
  return (
    <Button variant={variant} size={size} ink={ink} seed={seed} asChild>
      <AlertDialogPrimitive.Action
        data-slot="alert-dialog-action"
        className={cn(className)}
        {...props}
      />
    </Button>
  )
}

function AlertDialogCancel({
  className,
  variant = 'outline',
  size = 'default',
  ink,
  seed,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Cancel> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'ink' | 'seed'>) {
  return (
    <Button variant={variant} size={size} ink={ink} seed={seed} asChild>
      <AlertDialogPrimitive.Cancel
        data-slot="alert-dialog-cancel"
        className={cn(className)}
        {...props}
      />
    </Button>
  )
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
  AlertDialogTrigger
}
