import * as React from 'react'

import type { InkParamValue } from '../recipes/runtime'
import { type UseInkOptions, useInkCore } from './hooks'
import { InkSvg } from './svg'

export type InkProps<P extends InkParamValue> = UseInkOptions<P>

function InkImpl<P extends InkParamValue>(props: InkProps<P>) {
  const enabled = props.enabled !== false
  const { hostRef, frame, still } = useInkCore(props)
  const ready = frame !== null
  const hasFocusRing = frame !== null && frame.layers.includes('focus')
  const svg = React.useRef<SVGSVGElement | null>(null)

  const anchor = React.useCallback(
    (el: SVGSVGElement | null) => {
      svg.current = el
      if (!enabled) return
      const host = el?.parentElement
      if (!host) return
      // Measure host first inside hostRef before mutating attributes to avoid Write->Read layout thrash.
      const stop = hostRef(host)
      host.setAttribute('data-ink-host', '')
      return () => {
        if (stop instanceof Function) stop()
        host.removeAttribute('data-ink-host')
        host.removeAttribute('data-ink-ready')
        host.removeAttribute('data-ink-focus-ring')
      }
    },
    [enabled, hostRef]
  )

  React.useLayoutEffect(() => {
    const host = svg.current?.parentElement
    if (!host) return
    if (enabled && ready) {
      host.setAttribute('data-ink-ready', '')
      if (hasFocusRing) host.setAttribute('data-ink-focus-ring', '')
      else host.removeAttribute('data-ink-focus-ring')
    } else {
      host.removeAttribute('data-ink-ready')
      host.removeAttribute('data-ink-focus-ring')
    }
  }, [enabled, ready, hasFocusRing])

  if (!enabled) return null
  return <InkSvg ref={anchor} kind={props.kind ?? props.recipe.kind} frame={frame} still={still} />
}

// SAFETY: React.memo preserves InkImpl's generic props signature at runtime.
const Ink = React.memo(InkImpl) as typeof InkImpl

export { Ink }
