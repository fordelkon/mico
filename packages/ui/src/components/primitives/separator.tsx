import {
  type SeparatorVariant,
  separatorRecipe,
  useInk,
  useMergedRef
} from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import { Separator as SeparatorPrimitive } from 'radix-ui'
import * as React from 'react'

type SeparatorStyleVariant = 'pencil' | 'dashed' | 'wavy' | 'dotted' | 'hairline'

function Separator({
  className,
  orientation = 'horizontal',
  decorative = true,
  variant = 'pencil',
  ink = true,
  seed,
  ref,
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive.Root> & {
  variant?: SeparatorStyleVariant
  ink?: boolean
  seed?: string | number
}) {
  const drawn = ink && variant !== 'hairline'
  const recipeVariant: SeparatorVariant = variant === 'hairline' ? 'pencil' : variant
  const { hostRef, hostProps, node } = useInk({
    recipe: separatorRecipe,
    params: { variant: recipeVariant, orientation },
    kind: 'rule',
    seed,
    still: true,
    enabled: drawn
  })
  const mergedRef = useMergedRef<HTMLDivElement>(hostRef, ref)

  return (
    <SeparatorPrimitive.Root
      data-slot="separator"
      data-variant={variant}
      decorative={decorative}
      orientation={orientation}
      ref={mergedRef}
      {...hostProps}
      className={cn(
        'relative isolate shrink-0 bg-border data-[ink-ready]:bg-transparent data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch',
        className
      )}
      {...props}
    >
      {node}
    </SeparatorPrimitive.Root>
  )
}

export { Separator }
