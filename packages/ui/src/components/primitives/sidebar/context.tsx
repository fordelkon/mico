'use client'

import { EnsureTooltipProvider } from '@mico/ui/components/primitives/tooltip'
import { useIsMobile } from '@mico/ui/hooks/use-mobile'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const SIDEBAR_COOKIE_NAME = 'sidebar_state'
const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7
const SIDEBAR_WIDTH = '16rem'
const SIDEBAR_WIDTH_MOBILE = '18rem'
const SIDEBAR_WIDTH_ICON = '3rem'
const SIDEBAR_KEYBOARD_SHORTCUT = 'b'

type SidebarResizeConfig = {
  defaultWidth: number
  maxWidth: number
  minWidth: number
  /** Collapse during a drag below this unclamped width; must be nonnegative and below minWidth. */
  collapseThreshold?: number
}

type SidebarResizeState = {
  collapseThreshold: number | undefined
  edge: 'min' | 'max' | null
  isResizing: boolean
  maxWidth: number
  minWidth: number
  setIsResizing: React.Dispatch<React.SetStateAction<boolean>>
  setWidth: React.Dispatch<React.SetStateAction<number>>
  width: number
}

type SidebarContextProps = {
  state: 'expanded' | 'collapsed'
  open: boolean
  setOpen: (open: boolean) => void
  openMobile: boolean
  setOpenMobile: (open: boolean) => void
  isMobile: boolean
  toggleSidebar: () => void
  resize: SidebarResizeState | null
}

const SidebarContext = React.createContext<SidebarContextProps | null>(null)
const SidebarCollapsibleContext = React.createContext(true)

function useOptionalSidebar(): SidebarContextProps | null {
  return React.useContext(SidebarContext)
}

function useSidebar() {
  const context = React.useContext(SidebarContext)
  if (!context) {
    throw new Error('useSidebar must be used within a SidebarProvider.')
  }

  return context
}

function SidebarProvider({
  defaultOpen = true,
  open: openProp,
  onOpenChange: setOpenProp,
  className,
  style,
  children,
  resize: resizeConfig,
  ...props
}: React.ComponentProps<'div'> & {
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  resize?: SidebarResizeConfig
}) {
  const isMobile = useIsMobile()
  const [openMobile, setOpenMobile] = React.useState(false)

  // This is the internal state of the sidebar.
  // We use openProp and setOpenProp for control from outside the component.
  const [_open, _setOpen] = React.useState(defaultOpen)
  const minWidth = Math.min(resizeConfig?.minWidth ?? 0, resizeConfig?.maxWidth ?? 0)
  const maxWidth = Math.max(resizeConfig?.minWidth ?? 0, resizeConfig?.maxWidth ?? 0)
  const collapseThreshold =
    resizeConfig?.collapseThreshold !== undefined &&
    Number.isFinite(resizeConfig.collapseThreshold) &&
    resizeConfig.collapseThreshold >= 0 &&
    resizeConfig.collapseThreshold < minWidth
      ? resizeConfig.collapseThreshold
      : undefined
  const [width, setWidth] = React.useState(() =>
    Math.min(Math.max(resizeConfig?.defaultWidth ?? 0, minWidth), maxWidth)
  )
  const [isResizing, setIsResizing] = React.useState(false)
  const resizeEdge = resizeConfig
    ? width <= minWidth
      ? 'min'
      : width >= maxWidth
        ? 'max'
        : null
    : null
  const open = openProp ?? _open
  const setOpen = React.useCallback(
    (value: boolean | ((value: boolean) => boolean)) => {
      const openState = value instanceof Function ? value(open) : value
      if (setOpenProp) {
        setOpenProp(openState)
      } else {
        _setOpen(openState)
      }

      if (!openState) {
        setIsResizing(false)
      }

      // This sets the cookie to keep the sidebar state.
      document.cookie = `${SIDEBAR_COOKIE_NAME}=${openState}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`
    },
    [setOpenProp, open]
  )

  // Helper to toggle the sidebar.
  const toggleSidebar = React.useCallback(() => {
    return isMobile ? setOpenMobile((open) => !open) : setOpen((open) => !open)
  }, [isMobile, setOpen, setOpenMobile])

  // Adds a keyboard shortcut to toggle the sidebar.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() === SIDEBAR_KEYBOARD_SHORTCUT &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        !event.defaultPrevented
      ) {
        event.preventDefault()
        toggleSidebar()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [toggleSidebar])

  // We add a state so that we can do data-state="expanded" or "collapsed".
  // This makes it easier to style the sidebar with Tailwind classes.
  const state = open ? 'expanded' : 'collapsed'

  const contextValue = React.useMemo<SidebarContextProps>(
    () => ({
      state,
      open,
      setOpen,
      isMobile,
      openMobile,
      setOpenMobile,
      toggleSidebar,
      resize: resizeConfig
        ? {
            collapseThreshold,
            edge: resizeEdge,
            isResizing,
            maxWidth,
            minWidth,
            setIsResizing,
            setWidth,
            width
          }
        : null
    }),
    [
      state,
      open,
      setOpen,
      isMobile,
      openMobile,
      setOpenMobile,
      toggleSidebar,
      resizeConfig,
      collapseThreshold,
      resizeEdge,
      isResizing,
      maxWidth,
      minWidth,
      width
    ]
  )

  return (
    <SidebarContext.Provider value={contextValue}>
      <EnsureTooltipProvider delayDuration={0}>
        <div
          data-slot="sidebar-wrapper"
          data-state={state}
          data-resize-edge={resizeEdge ?? undefined}
          data-resizing={isResizing || undefined}
          style={
            // SAFETY: React.CSSProperties omits valid custom CSS properties.
            {
              '--sidebar-width': resizeConfig ? `${width}px` : SIDEBAR_WIDTH,
              '--sidebar-width-icon': SIDEBAR_WIDTH_ICON,
              ...style
            } as React.CSSProperties
          }
          className={cn(
            'group/sidebar-wrapper flex min-h-svh w-full has-data-[variant=inset]:bg-sidebar',
            className
          )}
          {...props}
        >
          {children}
        </div>
      </EnsureTooltipProvider>
    </SidebarContext.Provider>
  )
}

export type { SidebarContextProps, SidebarResizeConfig }
export {
  SIDEBAR_WIDTH_MOBILE,
  SidebarCollapsibleContext,
  SidebarProvider,
  useOptionalSidebar,
  useSidebar
}
