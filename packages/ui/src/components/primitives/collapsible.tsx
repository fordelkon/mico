import { separatorRecipe, useInk } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { Collapsible as CollapsiblePrimitive } from 'radix-ui'
import * as React from 'react'

export type CollapsibleMarginRule = boolean | 'pencil' | 'dashed' | 'accent'

export type CollapsibleProps = React.ComponentProps<typeof CollapsiblePrimitive.Root>

function Collapsible({ className, ...props }: CollapsibleProps) {
  return (
    <CollapsiblePrimitive.Root
      data-slot="collapsible"
      className={cn('group/collapsible', className)}
      {...props}
    />
  )
}

export type CollapsibleTriggerProps = React.ComponentProps<
  typeof CollapsiblePrimitive.CollapsibleTrigger
>

function CollapsibleTrigger({ className, ...props }: CollapsibleTriggerProps) {
  return (
    <CollapsiblePrimitive.CollapsibleTrigger
      data-slot="collapsible-trigger"
      className={cn(
        "group/collapsible-trigger [&_svg:not([data-ink]):not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

function MarginRule({
  kind,
  ink,
  seed
}: {
  kind: 'pencil' | 'dashed' | 'accent'
  ink: boolean
  seed?: string | number
}) {
  const drawInk = ink && kind !== 'accent'
  const { hostRef, hostProps, node } = useInk({
    recipe: separatorRecipe,
    params: { variant: kind === 'dashed' ? 'dashed' : 'pencil', orientation: 'vertical' },
    kind: 'rule',
    seed,
    still: true,
    enabled: drawInk
  })

  return (
    <span
      data-slot="collapsible-margin-rule"
      data-margin-rule={kind}
      aria-hidden="true"
      ref={hostRef}
      {...hostProps}
      className={cn(
        'pointer-events-none absolute inset-y-0.5 start-1 block w-1.5',
        kind === 'accent' && 'border-s-2 border-brand/70',
        kind === 'pencil' && 'border-s border-border-subtle data-[ink-ready]:border-transparent',
        kind === 'dashed' &&
          'border-s border-dashed border-border-default data-[ink-ready]:border-transparent'
      )}
    >
      {node}
    </span>
  )
}

export type CollapsibleContentProps = React.ComponentProps<
  typeof CollapsiblePrimitive.CollapsibleContent
> & {
  marginRule?: CollapsibleMarginRule
  ink?: boolean
  seed?: string | number
}

function CollapsibleContent({
  className,
  children,
  marginRule = false,
  ink = true,
  seed,
  ...props
}: CollapsibleContentProps) {
  const ruleKind: 'pencil' | 'dashed' | 'accent' | null =
    marginRule === true ? 'pencil' : marginRule === false ? null : marginRule

  return (
    <CollapsiblePrimitive.CollapsibleContent
      data-slot="collapsible-content"
      data-margin-rule={ruleKind ?? undefined}
      className={cn(
        'group/collapsible-content overflow-hidden transition-[height,opacity] duration-(--ll-dur-sheet) ease-ll-settle data-[state=closed]:opacity-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:duration-(--ll-dur-fade) data-[state=open]:opacity-100 motion-reduce:transition-none motion-reduce:data-[state=open]:animate-none',
        className
      )}
      {...props}
    >
      {ruleKind ? (
        <div className="relative ps-4">
          <MarginRule kind={ruleKind} ink={ink} seed={seed} />
          {children}
        </div>
      ) : (
        children
      )}
    </CollapsiblePrimitive.CollapsibleContent>
  )
}

export { Collapsible, CollapsibleContent, CollapsibleTrigger }
