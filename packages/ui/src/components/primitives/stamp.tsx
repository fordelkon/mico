import {
  rubberStamp,
  type StampContour,
  type StampTone,
  useEnsureInkDefs
} from '@mico/ui/lib/ink/index'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

export type StampColorTone = 'marker' | 'red' | 'green' | 'blue' | 'ink' | 'pencil'
export type StampSize = 'sm' | 'default' | 'lg' | number

const RESOLVE_TONE = {
  marker: 'marker',
  red: 'red',
  green: 'green',
  blue: 'ink-you',
  ink: 'ink',
  pencil: 'pencil'
} satisfies Record<StampColorTone, StampTone>

const SIZE_SCALE = {
  sm: 0.8,
  default: 1,
  lg: 1.2
} satisfies Record<'sm' | 'default' | 'lg', number>

export type StampProps = Omit<React.ComponentProps<'svg'>, 'children' | 'viewBox'> & {
  text: string
  sub?: string
  contour?: StampContour
  tone?: StampColorTone
  dashed?: boolean
  ghost?: boolean
  stars?: number
  tilt?: number
  size?: StampSize
  w?: number
  h?: number
  seed?: string | number
  label?: string
}

function Stamp({
  text,
  sub,
  contour = 'rect',
  tone = 'marker',
  dashed = false,
  ghost = false,
  stars,
  tilt,
  size = 'default',
  w,
  h,
  seed,
  label,
  className,
  style,
  ...props
}: StampProps) {
  useEnsureInkDefs()

  const trimmed = text.trim()
  const isPresetSize = size === 'sm' || size === 'default' || size === 'lg'
  const numericSize = isPresetSize ? undefined : size
  const scale = isPresetSize ? SIZE_SCALE[size] : 1
  const resolvedW = w ?? (contour === 'circle' ? numericSize : undefined)
  const resolvedH = h ?? numericSize
  const resolvedTone = RESOLVE_TONE[tone]

  const result = React.useMemo(() => {
    if (!trimmed) return null
    return rubberStamp(trimmed, {
      contour,
      tone: resolvedTone,
      sub,
      w: resolvedW,
      h: resolvedH,
      tilt,
      dashed,
      ghost,
      stars,
      seed: seed ?? trimmed
    })
  }, [trimmed, contour, resolvedTone, sub, resolvedW, resolvedH, tilt, dashed, ghost, stars, seed])

  if (!result) {
    return null
  }

  const displayW = Math.round(result.w * scale)
  const displayH = Math.round(result.h * scale)
  const defaultLabel = sub ? `${trimmed} — ${sub.trim()}` : trimmed

  return (
    <svg
      data-slot="stamp"
      data-ink="stamp"
      data-contour={contour}
      data-tone={tone}
      role="img"
      aria-label={label ?? defaultLabel}
      focusable="false"
      viewBox={`0 0 ${result.w} ${result.h}`}
      width={displayW}
      height={displayH}
      style={style}
      className={cn(
        'pointer-events-none shrink-0 overflow-visible font-stamp [&_text]:[font-family:var(--font-stamp)]',
        className
      )}
      dangerouslySetInnerHTML={{ __html: result.svg }}
      {...props}
    />
  )
}

export { Stamp }
