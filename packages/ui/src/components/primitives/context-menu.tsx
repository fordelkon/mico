import { popoverRecipe, useInk, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, ChevronRightIcon } from 'lucide-react'
import { ContextMenu as ContextMenuPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function ContextMenu({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />
}

function ContextMenuTrigger({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      className={cn('select-none', className)}
      {...props}
    />
  )
}

function ContextMenuGroup({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Group>) {
  return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />
}

function ContextMenuPortal({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Portal>) {
  return <ContextMenuPrimitive.Portal data-slot="context-menu-portal" {...props} />
}

function ContextMenuSub({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  return <ContextMenuPrimitive.Sub data-slot="context-menu-sub" {...props} />
}

function ContextMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.RadioGroup>) {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />
}

const CONTEXT_MENU_CONTENT_CLASS =
  'relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] flex select-none flex-col max-h-(--radix-context-menu-content-available-height) min-w-36 origin-(--radix-context-menu-content-transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-popover ring-1 ring-border-subtle ease-ui-out data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-1.5 data-[side=bottom]:slide-out-to-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=left]:slide-out-to-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=right]:slide-out-to-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[side=top]:slide-out-to-bottom-1.5 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-160 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-110 motion-reduce:animate-none'

type ContextMenuContentProps = React.ComponentProps<typeof ContextMenuPrimitive.Content> & {
  side?: 'top' | 'right' | 'bottom' | 'left'
  ink?: boolean
  seed?: string | number
}

function ContextMenuContentBody({
  onCloseAutoFocus,
  className,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: ContextMenuContentProps) {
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
    <ContextMenuPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="context-menu-content"
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(CONTEXT_MENU_CONTENT_CLASS, className) : CONTEXT_MENU_CONTENT_CLASS}
      {...props}
    >
      {node}
      <div
        data-slot="context-menu-viewport"
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {children}
      </div>
    </ContextMenuPrimitive.Content>
  )
}

function ContextMenuContent(props: ContextMenuContentProps) {
  return (
    <ContextMenuPrimitive.Portal forceMount={props.forceMount}>
      <ContextMenuContentBody {...props} />
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/context-menu-item relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4 focus:*:[svg:not([data-ink])]:text-accent-foreground data-[variant=destructive]:*:[svg:not([data-ink])]:text-destructive",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.SubTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-open:bg-accent data-open:text-accent-foreground [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </ContextMenuPrimitive.SubTrigger>
  )
}

const CONTEXT_MENU_SUB_CONTENT_CLASS =
  'relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] flex select-none flex-col min-w-32 origin-(--radix-context-menu-content-transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-popover ring-1 ring-border-subtle ease-ui-out data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-1.5 data-[side=bottom]:slide-out-to-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=left]:slide-out-to-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=right]:slide-out-to-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[side=top]:slide-out-to-bottom-1.5 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-160 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-110 motion-reduce:animate-none'

type ContextMenuSubContentProps = React.ComponentProps<typeof ContextMenuPrimitive.SubContent> & {
  ink?: boolean
  seed?: string | number
}

function ContextMenuSubContentBody({
  className,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: ContextMenuSubContentProps) {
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
    <ContextMenuPrimitive.SubContent
      data-slot="context-menu-sub-content"
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={
        className ? cn(CONTEXT_MENU_SUB_CONTENT_CLASS, className) : CONTEXT_MENU_SUB_CONTENT_CLASS
      }
      {...props}
    >
      {node}
      <div
        data-slot="context-menu-viewport"
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {children}
      </div>
    </ContextMenuPrimitive.SubContent>
  )
}

function ContextMenuSubContent(props: ContextMenuSubContentProps) {
  return (
    <ContextMenuPrimitive.Portal forceMount={props.forceMount}>
      <ContextMenuSubContentBody {...props} />
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.CheckboxItem> & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.CheckboxItem
      data-slot="context-menu-checkbox-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      checked={checked}
      {...props}
    >
      <span className="pointer-events-none absolute right-2">
        <ContextMenuPrimitive.ItemIndicator>
          <CheckIcon />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  )
}

function ContextMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.RadioItem> & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute right-2">
        <ContextMenuPrimitive.ItemIndicator>
          <CheckIcon />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  )
}

function ContextMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Label> & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.Label
      data-slot="context-menu-label"
      data-inset={inset}
      className={cn(
        'px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7',
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn('-mx-1 my-1 h-px bg-border-subtle', className)}
      {...props}
    />
  )
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="context-menu-shortcut"
      className={cn(
        'ml-auto text-xs tracking-widest text-muted-foreground group-focus/context-menu-item:text-accent-foreground',
        className
      )}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuPortal,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger
}
