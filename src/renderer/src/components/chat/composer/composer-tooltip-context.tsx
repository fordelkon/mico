import { TooltipProvider } from '@mico/ui'
import * as React from 'react'

const ComposerTooltipContext = React.createContext(false)

/** Shares one tooltip warmup window across adjacent composer controls. */
function ComposerTooltipGroup({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <TooltipProvider delayDuration={500} skipDelayDuration={300}>
      <ComposerTooltipContext value={true}>{children}</ComposerTooltipContext>
    </TooltipProvider>
  )
}

/** Falls back to a local TooltipProvider when a composer control renders standalone. */
function EnsureComposerTooltipProvider({
  children
}: {
  children: React.ReactNode
}): React.JSX.Element {
  const hasProvider = React.useContext(ComposerTooltipContext)
  if (hasProvider) return <>{children}</>
  return (
    <TooltipProvider delayDuration={500} skipDelayDuration={300}>
      {children}
    </TooltipProvider>
  )
}

export { ComposerTooltipGroup, EnsureComposerTooltipProvider }
