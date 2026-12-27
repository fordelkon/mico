import { tooltipRecipe, useInk, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { Tooltip as TooltipPrimitive } from 'radix-ui'
import * as React from 'react'
import { isRestoringFocus, onOverlayCloseAutoFocus } from './tooltip-focus'

const TooltipProviderContext = React.createContext(false)

type TooltipProviderProps = React.ComponentProps<typeof TooltipPrimitive.Provider>

function TooltipProvider({
  delayDuration = 400,
  skipDelayDuration = 300,
  children,
  ...props
}: TooltipProviderProps) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    >
      <TooltipProviderContext.Provider value={true}>{children}</TooltipProviderContext.Provider>
    </TooltipPrimitive.Provider>
  )
}

function EnsureTooltipProvider({
  children,
  delayDuration,
  skipDelayDuration,
  disableHoverableContent
}: TooltipProviderProps) {
  const hasProvider = React.useContext(TooltipProviderContext)

  if (hasProvider) {
    return <>{children}</>
  }

  return (
    <TooltipProvider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      disableHoverableContent={disableHoverableContent}
    >
      {children}
    </TooltipProvider>
  )
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      {...props}
      onFocus={(event) => {
        onFocus?.(event)
        if (isRestoringFocus(event.currentTarget)) {
          event.preventDefault()
          return
        }
        // Pointer clicks and programmatic focus restoration should not pop open or stick hover tooltips.
        // Keyboard Tab navigation matches :focus-visible and remains fully accessible.
        // Guard with :focus so synthetic jsdom focus events without activeElement keep working.
        try {
          const target = event.target instanceof Element ? event.target : event.currentTarget
          if (target.matches(':focus') && !target.matches(':focus-visible')) {
            event.preventDefault()
          }
        } catch {
          // Ignore selector matching errors in synthetic environments.
        }
      }}
    />
  )
}

const TOOLTIP_CONTENT_CLASS =
  'group/tooltip pointer-events-none relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-lg bg-foreground px-2.5 py-1 text-[11px] font-medium text-background shadow-md ease-ui-out has-data-[slot=kbd]:pr-1.5 data-ink-ready:bg-transparent data-ink-ready:text-foreground data-ink-ready:shadow-ll-slip data-[side=bottom]:slide-in-from-top-1 data-[side=bottom]:slide-out-to-top-1 data-[side=left]:slide-in-from-right-1 data-[side=left]:slide-out-to-right-1 data-[side=right]:slide-in-from-left-1 data-[side=right]:slide-out-to-left-1 data-[side=top]:slide-in-from-bottom-1 data-[side=top]:slide-out-to-bottom-1 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-[state=delayed-open]:duration-125 data-[state=instant-open]:animate-none data-[state=instant-open]:duration-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:duration-80 motion-reduce:animate-none'

type TooltipContentProps = React.ComponentProps<typeof TooltipPrimitive.Content> & {
  ink?: boolean
  seed?: string | number
}

function TooltipContentBody({
  className,
  sideOffset = 6,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: TooltipContentProps) {
  const scope = useInkScope()
  const { hostRef, hostProps, node } = useInk({
    recipe: tooltipRecipe,
    params: { tone: 'sticky-yellow' },
    kind: 'tooltip',
    seed,
    still: true,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <TooltipPrimitive.Content
      data-slot="tooltip-content"
      sideOffset={sideOffset}
      ref={mergedRef}
      {...scope}
      {...hostProps}
      className={className ? cn(TOOLTIP_CONTENT_CLASS, className) : TOOLTIP_CONTENT_CLASS}
      {...props}
    >
      {node}
      {children}
      <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground group-data-ink-ready/tooltip:hidden" />
    </TooltipPrimitive.Content>
  )
}

function TooltipContent(props: TooltipContentProps) {
  return (
    <TooltipPrimitive.Portal forceMount={props.forceMount}>
      <TooltipContentBody {...props} />
    </TooltipPrimitive.Portal>
  )
}

export {
  EnsureTooltipProvider,
  onOverlayCloseAutoFocus,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
}
