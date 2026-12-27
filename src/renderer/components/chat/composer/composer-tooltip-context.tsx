import { EnsureTooltipProvider } from '@mico/ui'
import * as React from 'react'

type MenuTooltipSuppression = {
  menuOpen: boolean
  onMenuOpenChange: (open: boolean) => void
  tooltipOpen: boolean
  onTooltipOpenChange: (open: boolean) => void
}

/** Shares one tooltip warmup window across adjacent composer controls. */
function ComposerTooltipGroup({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={500} skipDelayDuration={300} disableHoverableContent>
      {children}
    </EnsureTooltipProvider>
  )
}

/** Falls back to a local TooltipProvider when a composer control renders standalone. */
function EnsureComposerTooltipProvider({
  children
}: {
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={500} skipDelayDuration={300} disableHoverableContent>
      {children}
    </EnsureTooltipProvider>
  )
}

/** Coordinates menu/popover open state with its trigger tooltip so both layers never stack. */
function useMenuTooltipSuppression(): MenuTooltipSuppression {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [rawTooltipOpen, setRawTooltipOpen] = React.useState(false)

  const onMenuOpenChange = React.useCallback((next: boolean): void => {
    setMenuOpen(next)
    if (next) setRawTooltipOpen(false)
  }, [])

  const onTooltipOpenChange = React.useCallback(
    (next: boolean): void => {
      setRawTooltipOpen(!menuOpen && next)
    },
    [menuOpen]
  )

  return {
    menuOpen,
    onMenuOpenChange,
    tooltipOpen: rawTooltipOpen && !menuOpen,
    onTooltipOpenChange
  }
}

export {
  ComposerTooltipGroup,
  EnsureComposerTooltipProvider,
  type MenuTooltipSuppression,
  useMenuTooltipSuppression
}
