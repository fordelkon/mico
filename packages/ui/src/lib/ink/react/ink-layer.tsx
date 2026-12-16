import * as React from 'react'

import type { InkParamValue } from '../recipes/runtime'
import { type UseInkOptions, useInkCore } from './hooks'
import { InkSvg } from './svg'

export type InkProps<P extends InkParamValue> = UseInkOptions<P>

export function Ink<P extends InkParamValue>(props: InkProps<P>) {
  const enabled = props.enabled !== false
  const { hostRef, frame, still } = useInkCore(props)
  const ready = frame !== null
  const svg = React.useRef<SVGSVGElement | null>(null)

  const anchor = React.useCallback(
    (el: SVGSVGElement | null) => {
      svg.current = el
      if (!enabled) return
      const host = el?.parentElement
      if (!host) return
      host.setAttribute('data-ink-host', '')
      const stop = hostRef(host)
      return () => {
        if (stop instanceof Function) stop()
        host.removeAttribute('data-ink-host')
        host.removeAttribute('data-ink-ready')
      }
    },
    [enabled, hostRef]
  )

  React.useLayoutEffect(() => {
    const host = svg.current?.parentElement
    if (!host) return
    if (enabled && ready) host.setAttribute('data-ink-ready', '')
    else host.removeAttribute('data-ink-ready')
  }, [enabled, ready])

  if (!enabled) return null
  return <InkSvg ref={anchor} kind={props.kind ?? props.recipe.kind} frame={frame} still={still} />
}
