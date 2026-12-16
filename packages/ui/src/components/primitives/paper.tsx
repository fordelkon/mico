import { type CardTone, cardRecipe, useInk, useMergedRef } from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

export type PaperStock = 'paper' | 'card' | 'slip' | 'pad' | 'note'
export type PaperRules = 'none' | 'ruled' | 'dots'
export type PaperShadow = 'none' | 'hair' | 'card' | 'slip' | 'paper'
export type PaperElement = 'div' | 'section' | 'article' | 'aside' | 'header' | 'footer'

export type PaperProps = Omit<React.ComponentProps<'div'>, 'ref'> & {
  ref?: React.Ref<HTMLElement>
  ink?: boolean
  stock?: PaperStock
  rules?: PaperRules
  shadow?: PaperShadow
  as?: PaperElement
  seed?: string | number
  radius?: number
  elevated?: boolean
  interactive?: boolean
  size?: readonly [number, number]
}

const STOCK_TONE = {
  paper: 'paper',
  card: 'card',
  slip: 'slip',
  pad: 'paper-shade',
  note: 'paper'
} satisfies Record<PaperStock, CardTone>

const STOCK_SURFACE = {
  paper: 'bg-surface-primary [--ll-stock:var(--ll-paper)] data-[ink-ready]:bg-transparent',
  card: 'bg-card [--ll-stock:var(--ll-card)] data-[ink-ready]:bg-transparent',
  slip: 'bg-surface-primary [--ll-stock:var(--ll-slip)] data-[ink-ready]:bg-transparent',
  pad: 'bg-surface-secondary [--ll-stock:var(--ll-pad)] data-[ink-ready]:bg-transparent',
  note: 'bg-[var(--ll-sticky-yellow)] [--ll-stock:var(--ll-sticky-yellow)] data-[ink-ready]:bg-transparent [&>svg[data-ink=card]]:[--ll-paper:var(--ll-sticky-yellow)]'
} satisfies Record<PaperStock, string>

const DEFAULT_SHADOW = {
  paper: 'paper',
  card: 'card',
  slip: 'slip',
  pad: 'paper',
  note: 'slip'
} satisfies Record<PaperStock, PaperShadow>

const SHADOW_CLASS = {
  none: '[--ll-sheet-shadow:none]',
  hair: '[--ll-sheet-shadow:var(--ll-shadow-hair)]',
  card: 'll-sheet-card calm:[--ll-sheet-shadow:var(--ll-shadow-hair)]',
  slip: 'll-sheet-slip calm:[--ll-sheet-shadow:var(--ll-shadow-hair)]',
  paper: '[--ll-sheet-shadow:var(--ll-shadow-paper)] calm:[--ll-sheet-shadow:var(--ll-shadow-hair)]'
} satisfies Record<PaperShadow, string>

const RULED_STYLE: React.CSSProperties = {
  backgroundImage:
    'repeating-linear-gradient(to bottom, transparent 0, transparent 27px, var(--ll-rule-blue) 27px, var(--ll-rule-blue) 28px)',
  backgroundSize: '100% 28px'
}

const DOTS_STYLE: React.CSSProperties = {
  backgroundImage: 'radial-gradient(circle, var(--ll-pencil-mark) 1px, transparent 1px)',
  backgroundSize: '18px 18px'
}

function Paper({
  className,
  children,
  ref,
  ink = true,
  stock = 'paper',
  rules = 'none',
  shadow,
  as = 'div',
  seed,
  radius,
  elevated = false,
  interactive = false,
  size,
  style,
  ...props
}: PaperProps) {
  const Tag = as
  const resolvedShadow = shadow ?? DEFAULT_SHADOW[stock]
  const { hostRef, hostProps, node } = useInk({
    recipe: cardRecipe,
    params: {
      tone: STOCK_TONE[stock],
      radius,
      elevated,
      interactive
    },
    kind: 'card',
    seed,
    size,
    still: !interactive,
    enabled: ink
  })
  const mergedRef = useMergedRef<HTMLElement>(hostRef, ref)
  const sheetStyle: (React.CSSProperties & { '--ll-sheet-radius'?: string }) | undefined =
    radius !== undefined ? { '--ll-sheet-radius': `${radius}px`, ...style } : style

  return (
    <Tag
      data-slot="paper"
      data-stock={stock}
      data-rules={rules === 'none' ? undefined : rules}
      ref={mergedRef}
      {...hostProps}
      {...props}
      style={sheetStyle}
      className={cn(
        'll-paper rounded-md calm:rounded-xl border border-border-subtle text-card-foreground data-[ink-ready]:border-transparent',
        STOCK_SURFACE[stock],
        SHADOW_CLASS[resolvedShadow],
        className
      )}
    >
      {node}
      {rules === 'none' ? null : (
        <span
          data-slot="paper-rules"
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-0 -z-1 rounded-[inherit]',
            rules === 'ruled' ? 'opacity-45' : 'opacity-55'
          )}
          style={rules === 'ruled' ? RULED_STYLE : DOTS_STYLE}
        />
      )}
      {children}
    </Tag>
  )
}

export { Paper }
