'use client'

import { popoverRecipe, useInk, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { CheckIcon, ChevronRightIcon } from 'lucide-react'
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui'
import * as React from 'react'
import { onOverlayCloseAutoFocus } from './tooltip-focus'

function DropdownMenu({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  return <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} />
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return <DropdownMenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

// Menu chrome is not selectable text. Radix disables body pointer
// events while a menu closes, so a rapid second click on the trigger
// lands outside the content and Chromium extends the selection into
// it (for example, highlighting a group label) unless it opts out.
const DROPDOWN_CONTENT_CLASS =
  'relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] flex select-none flex-col max-h-(--radix-dropdown-menu-content-available-height) w-max min-w-[max(8rem,var(--radix-dropdown-menu-trigger-width))] max-w-[calc(100vw-2rem)] origin-(--radix-dropdown-menu-content-transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-popover ring-1 ring-border-subtle ease-ui-out data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-1.5 data-[side=bottom]:slide-out-to-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=left]:slide-out-to-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=right]:slide-out-to-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[side=top]:slide-out-to-bottom-1.5 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-160 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-110 motion-reduce:animate-none'

type DropdownMenuContentProps = React.ComponentProps<typeof DropdownMenuPrimitive.Content> & {
  ink?: boolean
  seed?: string | number
}

function DropdownMenuContentBody({
  onCloseAutoFocus,
  className,
  align = 'start',
  sideOffset = 4,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: DropdownMenuContentProps) {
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
    <DropdownMenuPrimitive.Content
      onCloseAutoFocus={onOverlayCloseAutoFocus(onCloseAutoFocus)}
      data-slot="dropdown-menu-content"
      sideOffset={sideOffset}
      align={align}
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(DROPDOWN_CONTENT_CLASS, className) : DROPDOWN_CONTENT_CLASS}
      {...props}
    >
      {node}
      <div
        data-slot="dropdown-menu-viewport"
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {children}
      </div>
    </DropdownMenuPrimitive.Content>
  )
}

function DropdownMenuContent(props: DropdownMenuContentProps) {
  return (
    <DropdownMenuPrimitive.Portal forceMount={props.forceMount}>
      <DropdownMenuContentBody {...props} />
    </DropdownMenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/dropdown-menu-item relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg:not([data-ink])]:text-destructive",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return <DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        'px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7',
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn('-mx-1 my-1 h-px bg-border-subtle', className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        'ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground',
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-open:bg-accent data-open:text-accent-foreground [&_svg:not([data-ink])]:pointer-events-none [&_svg:not([data-ink])]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

const DROPDOWN_SUB_CONTENT_CLASS =
  'relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] flex select-none flex-col min-w-24 origin-(--radix-dropdown-menu-content-transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-popover ring-1 ring-border-subtle ease-ui-out data-ink-ready:border-transparent data-ink-ready:bg-transparent data-ink-ready:shadow-ll-lift data-ink-ready:ring-0 data-[side=bottom]:slide-in-from-top-1.5 data-[side=bottom]:slide-out-to-top-1.5 data-[side=left]:slide-in-from-right-1.5 data-[side=left]:slide-out-to-right-1.5 data-[side=right]:slide-in-from-left-1.5 data-[side=right]:slide-out-to-left-1.5 data-[side=top]:slide-in-from-bottom-1.5 data-[side=top]:slide-out-to-bottom-1.5 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-open:duration-160 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-110 motion-reduce:animate-none'

type DropdownMenuSubContentProps = React.ComponentProps<typeof DropdownMenuPrimitive.SubContent> & {
  ink?: boolean
  seed?: string | number
}

function DropdownMenuSubContentBody({
  className,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: DropdownMenuSubContentProps) {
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
    <DropdownMenuPrimitive.SubContent
      data-slot="dropdown-menu-sub-content"
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(DROPDOWN_SUB_CONTENT_CLASS, className) : DROPDOWN_SUB_CONTENT_CLASS}
      {...props}
    >
      {node}
      <div
        data-slot="dropdown-menu-viewport"
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {children}
      </div>
    </DropdownMenuPrimitive.SubContent>
  )
}

function DropdownMenuSubContent(props: DropdownMenuSubContentProps) {
  return (
    <DropdownMenuPrimitive.Portal forceMount={props.forceMount}>
      <DropdownMenuSubContentBody {...props} />
    </DropdownMenuPrimitive.Portal>
  )
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
}
