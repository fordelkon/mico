'use client'

import { Skeleton } from '@mico/ui/components/primitives/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui/components/primitives/tooltip'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'
import * as React from 'react'

import { useSidebarState } from './context'

const SIDEBAR_GROUP_CLASS = 'relative flex w-full min-w-0 flex-col p-2'
const SIDEBAR_GROUP_LABEL_CLASS =
  'flex h-8 shrink-0 items-center rounded-md px-2 text-xs font-medium text-text-tertiary ring-sidebar-ring outline-hidden transition-[margin,opacity] duration-200 ease-ui-out motion-reduce:transition-none group-data-[collapsible=icon]:-mt-8 group-data-[collapsible=icon]:opacity-0 focus-visible:ring-2 [&>svg]:size-4 [&>svg]:shrink-0'
const SIDEBAR_GROUP_ACTION_CLASS =
  'absolute top-3.5 right-3 flex aspect-square w-5 items-center justify-center rounded-md p-0 text-sidebar-foreground ring-sidebar-ring outline-hidden transition-[background-color,color,transform,scale] duration-150 ease-ui-out active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100 group-data-[collapsible=icon]:hidden after:absolute after:-inset-2 md:after:-inset-1 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 [&>svg]:size-4 [&>svg]:shrink-0'
const SIDEBAR_GROUP_CONTENT_CLASS = 'w-full text-sm'
const SIDEBAR_MENU_CLASS = 'flex w-full min-w-0 flex-col gap-0'
const SIDEBAR_MENU_ITEM_CLASS = 'group/menu-item relative'
const SIDEBAR_MENU_ACTION_BASE_CLASS =
  'absolute top-1.5 right-1 flex aspect-square w-5 items-center justify-center rounded-md p-0 text-sidebar-foreground ring-sidebar-ring outline-hidden transition-[opacity,background-color,color,transform,scale] duration-150 ease-ui-out active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100 group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[size=default]/menu-button:top-1.5 peer-data-[size=lg]/menu-button:top-2.5 peer-data-[size=sm]/menu-button:top-1 after:absolute after:-inset-2 md:after:-inset-1 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 [&>svg]:size-4 [&>svg]:shrink-0'
const SIDEBAR_MENU_ACTION_HOVER_CLASS = `${SIDEBAR_MENU_ACTION_BASE_CLASS} group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 peer-data-active/menu-button:text-sidebar-accent-foreground aria-expanded:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0`
const SIDEBAR_MENU_BADGE_CLASS =
  'pointer-events-none absolute right-1 flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-xs font-medium text-sidebar-foreground tabular-nums select-none group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[size=default]/menu-button:top-1.5 peer-data-[size=lg]/menu-button:top-2.5 peer-data-[size=sm]/menu-button:top-1 peer-data-active/menu-button:text-sidebar-accent-foreground'
const SIDEBAR_MENU_SKELETON_CLASS = 'flex h-8 items-center gap-2 rounded-md px-2'
const SIDEBAR_MENU_SUB_CLASS =
  'mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-l border-sidebar-border px-2.5 py-0.5 group-data-[collapsible=icon]:hidden'
const SIDEBAR_MENU_SUB_ITEM_CLASS = 'group/menu-sub-item relative'
const SIDEBAR_MENU_SUB_BUTTON_CLASS =
  'flex h-7 min-w-0 -translate-x-px items-center gap-2 overflow-hidden rounded-md px-2 text-sidebar-foreground ring-sidebar-ring outline-hidden group-data-[collapsible=icon]:hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[size=md]:text-sm data-[size=sm]:text-xs data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground [&>span:last-child]:truncate [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-sidebar-accent-foreground'

function SidebarGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sidebar-group"
      data-sidebar="group"
      className={className ? cn(SIDEBAR_GROUP_CLASS, className) : SIDEBAR_GROUP_CLASS}
      {...props}
    />
  )
}

function SidebarGroupLabel({
  className,
  asChild = false,
  ...props
}: React.ComponentProps<'div'> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'div'

  return (
    <Comp
      data-slot="sidebar-group-label"
      data-sidebar="group-label"
      className={className ? cn(SIDEBAR_GROUP_LABEL_CLASS, className) : SIDEBAR_GROUP_LABEL_CLASS}
      {...props}
    />
  )
}

function SidebarGroupAction({
  className,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'button'

  return (
    <Comp
      data-slot="sidebar-group-action"
      data-sidebar="group-action"
      className={className ? cn(SIDEBAR_GROUP_ACTION_CLASS, className) : SIDEBAR_GROUP_ACTION_CLASS}
      {...props}
    />
  )
}

function SidebarGroupContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sidebar-group-content"
      data-sidebar="group-content"
      className={
        className ? cn(SIDEBAR_GROUP_CONTENT_CLASS, className) : SIDEBAR_GROUP_CONTENT_CLASS
      }
      {...props}
    />
  )
}

function SidebarMenu({ className, ...props }: React.ComponentProps<'ul'>) {
  return (
    <ul
      data-slot="sidebar-menu"
      data-sidebar="menu"
      className={className ? cn(SIDEBAR_MENU_CLASS, className) : SIDEBAR_MENU_CLASS}
      {...props}
    />
  )
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<'li'>) {
  return (
    <li
      data-slot="sidebar-menu-item"
      data-sidebar="menu-item"
      className={className ? cn(SIDEBAR_MENU_ITEM_CLASS, className) : SIDEBAR_MENU_ITEM_CLASS}
      {...props}
    />
  )
}

const sidebarMenuButtonVariants = cva(
  'peer/menu-button group/menu-button flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm ring-sidebar-ring outline-hidden transition-[background-color,color,transform,scale] duration-150 ease-ui-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 group-has-data-[sidebar=menu-action]/menu-item:pr-8 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-2! hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-open:hover:bg-sidebar-accent data-open:hover:text-sidebar-accent-foreground data-active:bg-sidebar-accent data-active:font-medium data-active:text-sidebar-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate',
  {
    variants: {
      variant: {
        default: 'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
        outline:
          'bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_var(--sidebar-accent)]'
      },
      size: {
        default: 'h-8 text-sm',
        sm: 'h-7 text-xs',
        lg: 'h-12 text-sm group-data-[collapsible=icon]:p-0!'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

const menuButtonBaseClassCache = new Map<string, string>()

function getMenuButtonBaseClass(
  variant: VariantProps<typeof sidebarMenuButtonVariants>['variant'],
  size: VariantProps<typeof sidebarMenuButtonVariants>['size']
): string {
  const key = `${variant ?? 'default'}|${size ?? 'default'}`
  let cached = menuButtonBaseClassCache.get(key)
  if (cached === undefined) {
    cached = cn(sidebarMenuButtonVariants({ variant, size }))
    menuButtonBaseClassCache.set(key, cached)
  }
  return cached
}

function SidebarMenuButtonWithTooltip({
  button,
  tooltip
}: {
  button: React.ReactElement
  tooltip: string | React.ComponentProps<typeof TooltipContent>
}) {
  const { isMobile, state } = useSidebarState()
  const tooltipProps = tooltip instanceof Object ? tooltip : { children: tooltip }

  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent
        side="right"
        align="center"
        hidden={state !== 'collapsed' || isMobile}
        {...tooltipProps}
      />
    </Tooltip>
  )
}

function SidebarMenuButton({
  asChild = false,
  isActive = false,
  variant = 'default',
  size = 'default',
  tooltip,
  className,
  ...props
}: React.ComponentProps<'button'> & {
  asChild?: boolean
  isActive?: boolean
  tooltip?: string | React.ComponentProps<typeof TooltipContent>
} & VariantProps<typeof sidebarMenuButtonVariants>) {
  const Comp = asChild ? Slot.Root : 'button'
  const baseClass = getMenuButtonBaseClass(variant, size)

  const button = (
    <Comp
      data-slot="sidebar-menu-button"
      data-sidebar="menu-button"
      data-size={size}
      data-active={isActive}
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    />
  )

  if (!tooltip) {
    return button
  }

  return <SidebarMenuButtonWithTooltip button={button} tooltip={tooltip} />
}

function SidebarMenuAction({
  className,
  asChild = false,
  showOnHover = false,
  ...props
}: React.ComponentProps<'button'> & {
  asChild?: boolean
  showOnHover?: boolean
}) {
  const Comp = asChild ? Slot.Root : 'button'
  const baseClass = showOnHover ? SIDEBAR_MENU_ACTION_HOVER_CLASS : SIDEBAR_MENU_ACTION_BASE_CLASS

  return (
    <Comp
      data-slot="sidebar-menu-action"
      data-sidebar="menu-action"
      className={className ? cn(baseClass, className) : baseClass}
      {...props}
    />
  )
}

function SidebarMenuBadge({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sidebar-menu-badge"
      data-sidebar="menu-badge"
      className={className ? cn(SIDEBAR_MENU_BADGE_CLASS, className) : SIDEBAR_MENU_BADGE_CLASS}
      {...props}
    />
  )
}

function SidebarMenuSkeleton({
  className,
  showIcon = false,
  ...props
}: React.ComponentProps<'div'> & {
  showIcon?: boolean
}) {
  // Random width between 50 to 90%.
  const [width] = React.useState(() => {
    return `${Math.floor(Math.random() * 40) + 50}%`
  })

  return (
    <div
      data-slot="sidebar-menu-skeleton"
      data-sidebar="menu-skeleton"
      className={
        className ? cn(SIDEBAR_MENU_SKELETON_CLASS, className) : SIDEBAR_MENU_SKELETON_CLASS
      }
      {...props}
    >
      {showIcon && <Skeleton className="size-4 rounded-md" data-sidebar="menu-skeleton-icon" />}
      <Skeleton
        className="h-4 max-w-(--skeleton-width) flex-1"
        data-sidebar="menu-skeleton-text"
        style={
          // SAFETY: React.CSSProperties omits valid custom CSS properties.
          {
            '--skeleton-width': width
          } as React.CSSProperties
        }
      />
    </div>
  )
}

function SidebarMenuSub({ className, ...props }: React.ComponentProps<'ul'>) {
  return (
    <ul
      data-slot="sidebar-menu-sub"
      data-sidebar="menu-sub"
      className={className ? cn(SIDEBAR_MENU_SUB_CLASS, className) : SIDEBAR_MENU_SUB_CLASS}
      {...props}
    />
  )
}

function SidebarMenuSubItem({ className, ...props }: React.ComponentProps<'li'>) {
  return (
    <li
      data-slot="sidebar-menu-sub-item"
      data-sidebar="menu-sub-item"
      className={
        className ? cn(SIDEBAR_MENU_SUB_ITEM_CLASS, className) : SIDEBAR_MENU_SUB_ITEM_CLASS
      }
      {...props}
    />
  )
}

function SidebarMenuSubButton({
  asChild = false,
  size = 'md',
  isActive = false,
  className,
  ...props
}: React.ComponentProps<'a'> & {
  asChild?: boolean
  size?: 'sm' | 'md'
  isActive?: boolean
}) {
  const Comp = asChild ? Slot.Root : 'a'

  return (
    <Comp
      data-slot="sidebar-menu-sub-button"
      data-sidebar="menu-sub-button"
      data-size={size}
      data-active={isActive}
      className={
        className ? cn(SIDEBAR_MENU_SUB_BUTTON_CLASS, className) : SIDEBAR_MENU_SUB_BUTTON_CLASS
      }
      {...props}
    />
  )
}

export {
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem
}
