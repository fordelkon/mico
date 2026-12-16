import { tabsRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { Tabs as TabsPrimitive } from 'radix-ui'
import * as React from 'react'

type TabsOrientation = 'horizontal' | 'vertical'
type TabsVariant = 'default' | 'line'

interface TabsContextValue {
  orientation: TabsOrientation
  variant: TabsVariant
  ink: boolean
}

const TabsContext = React.createContext<TabsContextValue>({
  orientation: 'horizontal',
  variant: 'default',
  ink: true
})

const WIPE_WHEN_ACTIVE =
  'data-[state=active]:[&>svg_[data-part=swipe]]:animate-[ll-wipe_var(--ll-dur-sheet)_var(--ll-ease-out)_both]'

export type TabsProps = React.ComponentProps<typeof TabsPrimitive.Root> & {
  ink?: boolean
}

function Tabs({ className, orientation = 'horizontal', ink = true, ...props }: TabsProps) {
  const ctx = React.useContext(TabsContext)
  const value = React.useMemo<TabsContextValue>(
    () => ({ ...ctx, orientation, ink }),
    [ctx, orientation, ink]
  )

  return (
    <TabsContext.Provider value={value}>
      <TabsPrimitive.Root
        data-slot="tabs"
        data-orientation={orientation}
        orientation={orientation}
        className={cn('group/tabs flex gap-3 data-[orientation=horizontal]:flex-col', className)}
        {...props}
      />
    </TabsContext.Provider>
  )
}

const tabsListVariants = cva(
  'group/tabs-list inline-flex w-fit items-end justify-center text-muted-foreground aria-[orientation=horizontal]:h-10 aria-[orientation=vertical]:h-fit aria-[orientation=vertical]:flex-col aria-[orientation=vertical]:items-stretch',
  {
    variants: {
      variant: {
        default: 'gap-1',
        line: 'gap-1'
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

export type TabsListProps = React.ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof tabsListVariants> & {
    ink?: boolean
  }

function TabsList({ className, variant = 'default', ink, ...props }: TabsListProps) {
  const ctx = React.useContext(TabsContext)
  const resolvedVariant: TabsVariant = variant ?? 'default'
  const resolvedInk = ink ?? ctx.ink
  const value = React.useMemo<TabsContextValue>(
    () => ({ ...ctx, variant: resolvedVariant, ink: resolvedInk }),
    [ctx, resolvedVariant, resolvedInk]
  )

  return (
    <TabsContext.Provider value={value}>
      <TabsPrimitive.List
        data-slot="tabs-list"
        data-variant={resolvedVariant}
        className={cn(tabsListVariants({ variant: resolvedVariant }), className)}
        {...props}
      />
    </TabsContext.Provider>
  )
}

export type TabsTriggerProps = React.ComponentProps<typeof TabsPrimitive.Trigger> & {
  ink?: boolean
  seed?: string | number
}

function TabsTrigger({
  className,
  ink,
  seed,
  disabled,
  ref,
  children,
  ...props
}: TabsTriggerProps) {
  const { orientation, variant, ink: ctxInk } = React.useContext(TabsContext)
  const inkEnabled = ink ?? ctxInk
  const { hostRef, hostProps, node } = useInk({
    recipe: tabsRecipe,
    params: { variant, orientation, disabled: Boolean(disabled) },
    kind: 'tab',
    seed,
    still: true,
    enabled: inkEnabled
  })
  const mergedRef = useMergedRef<HTMLButtonElement>(hostRef, ref)

  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      data-orientation={orientation}
      data-variant={variant}
      ref={mergedRef}
      {...hostProps}
      disabled={disabled}
      className={cn(
        'relative isolate inline-flex h-9 flex-1 cursor-pointer items-center justify-center gap-1.5 px-3.5 font-sans text-sm font-medium whitespace-nowrap text-muted-foreground outline-none transition-[translate,color,background-color,border-color] duration-(--ll-dur-hover) ease-ll-settle hover:text-foreground data-[state=active]:font-semibold data-[state=active]:text-foreground disabled:pointer-events-none disabled:text-ll-pencil-text disabled:opacity-60 compact:h-8 calm:h-7',
        'data-[orientation=horizontal]:pt-1 data-[orientation=vertical]:w-full data-[orientation=vertical]:justify-start data-[orientation=vertical]:pt-0.5',
        variant === 'default' &&
          'rounded-t-md border border-transparent border-b-border data-[state=active]:border-border data-[state=active]:border-b-transparent data-[state=active]:bg-surface-primary data-[ink-ready]:border-transparent data-[ink-ready]:bg-transparent data-[ink-ready]:data-[state=active]:border-transparent data-[ink-ready]:data-[state=active]:bg-transparent data-[orientation=horizontal]:data-[state=active]:-translate-y-0.5 data-[orientation=vertical]:data-[state=active]:translate-x-0.5 data-[orientation=vertical]:rtl:data-[state=active]:-translate-x-0.5',
        variant === 'line' &&
          'border-b-2 border-transparent data-[orientation=vertical]:border-r-2 data-[orientation=vertical]:border-b-0 data-[state=active]:border-brand data-[ink-ready]:border-transparent data-[ink-ready]:data-[state=active]:border-transparent',
        'focus-visible:ring-2 focus-visible:ring-ring/50 data-[ink-ready]:focus-visible:ring-0',
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        WIPE_WHEN_ACTIVE,
        className
      )}
      {...props}
    >
      {node}
      {children}
    </TabsPrimitive.Trigger>
  )
}

export type TabsContentProps = React.ComponentProps<typeof TabsPrimitive.Content>

function TabsContent({ className, ...props }: TabsContentProps) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn(
        'flex-1 outline-none data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:duration-(--ll-dur-fade) motion-reduce:data-[state=active]:animate-none',
        className
      )}
      {...props}
    />
  )
}

export { Tabs, TabsContent, TabsList, TabsTrigger, tabsListVariants }
