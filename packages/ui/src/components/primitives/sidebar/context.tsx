'use client'

import { EnsureTooltipProvider } from '@mico/ui/components/primitives/tooltip'
import { useIsMobile } from '@mico/ui/hooks/use-mobile'
import { useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const SIDEBAR_COOKIE_NAME = 'sidebar_state'
const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7
const SIDEBAR_WIDTH = '16rem'
const SIDEBAR_WIDTH_MOBILE = '18rem'
const SIDEBAR_WIDTH_ICON = '3rem'
const SIDEBAR_KEYBOARD_SHORTCUT = 'b'
const SIDEBAR_WRAPPER_CLASS =
  'group/sidebar-wrapper flex min-h-svh w-full has-data-[variant=inset]:bg-sidebar'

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

type SidebarResizeInternal = SidebarResizeState & {
  beginDrag: () => void
  endDrag: (committedWidth: number) => void
  previewDragWidth: (nextWidth: number) => void
}

type SidebarStateContextProps = {
  state: 'expanded' | 'collapsed'
  open: boolean
  openMobile: boolean
  isMobile: boolean
}

type SidebarActionsContextProps = {
  setOpen: (open: boolean | ((open: boolean) => boolean)) => void
  setOpenMobile: React.Dispatch<React.SetStateAction<boolean>>
  toggleSidebar: () => void
}

type SidebarContextProps = SidebarStateContextProps &
  SidebarActionsContextProps & {
    resize: SidebarResizeState | null
  }

const SidebarStateContext = React.createContext<SidebarStateContextProps | null>(null)
const SidebarActionsContext = React.createContext<SidebarActionsContextProps | null>(null)
const SidebarResizeContext = React.createContext<SidebarResizeInternal | null>(null)
const SidebarCollapsibleContext = React.createContext(true)

function useOptionalSidebarState(): SidebarStateContextProps | null {
  return React.useContext(SidebarStateContext)
}

function useSidebarState(): SidebarStateContextProps {
  const state = React.useContext(SidebarStateContext)
  if (!state) {
    throw new Error('useSidebar must be used within a SidebarProvider.')
  }
  return state
}

function useOptionalSidebarActions(): SidebarActionsContextProps | null {
  return React.useContext(SidebarActionsContext)
}

function useSidebarActions(): SidebarActionsContextProps {
  const actions = React.useContext(SidebarActionsContext)
  if (!actions) {
    throw new Error('useSidebar must be used within a SidebarProvider.')
  }
  return actions
}

function useSidebarResize(): SidebarResizeInternal | null {
  return React.useContext(SidebarResizeContext)
}

function useOptionalSidebar(): SidebarContextProps | null {
  const state = React.useContext(SidebarStateContext)
  const actions = React.useContext(SidebarActionsContext)
  const resize = React.useContext(SidebarResizeContext)

  return React.useMemo<SidebarContextProps | null>(() => {
    if (!state || !actions) return null
    return {
      state: state.state,
      open: state.open,
      openMobile: state.openMobile,
      isMobile: state.isMobile,
      setOpen: actions.setOpen,
      setOpenMobile: actions.setOpenMobile,
      toggleSidebar: actions.toggleSidebar,
      resize
    }
  }, [state, actions, resize])
}

function useSidebar(): SidebarContextProps {
  const context = useOptionalSidebar()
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
  ref,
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
  const initialWidth = Math.min(Math.max(resizeConfig?.defaultWidth ?? 0, minWidth), maxWidth)
  const [width, _setWidth] = React.useState(initialWidth)
  const [isResizing, setIsResizing] = React.useState(false)
  const resizeEdge = resizeConfig
    ? width <= minWidth
      ? 'min'
      : width >= maxWidth
        ? 'max'
        : null
    : null
  const open = openProp ?? _open

  const wrapperRef = React.useRef<HTMLDivElement | null>(null)
  const mergedWrapperRef = useMergedRef<HTMLDivElement>(wrapperRef, ref)
  const openRef = React.useRef(open)
  const setOpenPropRef = React.useRef(setOpenProp)
  const isMobileRef = React.useRef(isMobile)
  const liveWidthRef = React.useRef(width)
  const liveResizingRef = React.useRef(false)

  React.useLayoutEffect(() => {
    openRef.current = open
    setOpenPropRef.current = setOpenProp
    isMobileRef.current = isMobile
    if (!liveResizingRef.current) {
      liveWidthRef.current = width
    }
  }, [open, setOpenProp, isMobile, width])

  const applyWrapperDragState = React.useCallback(
    (nextWidth: number, resizing: boolean) => {
      const wrapper = wrapperRef.current
      if (!wrapper) return
      wrapper.style.setProperty('--sidebar-width', `${nextWidth}px`)
      if (nextWidth <= minWidth) {
        wrapper.setAttribute('data-resize-edge', 'min')
      } else if (nextWidth >= maxWidth) {
        wrapper.setAttribute('data-resize-edge', 'max')
      } else {
        wrapper.removeAttribute('data-resize-edge')
      }
      if (resizing) {
        wrapper.setAttribute('data-resizing', 'true')
      } else {
        wrapper.removeAttribute('data-resizing')
      }
    },
    [maxWidth, minWidth]
  )

  // Preserve live DOM drag styling if an unrelated parent re-render commits mid-drag.
  React.useLayoutEffect(() => {
    if (liveResizingRef.current) {
      applyWrapperDragState(liveWidthRef.current, true)
    }
  })

  const setOpen = React.useCallback((value: boolean | ((value: boolean) => boolean)) => {
    const openState = value instanceof Function ? value(openRef.current) : value
    openRef.current = openState
    if (setOpenPropRef.current) {
      setOpenPropRef.current(openState)
    } else {
      _setOpen(openState)
    }

    if (!openState) {
      liveResizingRef.current = false
      wrapperRef.current?.removeAttribute('data-resizing')
      setIsResizing(false)
    }

    // This sets the cookie to keep the sidebar state.
    document.cookie = `${SIDEBAR_COOKIE_NAME}=${openState}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`
  }, [])

  // Helper to toggle the sidebar.
  const toggleSidebar = React.useCallback(() => {
    if (isMobileRef.current) {
      setOpenMobile((prev) => !prev)
    } else {
      setOpen((prev) => !prev)
    }
  }, [setOpen])

  const setWidth = React.useCallback<React.Dispatch<React.SetStateAction<number>>>((value) => {
    _setWidth((prev) => {
      const next = value instanceof Function ? value(prev) : value
      liveWidthRef.current = next
      return next
    })
  }, [])

  const beginDrag = React.useCallback(() => {
    liveResizingRef.current = true
    applyWrapperDragState(liveWidthRef.current, true)
  }, [applyWrapperDragState])

  const previewDragWidth = React.useCallback(
    (nextWidth: number) => {
      liveWidthRef.current = nextWidth
      applyWrapperDragState(nextWidth, true)
    },
    [applyWrapperDragState]
  )

  const endDrag = React.useCallback(
    (committedWidth: number) => {
      liveResizingRef.current = false
      liveWidthRef.current = committedWidth
      applyWrapperDragState(committedWidth, false)
      _setWidth(committedWidth)
    },
    [applyWrapperDragState]
  )

  // Adds a keyboard shortcut to toggle the sidebar. Registers once since toggleSidebar is stable.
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
  const state: 'expanded' | 'collapsed' = open ? 'expanded' : 'collapsed'

  const stateValue = React.useMemo<SidebarStateContextProps>(
    () => ({ state, open, openMobile, isMobile }),
    [state, open, openMobile, isMobile]
  )

  const actionsValue = React.useMemo<SidebarActionsContextProps>(
    () => ({ setOpen, setOpenMobile, toggleSidebar }),
    [setOpen, toggleSidebar]
  )

  const hasResize = Boolean(resizeConfig)
  const resizeValue = React.useMemo<SidebarResizeInternal | null>(
    () =>
      hasResize
        ? {
            beginDrag,
            collapseThreshold,
            edge: resizeEdge,
            endDrag,
            isResizing,
            maxWidth,
            minWidth,
            previewDragWidth,
            setIsResizing,
            setWidth,
            width
          }
        : null,
    [
      hasResize,
      beginDrag,
      collapseThreshold,
      resizeEdge,
      endDrag,
      isResizing,
      maxWidth,
      minWidth,
      previewDragWidth,
      setWidth,
      width
    ]
  )

  return (
    <SidebarActionsContext.Provider value={actionsValue}>
      <SidebarStateContext.Provider value={stateValue}>
        <SidebarResizeContext.Provider value={resizeValue}>
          <EnsureTooltipProvider delayDuration={0}>
            <div
              ref={mergedWrapperRef}
              data-slot="sidebar-wrapper"
              data-state={state}
              data-resize-edge={resizeEdge ?? undefined}
              data-resizing={isResizing || undefined}
              style={
                // SAFETY: React.CSSProperties omits valid custom CSS properties.
                {
                  '--sidebar-width': hasResize ? `${width}px` : SIDEBAR_WIDTH,
                  '--sidebar-width-icon': SIDEBAR_WIDTH_ICON,
                  ...style
                } as React.CSSProperties
              }
              className={className ? cn(SIDEBAR_WRAPPER_CLASS, className) : SIDEBAR_WRAPPER_CLASS}
              {...props}
            >
              {children}
            </div>
          </EnsureTooltipProvider>
        </SidebarResizeContext.Provider>
      </SidebarStateContext.Provider>
    </SidebarActionsContext.Provider>
  )
}

export type {
  SidebarActionsContextProps,
  SidebarContextProps,
  SidebarResizeConfig,
  SidebarStateContextProps
}
export {
  SIDEBAR_WIDTH_MOBILE,
  SidebarCollapsibleContext,
  SidebarProvider,
  useOptionalSidebar,
  useOptionalSidebarActions,
  useOptionalSidebarState,
  useSidebar,
  useSidebarActions,
  useSidebarResize,
  useSidebarState
}
