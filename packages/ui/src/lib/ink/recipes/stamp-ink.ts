import { Ink, type InkResult } from '../builder'
import { area, densifyClosed, ellipsePoly, pillPoly, polyPath, roundRectPoly } from '../geom'
import { esc, n, type PaintKey, paint } from '../paint'
import { clamp, type Rng } from '../rng'
import type { Pt } from '../types'
import { defineRecipe } from './runtime'

export const stampContourList = ['rect', 'pill', 'circle'] as const
export type StampContour = (typeof stampContourList)[number]

export const stampToneList = [
  'red',
  'ink-you',
  'green',
  'ink',
  'marker',
  'tangerine',
  'teal',
  'grape',
  'pencil'
] as const
export type StampTone = (typeof stampToneList)[number]

export interface RubberStampOptions {
  contour?: StampContour
  tone?: StampTone
  sub?: string
  w?: number
  h?: number
  tilt?: number
  dashed?: boolean
  ghost?: boolean
  stars?: number
  seed?: string | number
  grain?: boolean
}

const STAMP_PAINT = {
  red: 'red',
  'ink-you': 'ink-you',
  green: 'green',
  ink: 'ink',
  marker: 'marker',
  tangerine: 'tangerine',
  teal: 'teal',
  grape: 'grape',
  pencil: 'pencil'
} satisfies Record<StampTone, PaintKey>

function ring(outer: Pt[], inner: Pt[]): string {
  const o = area(outer) < 0 ? outer.slice().reverse() : outer
  const i = area(inner) > 0 ? inner.slice().reverse() : inner
  return polyPath(o, 10) + polyPath(i, 10)
}

function starPoly(cx: number, cy: number, ro: number, ri: number, rot = -90): Pt[] {
  const p: Pt[] = []
  for (let i = 0; i < 10; i++) {
    const a = ((rot + i * 36) * Math.PI) / 180
    const r = i % 2 ? ri : ro
    p.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r])
  }
  return p
}

function dashes(poly: Pt[], len: number, gap: number, w: number, rng: Rng): string {
  let d = ''
  const m = poly.length
  let on = true
  let left = len
  for (let i = 0; i < m; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % m]
    const L = Math.hypot(b[0] - a[0], b[1] - a[1])
    const ux = (b[0] - a[0]) / (L || 1)
    const uy = (b[1] - a[1]) / (L || 1)
    let s = 0
    while (s < L) {
      const step = Math.min(left, L - s)
      if (on && step > 0.5) {
        const p0: Pt = [a[0] + ux * s, a[1] + uy * s]
        const p1: Pt = [a[0] + ux * (s + step), a[1] + uy * (s + step)]
        const nx = -uy * w * 0.5
        const ny = ux * w * 0.5
        d += polyPath(
          [
            [p0[0] + nx, p0[1] + ny],
            [p1[0] + nx, p1[1] + ny],
            [p1[0] - nx, p1[1] - ny],
            [p0[0] - nx, p0[1] - ny]
          ],
          10
        )
      }
      s += step
      left -= step
      if (left <= 0.01) {
        on = !on
        left = (on ? len : gap) * (0.85 + rng() * 0.3)
      }
    }
  }
  return d
}

function buildFramePath(
  contour: StampContour,
  w: number,
  h: number,
  dashed: boolean,
  r: Rng
): string {
  const outerW = clamp(Math.min(w, h) * 0.055, 1.6, 2.8)
  const innerW = clamp(outerW * 0.45, 0.85, 1.2)
  const gap = clamp(outerW * 1.15, 2.2, 3.2)

  if (contour === 'circle') {
    const cx = w / 2
    const cy = h / 2
    const R = Math.min(w, h) / 2
    const a = densifyClosed(ellipsePoly(cx, cy, R - 0.5, R - 0.5, 48), 5)
    const b = densifyClosed(ellipsePoly(cx, cy, R - 0.5 - outerW, R - 0.5 - outerW, 48), 5)
    const rin = Math.max(4, R - 0.5 - outerW - gap)
    const c = densifyClosed(ellipsePoly(cx, cy, rin, rin, 40), 4)
    const e = densifyClosed(
      ellipsePoly(cx, cy, Math.max(2, rin - innerW), Math.max(2, rin - innerW), 40),
      4
    )
    return ring(a, b) + (dashed ? dashes(c, 4.8, 2.8, innerW + 0.25, r.fork('dash')) : ring(c, e))
  }

  if (contour === 'pill') {
    const a = densifyClosed(pillPoly(0, 0, w, h, 7), 5)
    const b = densifyClosed(pillPoly(outerW, outerW, w - 2 * outerW, h - 2 * outerW, 7), 5)
    const inOff = outerW + gap
    const c = densifyClosed(
      pillPoly(inOff, inOff, Math.max(4, w - 2 * inOff), Math.max(4, h - 2 * inOff), 6),
      5
    )
    const eOff = inOff + innerW
    const e = densifyClosed(
      pillPoly(eOff, eOff, Math.max(2, w - 2 * eOff), Math.max(2, h - 2 * eOff), 6),
      5
    )
    return ring(a, b) + (dashed ? dashes(c, 5.2, 3, innerW + 0.25, r.fork('dash')) : ring(c, e))
  }

  const rad = clamp(Math.min(w, h) * 0.12, 3, 5)
  const a = densifyClosed(roundRectPoly(0, 0, w, h, rad, 5), 5)
  const b = densifyClosed(
    roundRectPoly(outerW, outerW, w - 2 * outerW, h - 2 * outerW, Math.max(1.5, rad - 1.4), 5),
    5
  )
  const inOff = outerW + gap
  const c = densifyClosed(
    roundRectPoly(
      inOff,
      inOff,
      Math.max(4, w - 2 * inOff),
      Math.max(4, h - 2 * inOff),
      Math.max(1, rad - 2.2),
      5
    ),
    5
  )
  const eOff = inOff + innerW
  const e = densifyClosed(
    roundRectPoly(
      eOff,
      eOff,
      Math.max(2, w - 2 * eOff),
      Math.max(2, h - 2 * eOff),
      Math.max(0.8, rad - 2.6),
      5
    ),
    5
  )
  return ring(a, b) + (dashed ? dashes(c, 5.5, 3.2, innerW + 0.25, r.fork('dash')) : ring(c, e))
}

function stampTextMarkup(
  text: string,
  cx: number,
  cy: number,
  size: number,
  key: PaintKey,
  alpha: number,
  spacing: number
): string {
  const op = alpha < 0.995 ? ` fill-opacity="${n(alpha, 100)}"` : ''
  return `<text x="${n(cx, 10)}" y="${n(cy, 10)}" font-size="${n(size, 10)}" font-weight="700" font-family="var(--font-mono, ui-monospace, monospace)" letter-spacing="${n(spacing, 10)}" text-anchor="middle" dominant-baseline="central" fill="${paint(key)}"${op}>${esc(text)}</text>`
}

export function rubberStamp(text: string, o: RubberStampOptions = {}): InkResult {
  const contour: StampContour = o.contour ?? 'rect'
  const key = STAMP_PAINT[o.tone ?? 'red']
  const seed = `stamp:${o.seed ?? text}:${contour}`
  const ink = new Ink(seed, { tier: 'lo', grain: o.grain ?? true })
  const rng = ink.rng.fork('stamp')
  const label = text.trim().toUpperCase()
  const sub = o.sub?.trim().toUpperCase()
  const isCircle = contour === 'circle'
  const autoW = isCircle ? 88 : Math.max(92, Math.ceil(label.length * 8.4 + 34))
  const W = o.w ?? autoW
  const H = o.h ?? (isCircle ? W : sub ? 44 : 32)
  const tilt = o.tilt ?? rng.range(-3.6, 3.6)
  const cx = W / 2
  const cy = H / 2
  const dashed = o.dashed === true

  const impression = (r: Rng, alpha: number): void => {
    let d = buildFramePath(contour, W, H, dashed, r)
    const stars = o.stars ?? (isCircle ? 2 : 0)
    if (stars > 0 && isCircle) {
      const innerR = Math.min(W, H) * 0.34
      for (let i = 0; i < stars; i++) {
        const sx = cx + (i % 2 === 0 ? -1 : 1) * innerR * 0.62
        const sy = cy - innerR * 0.56
        d += polyPath(starPoly(sx, sy, 2.4, 1.0, -90), 10)
      }
    }
    ink.flat('stamp', d, key, alpha, { rule: 'evenodd', bbox: [-4, -4, W + 4, H + 4] })

    const availW = isCircle ? W * 0.62 : W - 22
    const availH = isCircle ? H * 0.42 : H - 14
    const baseSize = Math.min(availH * (sub ? 0.52 : 0.68), 16)
    const fitSize = availW / Math.max(1, label.length * 0.72)
    const fontSize = clamp(Math.min(baseSize, fitSize), 7.5, 18)
    const spacing = clamp(fontSize * 0.09, 0.7, 1.8)
    const mainY = sub ? cy - fontSize * 0.34 : cy
    ink.raw(stampTextMarkup(label, cx, mainY, fontSize, key, alpha, spacing), 'stamp')
    if (sub) {
      const subSize = clamp(fontSize * 0.62, 6, 10)
      ink.raw(
        stampTextMarkup(sub, cx, cy + fontSize * 0.56, subSize, key, alpha * 0.88, 0.8),
        'stamp'
      )
    }
  }

  ink.group(
    { transform: `rotate(${tilt.toFixed(2)} ${cx.toFixed(1)} ${cy.toFixed(1)})` },
    () => {
      if (o.ghost) {
        ink.group(
          { transform: `translate(1.4 -1.1) rotate(0.7 ${cx.toFixed(1)} ${cy.toFixed(1)})` },
          () => impression(rng.fork('ghost'), 0.2),
          'stamp'
        )
      }
      impression(rng.fork('main'), 0.92)
    },
    'stamp'
  )

  return ink.toSvg({ w: W, h: H, pad: 8 })
}

export type StampParams = {
  contour?: StampContour
  tone?: StampTone
  dashed?: boolean
  ghost?: boolean
}

export const stampRecipe = defineRecipe<StampParams>({
  id: 'stamp',
  kind: 'stamp',
  layers: ['rest'],
  pad: 6,
  draw(ink, { w, h }, { contour = 'rect', tone = 'red', dashed = false, ghost = false }, ctx) {
    const key = STAMP_PAINT[tone]
    ink.layer('rest', () => {
      const rng = ink.next('stamp')
      const drawFrame = (r: Rng, alpha: number): void => {
        const d = buildFramePath(contour, w, h, dashed, r)
        ink.flat('stamp', d, key, alpha, { rule: 'evenodd', bbox: [-2, -2, w + 2, h + 2] })
      }
      if (ghost && !ctx.calm) {
        ink.group(
          {
            transform: `translate(1.2 -0.9) rotate(0.5 ${(w / 2).toFixed(1)} ${(h / 2).toFixed(1)})`
          },
          () => drawFrame(rng.fork('ghost'), 0.2),
          'stamp'
        )
      }
      drawFrame(rng.fork('main'), ctx.calm ? 0.86 : 0.92)
    })
  }
})
