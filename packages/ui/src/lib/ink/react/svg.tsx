import * as React from 'react'

import type { Frame } from './cache'

const INK_SVG_STYLE: React.CSSProperties = {
  position: 'absolute',
  pointerEvents: 'none',
  inset: 0,
  width: '100%',
  height: '100%',
  overflow: 'visible',
  zIndex: -1
}

export const InkSvg = React.memo(function InkSvg({
  kind,
  frame,
  still,
  ref
}: {
  kind: string
  frame: Frame | null
  still?: boolean
  ref?: React.Ref<SVGSVGElement>
}) {
  return (
    <svg
      ref={ref}
      data-ink={kind}
      data-layers={frame ? frame.layers.join(' ') : undefined}
      data-still={still ? '' : undefined}
      aria-hidden="true"
      focusable="false"
      className="pointer-events-none absolute"
      viewBox={frame ? `0 0 ${frame.w} ${frame.h}` : undefined}
      preserveAspectRatio="none"
      style={INK_SVG_STYLE}
    >
      {frame?.layers.map((name) => (
        <g
          key={name}
          data-layer={name}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: frame.parts[name] ?? '' }}
        />
      ))}
    </svg>
  )
})
