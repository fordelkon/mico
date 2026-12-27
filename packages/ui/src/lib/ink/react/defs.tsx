import * as React from 'react'

import { GRAINS } from '../builder'
import type { GrainMaskKind } from '../textures'
import { defsMarkup, isInkDefsOwner, registerInkDefsInstance, subscribeInkDefs } from './defs-store'

const INK_DEFS_STYLE: React.CSSProperties = { position: 'absolute' }

export const InkDefs = React.memo(function InkDefs({
  kinds = GRAINS
}: {
  kinds?: readonly GrainMaskKind[]
}) {
  const [token] = React.useState<symbol>(() => Symbol('ink-defs'))
  const html = React.useMemo(() => defsMarkup(kinds), [kinds])

  React.useLayoutEffect(() => registerInkDefsInstance(token), [token])

  const owner = React.useSyncExternalStore(
    subscribeInkDefs,
    () => isInkDefsOwner(token),
    () => true
  )

  if (!owner) return null
  return (
    <svg
      data-ll-defs=""
      width={0}
      height={0}
      style={INK_DEFS_STYLE}
      aria-hidden="true"
      focusable="false"
    >
      <defs dangerouslySetInnerHTML={{ __html: html }} />
    </svg>
  )
})
