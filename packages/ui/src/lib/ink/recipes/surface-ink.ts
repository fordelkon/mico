import { Ink, type InkResult } from '../builder'
import { bandFill, blobFill, highlight, solidFill, wash } from '../fills'
import { pillPoly, roundRectPoly, seg } from '../geom'
import type { PaintKey } from '../paint'
import { clamp } from '../rng'
import { arrow, box, chain, cross, dashedBox, focusRing, RULER } from '../shapes'
import type { Line, PenName, Pt, StrokeOpts, Tier } from '../types'
import { defineRecipe } from './runtime'

export type DialogParams = {
  tone?: 'paper' | 'card' | 'slip'
  radius?: number
}

export const dialogRecipe = defineRecipe<DialogParams>({
  id: 'dialog',
  kind: 'dialog',
  layers: ['rest'],
  pad: 12,
  draw(ink, { w, h }, { tone = 'paper', radius }, ctx) {
    ink.lean()
    const r = radius ?? (ctx.calm ? 14 : clamp(Math.min(w, h) * 0.03, 3.5, 7))
    const body = roundRectPoly(1, 1, w - 2, h - 2, r)
    const fillKey: PaintKey = tone
    const wide = w > 360
    ink.layer('rest', () => {
      ink.poly('under', body, fillKey, 0.98)
      box(ink, 0.5, 0.5, w - 1, h - 1, {
        pen: ctx.calm ? 'pencil.fine' : 'ink.fine',
        corner: r,
        loose: ctx.calm ? 0.34 : 0.85,
        wobble: ctx.calm ? 0.2 : undefined,
        opts: ctx.calm ? { alpha: 0.7, width: 1.12, simple: wide } : { alpha: 0.92, simple: wide }
      })
      if (!ctx.calm) {
        const d = 4
        ink.lines(
          [
            {
              pts: chain(
                [
                  [r + d + 2, h + d],
                  [w + d, h + d],
                  [w + d, r + d + 2]
                ],
                [0.25, -0.2],
                Math.max(3, r),
                ink.next('drop')
              ),
              o: { start: 'soft', end: 'soft', wobble: 0.25, dry: 0 }
            }
          ],
          'ink.fine',
          { alpha: 0.45, width: 1.25, simple: wide }
        )
      }
    })
  }
})

export type PopoverParams = {
  tone?: 'slip' | 'paper' | 'card'
  radius?: number
}

export const popoverRecipe = defineRecipe<PopoverParams>({
  id: 'popover',
  kind: 'popover',
  layers: ['rest'],
  pad: 10,
  draw(ink, { w, h }, { tone = 'slip', radius }, ctx) {
    ink.lean()
    const r = radius ?? (ctx.calm ? 12 : clamp(Math.min(w, h) * 0.04, 3, 6))
    const body = roundRectPoly(1, 1, w - 2, h - 2, r)
    const fillKey: PaintKey = tone
    ink.layer('rest', () => {
      ink.poly('under', body, fillKey, 0.98)
      box(ink, 0.5, 0.5, w - 1, h - 1, {
        pen: ctx.calm ? 'pencil.fine' : 'ink.fine',
        corner: r,
        loose: ctx.calm ? 0.34 : 0.8,
        wobble: ctx.calm ? 0.2 : undefined,
        opts: ctx.calm ? { alpha: 0.7, width: 1.1 } : { alpha: 0.9 }
      })
      if (!ctx.calm) {
        const d = 3
        ink.lines(
          [
            {
              pts: chain(
                [
                  [r + d + 2, h + d],
                  [w + d, h + d],
                  [w + d, r + d + 2]
                ],
                [0.2, -0.15],
                Math.max(2.5, r),
                ink.next('drop')
              ),
              o: { start: 'soft', end: 'soft', wobble: 0.25, dry: 0 }
            }
          ],
          'pencil.fine',
          { alpha: 0.55, width: 1.15 }
        )
      }
    })
  }
})

export type TooltipParams = {
  tone?: 'sticky-yellow' | 'slip' | 'paper'
  radius?: number
}

export const tooltipRecipe = defineRecipe<TooltipParams>({
  id: 'tooltip',
  kind: 'tooltip',
  layers: ['rest'],
  pad: 8,
  draw(ink, { w, h }, { tone = 'sticky-yellow', radius }, ctx) {
    ink.lean()
    const r = radius ?? (ctx.calm ? 7 : clamp(Math.min(w, h) * 0.12, 2.5, 4.5))
    const body = roundRectPoly(0.8, 0.8, w - 1.6, h - 1.6, r)
    const fillKey: PaintKey = tone
    ink.layer('rest', () => {
      ink.poly('under', body, fillKey, 0.98)
      box(ink, 0.4, 0.4, w - 0.8, h - 0.8, {
        pen: ctx.calm ? 'pencil.fine' : 'ink.fine',
        corner: r,
        loose: ctx.calm ? 0.32 : 0.75,
        wobble: ctx.calm ? 0.18 : undefined,
        opts: ctx.calm ? { alpha: 0.68, width: 1.05, simple: true } : { alpha: 0.88, simple: true }
      })
    })
  }
})

export type CloseMarkParams = {
  tone?: 'ink' | 'red'
}

export const closeMarkRecipe = defineRecipe<CloseMarkParams>({
  id: 'overlay-close',
  kind: 'close',
  layers: ['rest', 'hover', 'focus'],
  lazy: ['focus'],
  pad: 12,
  draw(ink, { w, h }, { tone = 'ink' }, ctx) {
    const cx = w / 2
    const cy = h / 2
    ctx.lazy('focus', (f) =>
      focusRing(f, cx - 12, cy - 12, 24, 24, { contour: 'ellipse', gap: 1.5 })
    )
    if (ctx.lazyOnly) return
    const s = ctx.calm ? 11 : 12.5
    ink.layer('rest', () => {
      cross(ink, cx - s / 2, cy - s / 2, s, {
        pen: tone === 'red' ? 'redfelt' : ctx.calm ? 'ink.fine' : 'ink',
        opts: { width: ctx.calm ? 1.1 : 1.35, start: 'soft' }
      })
    })
    ink.layer('hover', () => {
      highlight(ink, cx - 12, cy - 8.5, 24, 17, { pen: 'hi', opts: { alpha: 0.85 } })
    })
  }
})

export interface PointerMarkOptions {
  w?: number
  h?: number
  tier?: Tier
  calm?: boolean
}

export function pointerMark(seed: string | number, o: PointerMarkOptions = {}): InkResult {
  const w = o.w ?? 22
  const h = o.h ?? 20
  const ink = new Ink(seed, { tier: o.tier, calm: o.calm })
  const r = ink.next('pointer')
  const x = w / 2 + r.gauss(0, 0.5)
  arrow(ink, x - 0.6, 0.6, x + r.range(-0.4, 1), h - 1.8, {
    pen: 'ink',
    head: 'v',
    headLen: Math.min(10.5, h * 0.56),
    curve: r.range(0.1, 0.17),
    opts: { width: 1.6 }
  })
  ink.grow([0, 0, w, h])
  return ink.toSvg({ w, h, pad: 3 })
}

export const bubbleVariantList = [
  'default',
  'secondary',
  'muted',
  'tinted',
  'outline',
  'ghost',
  'destructive'
] as const
export type BubbleVariant = (typeof bubbleVariantList)[number]

export type BubbleParams = {
  variant: BubbleVariant
  tail: 'start' | 'end'
  pen?: 'ink' | 'you'
  interactive?: boolean
}

export const bubbleRadius = (w: number, h: number): number => clamp(Math.min(w, h) * 0.42, 7, 16)

const TAIL_CORNER = 3.4

function bubbleCloudLines(
  ink: Ink,
  x: number,
  y: number,
  w: number,
  h: number,
  left: boolean,
  cheap: boolean,
  calm: boolean
): Line[] {
  const rng = ink.next('cloud')
  const j = () => rng.gauss(0, calm ? 0.25 : 0.55)
  const TR: Pt = [x + w + j(), y + j()]
  const BR: Pt = [x + w + j(), y + h + j()]
  const BL: Pt = [x + j(), y + h + j()]
  const TL: Pt = [x + j(), y + j()]
  const t0 = rng.range(0.2, 0.42)
  const S: Pt = [TL[0] + (TR[0] - TL[0]) * t0, TL[1] + (TR[1] - TL[1]) * t0 + j() * 0.4]
  const run = Math.min(w * 0.3, calm ? rng.range(7, 12) : rng.range(8, 20))
  const end: Pt = [S[0] + run, S[1] - (calm ? rng.range(-0.15, 0.25) : rng.range(0.5, 2))]
  const bulge = (len: number) =>
    calm
      ? -clamp(len * rng.range(0.003, 0.01), 0.25, 1.3)
      : -clamp(len * rng.range(0.008, 0.024), 0.5, 3.4)
  const c = TAIL_CORNER * 1.15
  const vs: Pt[] = left
    ? [S, TR, BR, [BL[0] + c, BL[1]], [BL[0], BL[1] - c], TL, end]
    : [S, TR, [BR[0], BR[1] - c], [BR[0] - c, BR[1]], BL, TL, end]
  const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const bows = vs.slice(0, -1).map((v, i) => {
    const nextPt = vs[i + 1]
    const len = dist(v, nextPt)
    return len < c * 2.5 ? 0 : bulge(len)
  })
  const rad = bubbleRadius(w, h)
  const so: StrokeOpts = calm
    ? { speed: 1, wobble: 0.38, start: 'soft', end: 'soft', dry: 0, simple: cheap }
    : { speed: 1.02, wobble: 0.85, start: 'pool', end: 'flick', simple: cheap }
  return [{ pts: chain(vs, bows, rad, rng, 12), o: so }]
}

interface TailGeometry {
  lines: Line[]
  wedge: Pt[]
}

function tailLines(
  ink: Ink,
  x: number,
  y: number,
  w: number,
  h: number,
  left: boolean,
  calm: boolean
): TailGeometry {
  const rng = ink.next('tail')
  const dir = left ? -1 : 1
  const bx = left ? x : x + w
  const by = y + h
  const reach = calm
    ? clamp(h * 0.14, 5, 7.5) + rng.range(-0.25, 0.5)
    : clamp(h * 0.2, 7, 10.5) + rng.range(-0.5, 1.2)
  const rise = calm ? clamp(h * 0.28, 9, 14) : clamp(h * 0.34, 11, 18)
  const a: Pt = [bx - dir * 0.6, by - rise]
  const tip: Pt = [bx + dir * reach, by + (calm ? rng.range(0.3, 1.1) : rng.range(0.6, 2.2))]
  const b: Pt = [
    bx - dir * clamp(w * (calm ? 0.055 : 0.07), calm ? 5.5 : 7, calm ? 9.5 : 12),
    by + (calm ? rng.range(-0.15, 0.45) : rng.range(-0.3, 0.9))
  ]
  const so: StrokeOpts = calm
    ? { wobble: 0.32, simple: true, speed: 1, dry: 0 }
    : { wobble: 0.6, simple: true, speed: 1.05 }
  const out = seg(
    a[0],
    a[1],
    tip[0],
    tip[1],
    dir * (calm ? rng.range(0.4, 1.2) : rng.range(0.8, 2.2)),
    6
  )
  const back = seg(
    tip[0],
    tip[1],
    b[0],
    b[1],
    calm ? rng.range(-0.25, 0.3) : rng.range(-0.5, 0.6),
    4
  )
  const anchorInset = calm ? Math.min(14, h * 0.35) : 6
  return {
    lines: [
      { pts: out, o: { ...so, start: 'soft', end: 'soft' } },
      { pts: back, o: { ...so, start: 'soft', end: calm ? 'soft' : 'flick' } }
    ],
    wedge: [
      a,
      ...out.slice(1, -1),
      tip,
      ...back.slice(1, -1),
      b,
      [bx - dir * anchorInset, by - anchorInset]
    ]
  }
}

interface BubbleFill {
  color: 'ink-you' | 'hi' | 'paper-shade' | null
  alpha: number
}

function fillOf(variant: BubbleVariant): BubbleFill {
  switch (variant) {
    case 'default':
      return { color: 'ink-you', alpha: 0.96 }
    case 'secondary':
      return { color: 'hi', alpha: 0.82 }
    case 'muted':
      return { color: 'paper-shade', alpha: 0.95 }
    default:
      return { color: null, alpha: 0 }
  }
}

const FINE_FELT = {
  redfelt: 'redfelt.fine',
  blue: 'blue.fine',
  ink: 'ink.fine'
} satisfies Record<'redfelt' | 'blue' | 'ink', PenName>

export const bubbleRecipe = defineRecipe<BubbleParams>({
  id: 'bubble',
  kind: 'bubble',
  layers: ['rest', 'hover', 'focus'],
  lazy: ['focus'],
  pad: 12,
  draw(ink, { w, h }, { variant, tail, pen = 'ink', interactive = false }, ctx) {
    ink.lean()
    const left = (tail === 'start') === (ctx.dir === 'ltr')
    const r = bubbleRadius(w, h)
    ctx.lazy('focus', (f) => focusRing(f, 0, 0, w, h, { r }))
    if (ctx.lazyOnly || variant === 'ghost') return

    const felt = variant === 'destructive' ? 'redfelt' : pen === 'you' ? 'blue' : 'ink'
    const calm = ctx.calm
    const inset = calm ? 1 : clamp(h * 0.05, 1.6, 2.6)
    const body = roundRectPoly(inset, inset, w - 2 * inset, h - 2 * inset, r)
    const f = fillOf(variant)
    const color = f.color

    ink.layer('rest', () => {
      if (variant === 'outline' || variant === 'tinted' || variant === 'destructive') {
        ink.poly('under', body, 'slip', 0.94)
      }
      if (color) {
        ink.part('fill', () => {
          if (color === 'paper-shade')
            return wash(
              ink,
              body,
              color,
              calm
                ? { alpha: 0.96, inset: 0, shift: 0, wobble: 0.2, material: 'wash' }
                : { alpha: 0.95, material: 'wash' }
            )
          if (calm) {
            if (variant === 'default') {
              return solidFill(ink, body, color, { alpha: 0.96 })
            }
            return wash(ink, body, color, {
              alpha: 0.6,
              inset: 0,
              shift: 0,
              wobble: 0.2,
              material: 'wash'
            })
          }
          const mis = clamp(h * 0.04, 1.4, 3)
          if (h < 30) return blobFill(ink, body, color, { alpha: f.alpha, mis })
          return bandFill(ink, body, color, {
            alpha: f.alpha,
            passes: variant === 'default' ? 2 : 1,
            mis,
            W: clamp(h * 0.2, 6.5, 9.5),
            ends: 'loose',
            overlap: 0.3
          })
        })
      } else if (variant === 'tinted') {
        ink.part('fill', () =>
          wash(ink, body, 'marker', { alpha: calm ? 0.24 : 0.3, material: 'wash' })
        )
      } else if (variant === 'destructive') {
        ink.part('fill', () => blobFill(ink, body, 'red', { alpha: 0.97 }))
      }
      const o: StrokeOpts = calm
        ? { alpha: 0.68, width: 1.1 }
        : variant === 'muted'
          ? { alpha: 0.85 }
          : {}
      const strokePen: PenName = calm ? 'pencil.fine' : variant === 'muted' ? FINE_FELT[felt] : felt
      ink.lines(bubbleCloudLines(ink, 0, 0, w, h, left, ctx.tier === 'lo', calm), strokePen, o)
      ink.part(
        'tail',
        () => {
          const t = tailLines(ink, 0, 0, w, h, left, calm)
          const pale = calm ? 'wash' : 'felt'
          if (color === 'paper-shade') {
            wash(
              ink,
              t.wedge,
              color,
              calm
                ? { alpha: 0.96, inset: 0, shift: 0, wobble: 0.15, material: pale }
                : { alpha: 0.95, inset: 0, material: pale }
            )
          } else if (color && calm) {
            if (variant === 'default') {
              solidFill(ink, t.wedge, color, { alpha: 0.96 })
            } else {
              wash(ink, t.wedge, color, {
                alpha: 0.6,
                inset: 0,
                shift: 0,
                wobble: 0.15,
                material: 'wash'
              })
            }
          } else if (color) {
            blobFill(ink, t.wedge, color, { alpha: f.alpha, mis: 1 })
          } else if (variant === 'tinted') {
            wash(ink, t.wedge, 'marker', { alpha: 0.3, inset: 0, material: pale })
          } else if (variant === 'outline' || variant === 'destructive') {
            ink.poly(calm ? 'under' : 'felt', t.wedge, 'slip', 0.94)
          }
          ink.lines(t.lines, calm ? 'pencil.fine' : felt, o)
        },
        'top'
      )
    })

    if (interactive) {
      ink.layer('hover', () => {
        if (calm) return
        const d = 3.6
        ink.lines(
          [
            {
              pts: chain(
                [
                  [r + d + 2, h + d],
                  [w + d, h + d],
                  [w + d, r + d + 2]
                ],
                [0, 0],
                Math.max(2.5, r),
                ink.next('drop')
              ),
              o: RULER
            }
          ],
          'ink.fine',
          { width: 1.35 }
        )
      })
    }
  }
})

export type BubbleReactionsParams = {
  dashed?: boolean
}

export const bubbleReactionsRecipe = defineRecipe<BubbleReactionsParams>({
  id: 'bubble-reactions',
  kind: 'reactions',
  layers: ['rest'],
  pad: 6,
  draw(ink, { w, h }, { dashed }, ctx) {
    const body = pillPoly(0.8, 0.8, w - 1.6, h - 1.6)
    ink.layer('rest', () => {
      ink.poly('under', body, 'photo', 1)
      if (dashed) {
        dashedBox(ink, 2.5, 2.5, w - 5, h - 5, {
          r: (h - 5) / 2,
          pen: 'pencil',
          opts: { alpha: 0.55 }
        })
      }
      const d = pillPoly(0.4, 0.4, w - 0.8, h - 0.8)
      ink.lines(
        [
          {
            pts: [...d, d[1]],
            o: { simple: true, wobble: ctx.calm ? 0.2 : 0.5, alpha: 0.7, width: 0.9 }
          }
        ],
        'pencil.fine'
      )
    })
  }
})
