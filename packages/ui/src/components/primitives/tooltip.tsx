import { tooltipRecipe, useInk, useInkScope, useMergedRef } from '@mico/ui/lib/ink'
import { cn } from '@mico/ui/lib/utils'
import { Tooltip as TooltipPrimitive } from 'radix-ui'
import * as React from 'react'
import { isRestoringFocus } from './tooltip-focus'

const TooltipProviderContext = React.createContext(false)

type TooltipProviderProps = React.ComponentProps<typeof TooltipPrimitive.Provider>

function TooltipProvider({ delayDuration = 0, children, ...props }: TooltipProviderProps) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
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
        if (isRestoringFocus(event.currentTarget)) event.preventDefault()
      }}
    />
  )
}

function TooltipContent({
  className,
  sideOffset = 0,
  ink = true,
  seed,
  children,
  ref,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  ink?: boolean
  seed?: string | number
}) {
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
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        ref={mergedRef}
        {...scope}
        {...hostProps}
        className={cn(
          'group/tooltip relative isolate z-50 [app-region:no-drag] [-webkit-app-region:no-drag] inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-lg bg-foreground px-2.5 py-1 text-[11px] font-medium text-background shadow-md has-data-[slot=kbd]:pr-1.5 data-ink-ready:bg-transparent data-ink-ready:text-foreground data-ink-ready:shadow-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:animate-none',
          className
        )}
        {...props}
      >
        {node}
        {children}
        <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground group-data-ink-ready/tooltip:bg-(--ll-sticky-yellow) group-data-ink-ready/tooltip:fill-(--ll-sticky-yellow)" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { EnsureTooltipProvider, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
