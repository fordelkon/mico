import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const ICON_SWAP_CLASS = 'group/icon-swap relative inline-grid size-5'

type IconSwapProps = Omit<React.ComponentProps<'span'>, 'aria-hidden' | 'children'> & {
  /** Icon visible when `state` is `from`. */
  from: React.ReactNode
  /** Controls which icon is visible. Both icons remain mounted for the transition. */
  state: 'from' | 'to'
  /** Icon visible when `state` is `to`. */
  to: React.ReactNode
}

/** Swaps two decorative icons with a fade-and-scale transition. */
function IconSwap({ className, from, state, to, ...props }: IconSwapProps): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={className ? cn(ICON_SWAP_CLASS, className) : ICON_SWAP_CLASS}
      data-slot="icon-swap"
      data-state={state}
      {...props}
    >
      <span className="col-start-1 row-start-1 inline-flex items-center justify-center opacity-100 transition-[opacity,scale] duration-220 ease-ll-out group-data-[state=to]/icon-swap:scale-60 group-data-[state=to]/icon-swap:opacity-0 motion-reduce:transition-none">
        {from}
      </span>
      <span className="col-start-1 row-start-1 inline-flex scale-60 items-center justify-center opacity-0 transition-[opacity,scale] duration-220 ease-ll-out group-data-[state=to]/icon-swap:scale-100 group-data-[state=to]/icon-swap:opacity-100 motion-reduce:transition-none">
        {to}
      </span>
    </span>
  )
}

export { IconSwap, type IconSwapProps }
